// Ledger change sets. A change set is a proposal — "this leg could become this"
// — together with the leg revision the proposal was computed against. Nothing
// in this module writes a leg on its own: a proposal is filed, the traveller
// decides, and the commit is a compare-and-swap on every leg the set names. An
// import, an agent or the traveller may propose; only an approval commits.
import { LIMITS, SchemaError, factsFor, flightKey, identityConflict, normalizeChangeSet, normalizeFlight, present } from './schema.mjs';
import { sha256Hex } from './profile-schema.mjs';

const AUTHOR_KIND = { traveller: 'user', import: 'import', agent: 'agent' };
// Fields a proposal may never carry: the identity of the record and the
// bookkeeping the engine owns (revision, timestamps, merge log, provenance).
const META = new Set(['revision', 'updatedAt', 'mergeLog', 'source', 'createdAt']);
const CHANGED_FIELDS = new Set(['date', 'status', 'occurrence', 'experience', 'from', 'to', 'marketingCarrier', 'operatingCarrier', 'flightNumber', 'aircraftPlanned', 'aircraftActual', 'cabin', 'registration', 'seat', 'note', 'departureTime', 'arrivalTime', 'arrivalDate', 'departureZone', 'arrivalZone']);
const text = value => (present(value) ? String(value) : '');

function copyLegs(flights) {
  return (flights || []).map(flight => ({ ...flight, ...(Array.isArray(flight.mergeLog) ? { mergeLog: flight.mergeLog.slice() } : {}) }));
}

function context(flights) {
  return {
    flights,
    index: new Map(flights.map((flight, at) => [flight.id, at])),
    keys: new Map(flights.map((flight, at) => [flightKey(flight), at])),
  };
}

// Would this value be written to this leg? The rules are the ones the direct
// import has always followed: a proposer never overwrites what the traveller
// wrote, never erases a known status or fact with an unstated one, and never
// clears a field. A field the traveller edited in the queue carries the
// traveller's own authority and is written as a manual edit would write it.
function decides(leg, field, value, traveller) {
  if (field === 'id' || META.has(field)) return false;
  const current = text(leg[field]);
  const next = text(value);
  if (current === next) return false;
  if (traveller) return true;
  if (!next) return false;
  if (field === 'status' && next === 'unknown' && current) return false;
  if (field === 'occurrence' && next === 'unknown' && current) return false;
  if (field === 'experience' && next === 'unconfirmed' && current) return false;
  if (current && (leg.source?.kind || 'user') === 'user') return false;
  return true;
}

// Apply one item to the working copy. Returns the fields it wrote, the fields
// a proposer wanted and the rules refused, or the conflict that stops the
// whole set. A conflict never leaves the working copy touched.
function applyItem(ctx, item, set, airports, now) {
  const kind = AUTHOR_KIND[set.author] || 'import';
  const changes = item.changes || [];
  const incoming = {};
  for (const change of changes) incoming[change.field] = present(change.to) ? change.to : undefined;

  if (item.legId) {
    const at = ctx.index.get(item.legId);
    if (at === undefined) return { conflict: { reason: 'leg_missing', legId: item.legId } };
    const leg = ctx.flights[at];
    const revision = Number(leg.revision || 1);
    if (revision !== item.base) {
      return {
        conflict: {
          reason: 'stale_revision',
          legId: leg.id,
          revision,
          detail: `proposed against revision ${item.base}, the leg is at ${revision}`,
        },
      };
    }
    let canonical;
    try {
      canonical = normalizeFlight({ ...leg, ...incoming }, airports, { generateId: false, deriveFacts: false });
    } catch (error) {
      return { conflict: { reason: 'invalid', legId: leg.id, detail: error.message } };
    }
    const draft = { ...leg };
    const written = [];
    const refused = [];
    let byTraveller = false;
    for (const change of changes) {
      const traveller = change.edited === true;
      const value = canonical[change.field];
      if (!decides(leg, change.field, value, traveller)) {
        if (!traveller && present(change.to) && present(leg[change.field])) refused.push(change.field);
        continue;
      }
      if (present(value)) draft[change.field] = value;
      else delete draft[change.field];
      written.push(change.field);
      if (traveller) byTraveller = true;
    }
    if (!written.length) return { written, refused };
    const before = flightKey(leg);
    const after = flightKey(draft);
    if (after !== before && ctx.keys.has(after) && ctx.keys.get(after) !== at) {
      return { conflict: { reason: 'leg_exists', legId: leg.id, detail: after } };
    }
    draft.revision = revision + 1;
    draft.updatedAt = now;
    draft.mergeLog = [...(leg.mergeLog || []), { at: now, kind, changed: written }].slice(-50);
    // A value the traveller typed is a manual record: later imports must not
    // overwrite it, which is what the source kind says.
    if (byTraveller) draft.source = { kind: 'user' };
    ctx.flights[at] = draft;
    if (after !== before) {
      ctx.keys.delete(before);
      ctx.keys.set(after, at);
    }
    return { written, refused };
  }

  let leg;
  try {
    leg = normalizeFlight(
      { ...incoming, source: { kind, ...(set.source?.ref ? { ref: set.source.ref } : {}) } },
      airports,
      { generateId: true, now },
    );
  } catch (error) {
    return { conflict: { reason: 'invalid', detail: error.message } };
  }
  const key = flightKey(leg);
  const existing = ctx.keys.get(key);
  if (existing !== undefined) return { conflict: { reason: 'leg_exists', legId: ctx.flights[existing].id, detail: key } };
  if (ctx.index.has(leg.id)) return { conflict: { reason: 'leg_exists', legId: leg.id, detail: `duplicate id ${leg.id}` } };
  if (changes.some(change => change.edited === true)) leg.source = { kind: 'user' };
  ctx.flights.push(leg);
  ctx.index.set(leg.id, ctx.flights.length - 1);
  ctx.keys.set(key, ctx.flights.length - 1);
  return { written: changes.map(change => change.field), refused: [] };
}

