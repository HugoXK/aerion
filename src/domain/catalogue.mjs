// The airline catalogue: every airline the product can name and show a mark
// for. It is a library, never a denominator.
//
// A catalogue entry is an identity, not evidence of current service: the
// operating status of every entry is unverified, and nothing here enters a
// completion ratio. A confirmed leg can still light an entry up — it is then
// shown as collected and outside the active denominator.

export const CATALOGUE_FORMAT = 'aerion-catalogue-v1';
const CATALOGUE_URL = 'data/catalogue/airlines.json';

let catalogue = null;
let state = 'idle'; // idle | ready | missing | error
let byCode = new Map();
let byIcao = new Map();
let lastAttempt = 0;

// A failed read is remembered for a while. Without this a focus on an airline
// field, or opening the palette, would turn into a request loop for as long as
// the node is down. An explicit retry — the wall's 重新加载 button — passes
// `force`, and the test seam forgets the attempt as well.
const RETRY_AFTER_MS = 30000;

export function validateCatalogue(parsed) {
  if (!parsed || parsed.format !== CATALOGUE_FORMAT || !Array.isArray(parsed.rows) || !parsed.rows.length) return false;
  const codes = new Set();
  for (const row of parsed.rows) {
    if (!row || typeof row.code !== 'string' || !row.code || typeof row.name !== 'string' || !row.name) return false;
    if (codes.has(row.code)) return false;
    codes.add(row.code);
  }
  return true;
}

export async function loadCatalogue(url = CATALOGUE_URL, { force = false } = {}) {
  if (!force && (state === 'error' || state === 'missing') && Date.now() - lastAttempt < RETRY_AFTER_MS) {
    return { state, count: 0 };
  }
  lastAttempt = Date.now();
  try {
    const response = await fetch(url, { headers: { Accept: 'application/json' } });
    if (response.status === 404) {
      state = 'missing';
      catalogue = null;
      return { state, count: 0 };
    }
    if (!response.ok) throw new Error(String(response.status));
    const parsed = await response.json();
    if (!validateCatalogue(parsed)) throw new Error('format');
    catalogue = parsed;
    byCode = new Map(parsed.rows.map(row => [row.code, row]));
    byIcao = new Map(parsed.rows.filter(row => row.icao).map(row => [row.icao, row]));
    state = 'ready';
    return { state, count: parsed.rows.length };
  } catch {
    state = 'error';
    catalogue = null;
    byCode = new Map();
    byIcao = new Map();
    return { state, count: 0 };
  }
}

export function catalogueState() {
  return {
    state,
    count: catalogue ? catalogue.rows.length : 0,
    // The day the catalogue file was generated. It is a date the file states,
    // never a version label.
    generated: typeof catalogue?.generated === 'string' ? catalogue.generated : '',
    scope: catalogue?.scope || '',
    notices: catalogue?.notices || [],
    sources: catalogue?.sources || [],
    exclusions: catalogue?.exclusions || null,
  };
}

/** Every catalogue entry, in code order. Empty until the catalogue is loaded. */
export function catalogueAirlines() {
  return catalogue ? catalogue.rows : [];
}

/** One entry by IATA code, then by ICAO code. */
export function catalogueAirline(code) {
  if (!code || state !== 'ready') return null;
  const key = String(code).toUpperCase();
  return byCode.get(key) || byIcao.get(key) || null;
}

/** Test seam: forget the loaded catalogue. */
export function resetCatalogue() {
  catalogue = null;
  state = 'idle';
  byCode = new Map();
  byIcao = new Map();
  lastAttempt = 0;
}

/** Ranked search: exact code, then prefix, then name. */
export function searchCatalogue(query, limit = 20) {
  const needle = String(query || '').trim().toLowerCase();
  if (!needle || state !== 'ready') return [];
  const scored = [];
  for (const row of catalogue.rows) {
    const code = row.code.toLowerCase(), icao = (row.icao || '').toLowerCase(), name = row.name.toLowerCase();
    if (!code.includes(needle) && !icao.includes(needle) && !name.includes(needle)) continue;
    const score = code === needle || icao === needle ? 0 : code.startsWith(needle) || icao.startsWith(needle) ? 1 : name.startsWith(needle) ? 2 : 3;
    scored.push({ row, score });
  }
  return scored.sort((a, b) => a.score - b.score || a.row.code.localeCompare(b.row.code)).slice(0, limit).map(hit => hit.row);
}
