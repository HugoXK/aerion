import { parseFlightNumber, numberIdentity } from './flight-number.mjs';
import { bookingStatus, localDayOf } from './next-flight.mjs';
import { flight } from '../core.mjs';
import { applyUserEdit } from '../schema.mjs';

export const fields = ['date', 'flightNumber', 'from', 'to', 'departureTime', 'arrivalDate', 'arrivalTime', 'seat', 'cabin'];
const extras = fields.slice(4);
const fail = code => { throw Object.assign(Error(code), { code }); };
const route = leg => [leg.date, leg.from, leg.to].join('|');

// A ticket is evidence of a booking only. Never take identity, provenance,
// operating carrier or passenger confirmation from an extracted row.
export function inspect(rows, existing, airports, validated = null) {
  const byRoute = new Map();
  for (const leg of existing) {
    const id = route(leg);
    if (!byRoute.has(id)) byRoute.set(id, []);
    byRoute.get(id).push(leg);
  }
  const today = localDayOf();
  const selected = new Map();
  return rows.map(({ values, checked, review }, index) => {
    const input = {};
    for (const name of fields) {
      const value = values[name];
      if (typeof value === 'string' && value.trim()) input[name] = value.trim().toUpperCase();
    }
    if (!input.date || !input.from || !input.to) return { kind: 'incomplete' };
    if (!airports.has(input.from) || !airports.has(input.to) || input.from === input.to) return { kind: 'airport' };
    if (input.flightNumber) {
      const parsed = parseFlightNumber(input.flightNumber);
      if (!parsed) return { kind: 'number' };
      input.flightNumber = parsed.code;
    }
    if (input.cabin && !['F','J','W','Y'].includes(input.cabin)) return { kind: 'invalid' };
    if (input.seat && !/^[1-9]\d{0,2}[A-Z]$/.test(input.seat)) return { kind: 'seat' };
    input.status = bookingStatus(input.date, today);
    let leg;
    try { leg = flight(input, airports); } catch { return { kind: 'invalid' }; }
    if (fields.some(name => input[name] && leg[name] !== input[name])) return { kind: 'invalid' };
    if (validated) validated[index] = leg;
    const key = route(leg);
    const number = numberIdentity(leg.flightNumber);
    const possible = other => !other.flightNumber || !number || numberIdentity(other.flightNumber) === number;
    const matches = (byRoute.get(key) || []).filter(possible);
    const batch = selected.get(key) || [];
    if (batch.some(possible)) return { kind: 'repeated' };
    if (matches.length > 1 || (matches.length && (!leg.flightNumber || !matches[0].flightNumber)))
      return { kind: 'ambiguous' };
    let decision = { kind: 'create', leg };
    if (matches.length) {
      const old = matches[0];
      const conflicts = extras.filter(k => old[k] && leg[k] && old[k] !== leg[k]);
      // A choice applies only to the exact pair shown, never to a later edit,
      // another booking, or a newer revision of the same flight.
      const context = conflicts.length ? {
        old, conflicts, pair: JSON.stringify([old.id, old.revision, fields.map(k => [old[k], leg[k]])]),
      } : {};
      if (review && (!context.pair || review.pair !== context.pair)) return { kind: 'stale' };
      if (conflicts.some(k => !['keep', 'replace'].includes(review?.choices?.[k])))
        return { ...context, kind: 'conflict' };
      const replacements = conflicts.filter(k => review.choices[k] === 'replace');
      const keys = extras.filter(k => !old[k] && leg[k]).concat(replacements);
      if (!keys.length) return { ...context, kind: 'duplicate' };
      const patch = Object.fromEntries(keys.map(k => [k, leg[k]]));
      try {
        const edited = applyUserEdit(old, { ...old, ...patch }, airports);
        if (keys.some(k => edited[k] !== patch[k])) return { ...context, kind: 'invalid' };
        decision = { ...context, kind: replacements.length ? 'revise' : 'enrich', keys, replacements, leg: edited };
      } catch { return { ...context, kind: 'invalid' }; }
    } else if (review) {
      return { kind: 'stale' };
    }
    if (checked) selected.set(key, [...batch, leg]);
    return decision;
  });
}

// Compare ticket values before archive enrichment, including the unchecked
// copies. An archive value is never presented as evidence from another ticket.
export function planTickets(rows, existing, airports) {
  const validated = [];
  const decisions = inspect(rows, existing, airports, validated);
  const groups = new Map();
  validated.forEach((leg, i) => {
    if (!leg.flightNumber || decisions[i].kind === 'ambiguous') return;
    const key = route(leg) + '|' + numberIdentity(leg.flightNumber);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(i);
  });
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const selected = group.filter(i => rows[i].checked);
    if (selected.length > 1) continue;
    const target = selected[0] ?? group[0];
    const patch = {}, conflicts = [];
    for (const key of extras) {
      const values = new Set(group.map(i => validated[i][key]).filter(Boolean));
      if (values.size > 1) conflicts.push(key);
      else if (values.size && !validated[target][key]) patch[key] = [...values][0];
    }
    // Different seats or departure times might belong to different people
    // or schedules. Do not mix even the seemingly compatible fields.
    if (conflicts.length) decisions[target].disagreements = conflicts;
    else if (Object.keys(patch).length) {
      const values = { ...rows[target].values, ...patch };
      const [merged] = inspect([{ values }], [], airports);
      if (merged.leg) decisions[target].completion = patch;
    }
  }
  return decisions;
}

export function applyBatch(state, rows, airports) {
  if (!Array.isArray(rows) || !rows.length || rows.length > 128) fail('invalid_batch');
  const plans = inspect(rows, state.flights, airports).filter((_, i) => rows[i].checked === true);
  if (!plans.length || plans.some(plan => !plan.leg)) fail('review_required');
  const updates = new Map(plans.filter(p => p.kind === 'enrich' || p.kind === 'revise').map(p => [p.leg.id, p.leg]));
  const created = plans.filter(p => p.kind === 'create').map(p => p.leg);
  const flights = state.flights.map(leg => updates.get(leg.id) || leg).concat(created);
  return { state: { ...state, flights }, created: created.length, updated: updates.size };
}