function contentChanges(incoming, row) {
  const changes = [];
  if (present(row?.id)) changes.push({ field: 'id', to: String(row.id) });
  for (const [field, value] of Object.entries(incoming)) {
    if (field === 'id' || META.has(field) || !present(value)) continue;
    changes.push({ field, to: String(value) });
  }
  return changes;
}

function diffItem(leg, incoming, number) {
  const changes = [];
  for (const [field, value] of Object.entries(incoming)) {
    if (field === 'id' || META.has(field) || !present(value)) continue;
    if (!decides(leg, field, value, false)) continue;
    const change = { field, to: String(value) };
    if (present(leg[field])) change.from = String(leg[field]);
    changes.push(change);
  }
  if (!changes.length) return null;
  return { legId: leg.id, base: Number(leg.revision || 1), row: number, changes };
}

/**
 * Plan a batch of flight-shaped rows as change-set items. Nothing is written:
 * the returned `flights` is what the archive would become if the traveller
 * approved every item, which is what a preview needs in order to say what the
 * import would and would not count.
 */
export function planChanges(existing, rows, airports, options = {}) {
  const now = options.now || new Date().toISOString();
  const set = { author: options.author || 'import', source: options.source };
  const ctx = context((existing || []).map(flight => normalizeFlight(flight, airports, { generateId: false })));
  const items = [];
  const results = [];
  const conflicts = [];
  const errors = [];
  let added = 0;
  let updated = 0;
  let duplicates = 0;

  rows.forEach((row, position) => {
    const number = position + 1;
    try {
      const incoming = normalizeFlight({ ...(options.source ? { source: options.source } : {}), ...row }, airports, { generateId: true, now });
      const key = flightKey(incoming);
      const at = ctx.keys.get(key);
      if (at === undefined) {
        if (present(row?.id) && ctx.index.has(row.id)) {
          throw new SchemaError('duplicate_flight_id', `Duplicate flight id ${row.id}`, { id: row.id });
        }
        const item = { row: number, changes: contentChanges(incoming, row) };
        const outcome = applyItem(ctx, item, set, airports, now);
        if (outcome.conflict) throw new SchemaError('flight_conflict', `Flight ${outcome.conflict.detail || key} already exists`, { key });
        items.push(item);
        added++;
        results.push({ row: number, outcome: 'added', id: ctx.flights[ctx.flights.length - 1].id, key });
        return;
      }
      if (incoming.id !== ctx.flights[at].id && ctx.index.has(incoming.id)) {
        throw new SchemaError('duplicate_flight_id', `Duplicate flight id ${incoming.id}`, { id: incoming.id });
      }
      // Same key, but the two rows record different facts about the leg. The
      // row is reported, never proposed: merging would replace a fact and
      // adding it would invent a second leg.
      const field = identityConflict(ctx.flights[at], incoming);
      if (field) {
        const existingLeg = ctx.flights[at];
        const conflict = {
          row: number,
          outcome: 'conflict',
          id: existingLeg.id,
          key,
          column: field,
          code: 'flight_conflict',
          existingValue: String(existingLeg[field] || '').toUpperCase(),
          incomingValue: String(incoming[field] || '').toUpperCase(),
          error: `Flight ${key} already records ${field} ${String(existingLeg[field] || '').toUpperCase()}; this row records ${String(incoming[field] || '').toUpperCase()}`,
        };
        conflicts.push(conflict);
        results.push(conflict);
        return;
      }
      const item = diffItem(ctx.flights[at], incoming, number);
      if (!item) {
        duplicates++;
        results.push({ row: number, outcome: 'duplicate', id: ctx.flights[at].id, key });
        return;
      }
      const outcome = applyItem(ctx, item, set, airports, now);
      if (outcome.conflict) {
        const conflict = {
          row: number,
          outcome: 'conflict',
          id: item.legId,
          key,
          column: 'identity',
          code: 'flight_conflict',
          existingValue: outcome.conflict.detail || key,
          incomingValue: key,
          error: `Flight ${outcome.conflict.detail || key} already exists`,
        };
        conflicts.push(conflict);
        results.push(conflict);
        return;
      }
      items.push(item);
      updated++;
      results.push({ row: number, outcome: 'updated', id: item.legId, key });
    } catch (error) {
      const column = error.details?.path || (error.details?.id ? 'id' : error.details?.key || '');
      errors.push({ row: number, error: error.message, column, code: error.code });
      results.push({ row: number, outcome: 'invalid', column, code: error.code, error: error.message });
    }
  });
  return { items, results, conflicts, errors, added, updated, duplicates, flights: ctx.flights };
}

