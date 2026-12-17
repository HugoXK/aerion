import * as core from '../core.mjs';
import * as ingest from '../ingest.mjs';
import * as changes from '../changes.mjs';
import { auditChanges } from '../domain/archive-audit.mjs';
import { activeAircraftRegistry, activeAirlineRegistry, lifecycleFacts } from '../domain/registry.mjs';

export function createDomain(airports, index) {
  const opts = { airports };
  return {
    parse(text) {
      if (typeof text !== 'string') return text.pass.parse(text.years, airports);
      return ingest.parseItinerary(text, {
        airports,
        index: index.airports || [],
        carriers: activeAirlineRegistry().entities,
        aircraft: activeAircraftRegistry().entities,
        ceased: lifecycleFacts(),
      });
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
