import { CSV_FIELDS, SCHEMA_VERSION, applyUserEdit, auditEntry, flightKey, normalizeArchive, normalizeEvidence, normalizeFlight, normalizeMission, reconcileFlights } from './schema.mjs';

export const VERSION = SCHEMA_VERSION;
export const fields = CSV_FIELDS;
export const blank = () => ({ version: VERSION, flights: [], missions: [], audit: [] });
const text = (v, max = 120) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
export function flight(input, airports) {
  return normalizeFlight(input, airports, { generateId: true });
}
export const key = flightKey;
export function mergeFlights(old, rows, airports, options = {}) {
  return reconcileFlights(old, rows, airports, options);
}
export { applyUserEdit, auditEntry };
export function parseTable(raw) {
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
    } else if (c === ',' || c === '\n' || c === '\r') {
      row.push(v);
      v = '';
      closed = false;
      if (c !== ',') {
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
const radians = x => (x * Math.PI) / 180, deg = x => (x * 180) / Math.PI;
function vector(a) {
  let lat = radians(a[2]), lon = radians(a[3]);
  return [Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat)];
}
export function distance(a, b) {
  const x = vector(a), y = vector(b);
  return 6371 * Math.acos(Math.min(1, Math.max(-1, x.reduce((s, v, i) => s + v * y[i], 0))));
}
export function arc(a, b, n = 64) {
  const x = vector(a), y = vector(b), w = distance(a, b) / 6371;
  let segments = [[]];
  for (let i = 0; i <= n; i++) {
    let t = i / n, v;
    if (Math.abs(Math.sin(w)) < 1e-9) {
      let axis = Math.abs(x[2]) < 0.9 ? [0, 0, 1] : [0, 1, 0],
        z = [x[1] * axis[2] - x[2] * axis[1], x[2] * axis[0] - x[0] * axis[2], x[0] * axis[1] - x[1] * axis[0]],
        norm = Math.hypot(...z);
      v = x.map((k, j) => k * Math.cos(w * t) + (z[j] / norm) * Math.sin(w * t));
    } else v = x.map((k, j) => (k * Math.sin((1 - t) * w) + y[j] * Math.sin(t * w)) / Math.sin(w));
    let point = [deg(Math.atan2(v[1], v[0])), deg(Math.atan2(v[2], Math.hypot(v[0], v[1])))];
    let last = segments.at(-1).at(-1);
    if (last && Math.abs(last[0] - point[0]) > 180) {
      let edge = last[0] > 0 ? 180 : -180,
        shift = point[0] + 2 * edge,
        lat = last[1] + ((point[1] - last[1]) * (edge - last[0])) / (shift - last[0]);
      segments.at(-1).push([edge, lat]);
      segments.push([[-edge, lat]]);
    }
    segments.at(-1).push(point);
  }
  return segments;
}
export const stats = (f, airports) => {
  const rows = f.filter(isFlown);
  const unique = k => new Set(rows.map(x => x[k]).filter(Boolean)).size;
  return {
    flights: rows.length,
    airports: new Set(rows.flatMap(x => [x.from, x.to])).size,
    airlines: unique('marketingCarrier'),
    aircraft: unique('aircraftActual'),
    km: Math.round(rows.reduce((s, x) => s + distance(airports.get(x.from), airports.get(x.to)), 0)),
  };
};
export const catalogue = (f, k) => {
  const map = new Map();
  for (const x of f) if (x[k]) map.set(x[k], (map.get(x[k]) || 0) + 1);
  return [...map].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
};
// Only explicit planned or cancelled legs are excluded. Diverted still flew;
// unknown is kept so v1 imports without a status remain visible.
export const isFlown = f => f.status !== 'scheduled' && f.status !== 'cancelled';
// A confirmed leg is one the ledger can prove was operated. Unknown stays
// visible everywhere but is never presented as a completed experience.
export const isConfirmed = f => f.status === 'flown' || f.status === 'diverted';
// The airline actually experienced is the marketing brand plus the operator.
export const airlineCodesOf = f => [...new Set([f.marketingCarrier, f.operatingCarrier].filter(Boolean))];
// The aircraft experienced is the one that actually flew; a planned type alone
// is a booking intention, not an experience.
export const aircraftOf = f => f.aircraftActual || '';
export const equipmentChanged = f =>
  Boolean(f.aircraftPlanned && f.aircraftActual && f.aircraftPlanned !== f.aircraftActual);
// One shared matcher so the catalogue, the map and the detail page can never
// disagree about whether a leg belongs to an entity.
export function matchesEntity(f, kind, code) {
  if (kind === 'airport') return f.from === code || f.to === code;
  if (kind === 'aircraft') return f.aircraftActual === code;
  return airlineCodesOf(f).includes(code);
}
export const categories = ['airports', 'airlines', 'aircraft', 'flights', 'airport'];
export function mission(input) {
  return normalizeMission(input, input?.airports);
}
export function evidence(input) {
  return normalizeEvidence({ at: new Date().toISOString(), ...input });
}
export function addEvidence(m, input) {
  const e = evidence(input);
  return { ...m, evidence: [...(m.evidence || []), e].slice(-100) };
}
export function runMission(m, f, airports, now = new Date().toISOString()) {
  const progress = m.category === 'airport' ? Number(f.some(x => x.from === m.airport || x.to === m.airport)) : stats(f, airports)[m.category],
    status = progress >= m.target ? 'completed' : 'active';
  return { ...m, progress, status, runs: [...(m.runs || []), { at: now, progress, status, source: 'local flight ledger' }].slice(-50) };
}
export function restore(input, airports) {
  return normalizeArchive(input, airports);
}
export { text };