/** The idempotency key of a proposal: the same author, source and items file one set. */
export function changeSetKey(author, source, items) {
  return sha256Hex(JSON.stringify({ author, ref: source?.ref || '', items }));
}

/** File a proposal. The same key twice files nothing the second time. */
export function proposeChangeSet(state, input, options = {}) {
  const sets = state.changeSets || [];
  const existing = sets.find(set => set.idempotencyKey === input.idempotencyKey);
  if (existing) return { state, changeSet: existing, duplicate: true };
  const now = options.now || new Date().toISOString();
  const changeSet = normalizeChangeSet({ ...input, status: 'proposed', createdAt: input.createdAt || now, updatedAt: now }, { now });
  const artifactIds = new Set((state.artifacts || []).map(artifact => artifact.id));
  for (const item of changeSet.items) {
    for (const id of item.evidenceIds || []) {
      if (!artifactIds.has(id)) {
        throw new SchemaError('change_evidence_unknown', `Change set ${changeSet.id} cites unknown evidence record ${id}`, { id, changeSet: changeSet.id });
      }
    }
  }
  if (sets.length >= LIMITS.changeSets) throw new SchemaError('archive_limit', 'Too many change sets');
  return { state: { ...state, changeSets: [...sets, changeSet] }, changeSet, duplicate: false };
}

/** The traveller's decision. It records the approval; it writes no leg. */
export function approveChangeSet(state, id, options = {}) {
  const sets = state.changeSets || [];
  const set = sets.find(row => row.id === id);
  if (!set) return { state, outcome: 'missing' };
  if (set.status !== 'proposed') return { state, outcome: 'noop' };
  const now = options.now || new Date().toISOString();
  return {
    state: { ...state, changeSets: sets.map(row => (row.id === id ? { ...row, status: 'approved', updatedAt: now } : row)) },
    outcome: 'approved',
  };
}

/**
 * Commit a proposal with compare-and-swap on every leg it names. The set is
 * one transaction: either every item is written, or nothing is and the set
 * records what stopped it. Committing an applied set again is a no-op.
 */
export function commitChangeSet(state, id, options = {}) {
  const sets = state.changeSets || [];
  const set = sets.find(row => row.id === id);
  if (!set) return { state, outcome: 'missing' };
  if (set.status !== 'proposed' && set.status !== 'approved') return { state, outcome: 'noop' };
  if (!set.items.some(item => (item.status || 'proposed') === 'proposed')) return { state, outcome: 'noop', reason: 'no_items' };
  const now = options.now || new Date().toISOString();
  const ctx = context(copyLegs(state.flights));
  const conflicts = [];
  const written = [];
  const refused = [];
  set.items.forEach((item, index) => {
    if ((item.status || 'proposed') !== 'proposed') return;
    const outcome = applyItem(ctx, item, set, options.airports, now);
    if (outcome.conflict) {
      conflicts.push({ item: index, ...outcome.conflict });
      return;
    }
    for (const field of outcome.written) written.push({ item: index, field });
    for (const field of outcome.refused) refused.push({ item: index, field });
  });
  if (conflicts.length) {
    return {
      state: { ...state, changeSets: sets.map(row => (row.id === id ? { ...row, status: 'conflicted', updatedAt: now, conflicts } : row)) },
      outcome: 'conflicted',
      conflicts,
    };
  }
  const next = { ...set, status: 'applied', updatedAt: now, resolvedAt: now };
  delete next.conflicts;
  return {
    state: { ...state, flights: ctx.flights, changeSets: sets.map(row => (row.id === id ? next : row)) },
    outcome: 'applied',
    written: written.length,
    refused,
  };
}

