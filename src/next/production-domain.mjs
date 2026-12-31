import { findWish } from '../domain/wishes.mjs';
import * as core from '../core.mjs';
import * as ingest from '../ingest.mjs';
import * as changes from '../changes.mjs';
import { artifactsForLeg } from '../artefacts.mjs';
import { auditChanges } from '../domain/archive-audit.mjs';
import { activeAircraftRegistry, activeAirlineRegistry, lifecycleFacts } from '../domain/registry.mjs';

// The fields the flight editor saves. Exported so the read-only detail and the
// parity fixture pin the same set.
export const EDIT_FIELDS = [
  'from', 'to', 'date', 'status', 'arrivalDate', 'departureTime', 'arrivalTime',
  'departureZone', 'arrivalZone', 'flightNumber', 'operatingCarrier', 'marketingCarrier',
  'aircraftPlanned', 'aircraftActual', 'cabin', 'seat', 'registration', 'note',
];

function flightError(code) {
  throw Object.assign(new Error(code), { code });
}

export function createDomain(airports, index) {
  const opts = { airports };
  const parseOptions = () => ({
    airports,
    index: index.airports || [],
    carriers: activeAirlineRegistry().entities,
    aircraft: activeAircraftRegistry().entities,
    ceased: lifecycleFacts(),
  });
  return {
    async verify(state, action, items, value) {
      const workbench = await import('../verification-workbench.mjs');
      if (!items.length || items.some(item => !state.flights.some(leg =>
        leg.id === item.legId && (leg.revision || 1) === item.base))) throw Error('Stale review');
      if (items.some(item => item.field === 'experience') && (action === 'edit' || action.startsWith('bulk')))
        throw Error('Passenger confirmation must be individual.');
      if (action.startsWith('bulk')) {
        const { compatible } = await import('./verification.mjs');
        if (!compatible(items)) throw Error('Incompatible evidence');
      } else if (items.length !== 1) throw Error('Expected one decision');
      switch (action) {
        case 'accept': return workbench.acceptItem(state, items[0], opts);
        case 'edit': return workbench.editItem(state, items[0], value, opts);
        case 'reject': return workbench.rejectItem(state, items[0], opts);
        case 'bulkAccept': return workbench.bulkAccept(state, items, opts);
        case 'bulkReject': return workbench.bulkReject(state, items, opts);
        default: throw Error('Unsupported review action');
      }
    },
    async changeMemory(state, action, { id, item }) {
      const memory = await import('../domain/memory.mjs');
      switch (action) {
        case 'add': return { state: memory.addMemory(state, item) };
        case 'edit': return { state: memory.updateMemory(state, id, item) };
        case 'remove': return { state: memory.removeMemory(state, id) };
        case 'clear': return { state: memory.clearMemory(state) };
        default: throw Error('Unsupported memory operation');
      }
    },
    addWish(state, { kind, code, note }) {
      const item = core.wish({ kind, code: code.trim().toUpperCase(), note: note?.trim() || undefined });
      if (findWish(state.wishes, item.kind, item.code)) return { state, duplicate: true };
      return { state: { ...state, wishes: [...state.wishes, item] } };
    },
    removeWish(state, id) {
      const wishes = state.wishes.filter(item => item.id !== id);
      return { state: wishes.length === state.wishes.length ? state : { ...state, wishes } };
    },
    parse(text) {
      if (typeof text !== 'string') {
        // A calendar or wallet file: parsed on the device, no account, the
        // same pipeline as pasted text after the parse.
        if (text && typeof text === 'object' && text.captureFile) {
          return import('../capture-file.mjs').then(({ parseCaptureFile }) =>
            parseCaptureFile(text.captureFile.name, text.captureFile.bytes, parseOptions()));
        }
        return text.pass.parse(text.years, airports);
      }
      return ingest.parseItinerary(text, parseOptions());
    },
    plan: (state, parsed) => ingest.planIngest(state, parsed, opts),
    choose: ingest.chooseCandidate,
    async addOccurrences(state, items) {
      const { addOccurrences } = await import('./flight-lookup.mjs');
      return addOccurrences(state, items, airports);
    },
    async fillReviewed(state, items) {
      const { fillReviewed } = await import('./dated-review.mjs');
      return fillReviewed(state, items, airports);
    },
    async saveTickets(state, rows) {
      const { applyBatch } = await import('./inbox-plan.mjs');
      return applyBatch(state, rows, airports);
    },
    changeFlight(state, { action, id, revision, fields = {} }) {
      if (!['create', 'edit', 'delete'].includes(action)) flightError('invalid_command');
      const old = action === 'create' ? null : state.flights.find(row => row.id === id);
      if (action !== 'create' && (!old || old.revision !== revision)) flightError('stale_flight');
      if (action === 'delete') {
        if (artifactsForLeg(state, id).length) flightError('attached_flight');
        return { state: { ...state, flights: state.flights.filter(row => row.id !== id) } };
      }
      const patch = Object.fromEntries(EDIT_FIELDS.filter(key => Object.hasOwn(fields, key))
        .map(key => [key, fields[key]]));
      const leg = old ? core.applyUserEdit(old, {
        ...old, ...patch, occurrence: undefined, experience: undefined,
      }, airports) : core.flight(patch, airports);
      if (old && EDIT_FIELDS.every(key => old[key] === leg[key])) return { state, leg: old };
      if (state.flights.some(row => row !== old && core.key(row) === core.key(leg))) flightError('duplicate_flight');
      const flights = old ? state.flights.map(row => row === old ? leg : row) : [...state.flights, leg];
      return { state: { ...state, flights }, leg };
    },
    file(state, plan) {
      const result = ingest.fileIngest(state, plan);
      if (result.changeSet && !result.duplicate)
        result.state = {
          ...result.state,
          audit: [...(result.state.audit || []), core.auditEntry('change.propose', result.changeSet.id)],
        };
      return result;
    },
    setItem(state, id, i, status) {
      const result = changes.setItemStatus(state, id, i, status);
      if (result.state !== state)
        result.state = {
          ...result.state,
          audit: [
            ...(result.state.audit || []),
            core.auditEntry(status === 'rejected' ? 'change.exclude' : 'change.include', id),
          ],
        };
      return result;
    },
    decide(state, id, action) {
      const result =
        action === 'approve'
          ? changes.approveAndCommit(state, id, opts)
          : action === 'reject'
            ? changes.rejectChangeSet(state, id)
            : changes.rebaseChangeSet(state, id, opts);
      if (result.state === state) return result;
      if (
        result.outcome === 'applied' &&
        state.changeSets.find((x) => x.id === id)?.items.some((x) => x.draftId)
      )
        result.state = ingest.markPromoted(result.state, id).state;
      const entries = [core.auditEntry('change.' + action, id)];
      if (result.outcome === 'conflicted') entries.push(core.auditEntry('change.conflict', id));
      result.state = { ...result.state, audit: [...(result.state.audit || []), ...entries] };
      return result;
    },
    finalize(previous, next) {
      if (next.flights !== previous.flights)
        next = { ...next, missions: next.missions.map((m) => core.runMission(m, next.flights, airports)) };
      return core.restore({ ...next, audit: auditChanges(previous, next).slice(-1000) }, airports);
    },
  };
}
