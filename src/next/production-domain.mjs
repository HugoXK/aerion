import { findWish } from '../domain/wishes.mjs';
import * as core from '../core.mjs';
import * as ingest from '../ingest.mjs';
import * as changes from '../changes.mjs';
import { parseCaptureFile } from '../capture-file.mjs';
import { auditChanges } from '../domain/archive-audit.mjs';
import { activeAircraftRegistry, activeAirlineRegistry, lifecycleFacts } from '../domain/registry.mjs';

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
          return parseCaptureFile(text.captureFile.name, text.captureFile.bytes, parseOptions());
        }
        return text.pass.parse(text.years, airports);
      }
      return ingest.parseItinerary(text, parseOptions());
    },
    plan: (state, parsed) => ingest.planIngest(state, parsed, opts),
    choose: ingest.chooseCandidate,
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