/**
 * The traveller's decision and the write, in one step: the approval is
 * recorded first, then the set is committed. A conflict leaves the approval
 * recorded and the set conflicted, so the queue can say exactly what stopped it.
 */
export function approveAndCommit(state, id, options = {}) {
  const approved = approveChangeSet(state, id, options);
  if (approved.outcome === 'missing') return { state, outcome: 'missing' };
  const committed = commitChangeSet(approved.state, id, options);
  return { ...committed, approved: approved.outcome === 'approved' };
}

export function rejectChangeSet(state, id, options = {}) {
  const sets = state.changeSets || [];
  const set = sets.find(row => row.id === id);
  if (!set) return { state, outcome: 'missing' };
  if (set.status !== 'proposed' && set.status !== 'approved' && set.status !== 'conflicted') return { state, outcome: 'noop' };
  const now = options.now || new Date().toISOString();
  const next = { ...set, status: 'rejected', updatedAt: now, resolvedAt: now };
  delete next.conflicts;
  return { state: { ...state, changeSets: sets.map(row => (row.id === id ? next : row)) }, outcome: 'rejected' };
}

/** Exclude one item from a proposal, or put it back. Excluded items are never written. */
export function setItemStatus(state, id, item, status, options = {}) {
  const sets = state.changeSets || [];
  const set = sets.find(row => row.id === id);
  if (!set) return { state, outcome: 'missing' };
  if (set.status !== 'proposed' || !set.items[item]) return { state, outcome: 'noop' };
  const now = options.now || new Date().toISOString();
  const next = { ...set, updatedAt: now, items: set.items.map((row, index) => (index === item ? { ...row, status } : row)) };
  return { state: { ...state, changeSets: sets.map(row => (row.id === id ? next : row)) }, outcome: status };
}

/**
 * The traveller edits a proposed value. The edit carries the traveller's own
 * authority, so an approval writes it even over a value the traveller wrote
 * before. Editing the status carries the two facts with it, exactly as the
 * ledger form does.
 */
export function editChange(state, id, itemIndex, field, value, options = {}) {
  const sets = state.changeSets || [];
  const set = sets.find(row => row.id === id);
  if (!set) return { state, outcome: 'missing' };
  const item = set.items[itemIndex];
  if (set.status !== 'proposed' || !item) return { state, outcome: 'noop' };
  if (!CHANGED_FIELDS.has(field)) {
    throw new SchemaError('invalid_field', `Unknown flight field ${field}`, { path: field, reason: 'field' });
  }
  const now = options.now || new Date().toISOString();
  const typed = String(value ?? '').trim();
  const leg = item.legId ? (state.flights || []).find(row => row.id === item.legId) : null;
  // The value is checked against the field's own rule before it is stored, so
  // a typo is refused while the traveller is looking at it.
  let canonical = typed;
  if (leg) {
    const checked = normalizeFlight({ ...leg, [field]: typed || undefined }, options.airports, { generateId: false, deriveFacts: false });
    canonical = text(checked[field]);
  } else {
    // A new leg may still be missing a required field the traveller is not
    // editing, so the record as a whole cannot be required to normalise. It is
    // checked twice instead: once as the item proposes it, once with the typed
    // value. An error the item already carries is not the traveller's; an error
    // this edit adds, or one about the edited field itself, is refused here
    // with its reason — never silently at the approval, where it would lose
    // the whole proposal after the queue had shown the value as accepted.
    const proposed = Object.fromEntries(item.changes.map(change => [change.field, change.to]));
    const probe = { generateId: false, deriveFacts: false };
    const before = [];
    normalizeFlight({ ...proposed }, options.airports, { ...probe, errors: before });
    const after = [];
    const checked = normalizeFlight({ ...proposed, [field]: typed || undefined }, options.airports, { ...probe, errors: after });
    const same = (left, right) =>
      left.code === right.code && left.details?.path === right.details?.path && left.details?.reason === right.details?.reason;
    const refusal =
      // The edited field's own rule.
      after.find(error => String(error.details?.path || '') === field) ||
      // A rule that spans fields, which this edit is what breaks.
      after.find(error => !before.some(seen => same(seen, error))) ||
      // An error that names no field cannot be shown to belong to a field the
      // traveller is not editing, so it is never tolerated: the value would be
      // stored without having been checked at all.
      after.find(error => !error.details?.path);
    if (refusal) throw refusal;
    canonical = text(checked[field]);
  }
  const changes = item.changes.map(change => (change.field === field ? { ...change, to: canonical, edited: true } : change));
  if (!changes.some(change => change.field === field)) {
    const change = { field, to: canonical, edited: true };
    if (leg && present(leg[field])) change.from = String(leg[field]);
    changes.push(change);
  }
  if (field === 'status') {
    for (const [name, fact] of Object.entries(factsFor(canonical))) {
      const at = changes.findIndex(change => change.field === name);
      const change = { field: name, to: fact, edited: true };
      if (leg && present(leg[name])) change.from = String(leg[name]);
      if (at < 0) changes.push(change);
      else changes[at] = { ...changes[at], ...change };
    }
  }
  const next = { ...set, updatedAt: now, items: set.items.map((row, index) => (index === itemIndex ? { ...row, changes } : row)) };
  return { state: { ...state, changeSets: sets.map(row => (row.id === id ? next : row)) }, outcome: 'edited' };
}

