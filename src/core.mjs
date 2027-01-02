import { CSV_FIELDS, SCHEMA_VERSION, applyUserEdit, auditEntry, downgradeArchive, factsFor, flightKey, identityConflict, normalizeArchive, normalizeDraft, normalizeEvidence, normalizeFlight, normalizeMission, normalizeWish, reconcileFlights } from './schema.mjs';
import { isConfirmed, experiencedCarrier } from './domain/semantics.mjs';
import { arc, distance, legDistance, legCountry } from './domain/geo.mjs';
import { headline, stats as ledgerStats, tally } from './domain/collection.mjs';

export const VERSION = SCHEMA_VERSION;
export const fields = CSV_FIELDS;
export const blank = () => ({ version: VERSION, flights: [], missions: [], wishes: [], audit: [], drafts: [], assertions: [], artifacts: [], changeSets: [], settings: {} });
const text = (v, max = 120) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
export function flight(input, airports) {
  return normalizeFlight(input, airports, { generateId: true });
}
// A draft is a memory that is not yet a leg: no date, no airports, no flight
// number. It is stored with the archive and read by nothing that counts.
export function draft(input, options = {}) {
  return normalizeDraft(input, options);
}
export function wish(input) {
  return normalizeWish({ createdAt: new Date().toISOString(), ...input });
}
export const key = flightKey;
export function mergeFlights(old, rows, airports, options = {}) {
  return reconcileFlights(old, rows, airports, options);
}
export { applyUserEdit, auditEntry, arc, distance, legDistance, legCountry, identityConflict, downgradeArchive, factsFor };

// Ledger predicates and totals live in the domain layer; this module keeps the
// historical import paths so the ledger, import and mission code stays small.
export { isConfirmed, experiencedCarrier };
export { isPending, bookedCarriers, carriersOf, experiencedAircraft, plannedAircraft, experiencedEntity, equipmentChanged, matchesEntity, FLIGHT_STATUSES, FLIGHT_STATUS_LABELS } from './domain/semantics.mjs';
// `stats` is the five published headline totals; `ledgerStats` adds the detail
// a surface needs to be honest about what it could not count.
export const stats = (flights, airports) => headline(ledgerStats(flights, airports));
export { ledgerStats };
export const catalogue = tally;

export function parseTable(raw, delimiter = ',') {
  const rows = [];
  let row = [], v = '', quoted = false, closed = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (quoted) {
      if (c === '"') {
        if (raw[i + 1] === '"') {
          v += '"';
          i++;
        } else {
          quoted = false;
          closed = true;
        }
      } else v += c;
    } else if (c === delimiter || c === '\n' || c === '\r') {
      row.push(v);
      v = '';
      closed = false;
      if (c !== delimiter) {
        if (c === '\r' && raw[i + 1] === '\n') i++;
        if (row.some(Boolean)) rows.push(row);
        row = [];
      }
    } else if (c === '"' && !v && !closed) quoted = true;
    else if (closed || c === '"') throw Error('CSV 引号格式错误');
    else v += c;
  }
  if (quoted) throw Error('CSV 引号未闭合');
  row.push(v);
  if (row.some(Boolean)) rows.push(row);
  const head = rows.shift()?.map(x => x.replace(/^\uFEFF/, '').trim());
  if (!head || new Set(head).size !== head.length) throw Error('CSV 表头为空或重复');
  return {
    headers: head,
    rows: rows.map(r => {
      if (r.length !== head.length) throw Error('CSV 列数不一致');
      return Object.fromEntries(head.map((k, i) => [k, r[i]]));
    }),
  };
}
export function parseCSV(raw) {
  const table = parseTable(raw);
  if (!['date', 'from', 'to'].every(k => table.headers.includes(k))) throw Error('CSV 必须包含 date,from,to');
  return table.rows;
}
export function toCSV(rows) {
  return [
    fields.join(','),
    ...rows.map(r => fields.map(k => '"' + String(r[k] ?? '').replace(/^[\s]*[=+@-]/, "'$&").replaceAll('"', '""') + '"').join(',')),
  ].join('\r\n');
}

export const categories = ['airports', 'airlines', 'aircraft', 'flights', 'airport'];
export function mission(input, airports) {
  return normalizeMission(input, airports);
}
export function evidence(input) {
  return normalizeEvidence({ at: new Date().toISOString(), ...input });
}
export function addEvidence(m, input) {
  const e = evidence(input);
  return { ...m, evidence: [...(m.evidence || []), e].slice(-100) };
}
export function runMission(m, f, airports, now = new Date().toISOString()) {
  const progress = m.category === 'airport'
    ? Number(f.some(x => isConfirmed(x) && (x.from === m.airport || x.to === m.airport)))
    : stats(f, airports)[m.category];
  const status = progress >= m.target ? 'completed' : 'active';
  return { ...m, progress, status, runs: [...(m.runs || []), { at: now, progress, status, source: 'local flight ledger' }].slice(-50) };
}
export function restore(input, airports) {
  return normalizeArchive(input, airports);
}
export { text };