/**
 * Re-read a conflicted proposal against the archive as it is now: every item
 * gets the leg's current revision and current values, and the set becomes a
 * proposal again. Nothing is written; a leg that no longer exists, or a new
 * leg that now exists, stays a conflict the traveller has to decide.
 */
export function rebaseChangeSet(state, id, options = {}) {
  const sets = state.changeSets || [];
  const set = sets.find(row => row.id === id);
  if (!set) return { state, outcome: 'missing' };
  if (set.status !== 'conflicted') return { state, outcome: 'noop' };
  const now = options.now || new Date().toISOString();
  const ctx = context(copyLegs(state.flights));
  const items = [];
  const conflicts = [];
  set.items.forEach((item, index) => {
    if ((item.status || 'proposed') !== 'proposed') {
      items.push(item);
      return;
    }
    if (!item.legId) {
      const outcome = applyItem(ctx, item, set, options.airports, now);
      if (outcome.conflict) conflicts.push({ item: index, ...outcome.conflict });
      else items.push(item);
      return;
    }
    const at = ctx.index.get(item.legId);
    if (at === undefined) {
      conflicts.push({ item: index, reason: 'leg_missing', legId: item.legId });
      return;
    }
    const leg = ctx.flights[at];
    const changes = item.changes
      .map(change => {
        const next = { ...change };
        if (present(leg[change.field])) next.from = String(leg[change.field]);
        else delete next.from;
        return next;
      })
      .filter(change => text(leg[change.field]) !== text(change.to));
    if (!changes.length) return;
    const rebased = { ...item, base: Number(leg.revision || 1), changes };
    const outcome = applyItem(ctx, rebased, set, options.airports, now);
    if (outcome.conflict) conflicts.push({ item: index, ...outcome.conflict });
    // A change the rules would refuse now — the traveller has recorded that
    // field since — is dropped instead of being proposed again: the proposal
    // says what the archive would become, and it would become nothing here.
    else if (outcome.written.length) items.push(rebased);
  });
  if (conflicts.length) {
    return {
      state: { ...state, changeSets: sets.map(row => (row.id === id ? { ...row, updatedAt: now, conflicts } : row)) },
      outcome: 'conflicted',
      conflicts,
    };
  }
  if (!items.length) return { state, outcome: 'noop', reason: 'nothing_left' };
  const next = { ...set, status: 'proposed', updatedAt: now, items };
  delete next.conflicts;
  return { state: { ...state, changeSets: sets.map(row => (row.id === id ? next : row)) }, outcome: 'proposed' };
}

/** Drop the proposals that are already decided. Open and conflicted sets stay. */
export function clearResolvedChangeSets(state) {
  const sets = state.changeSets || [];
  const kept = sets.filter(set => set.status !== 'applied' && set.status !== 'rejected');
  return kept.length === sets.length ? state : { ...state, changeSets: kept };
}
