// The passenger library: every airliner type and every passenger airline the
// deterministic rule lists, from a pinned CC0 Wikidata extract. It is an
// identity layer, never a denominator: a row can be shown, searched and lit by
// a confirmed leg, and nothing here enters a completion figure.
//
// A code is not an identity in this pack. 765 of its 1,064 IATA codes are
// claimed by more than one airline, 226 of its 2,084 ICAO codes are shared,
// and only 28 of its 985 types carry a designator the product's own registry
// knows. Every lookup by code therefore returns every candidate and leaves the
// decision to the caller; nothing in this module resolves a code to one row.

export const LIBRARY_FORMAT = 'aerion-passenger-library-v1';
const LIBRARY_URL = 'data/library/passenger-library.json';
const DESIGNATOR_STATES = ['registry', 'ambiguous', 'unverified', 'none'];
const KINDS = ['aircraft', 'airline'];

// A failed read is remembered for a while, so that opening the Hangar or the
// palette cannot turn into a request loop while the node is down. An explicit
// retry passes `force`, and the test seam forgets the attempt as well.
const RETRY_AFTER_MS = 30000;

let library = null;
let state = 'idle'; // idle | ready | missing | error
let failure = '';
let lastAttempt = 0;
let aircraftById = new Map();
let airlineById = new Map();
let aircraftByCode = new Map();
let airlineByCode = new Map();

const isText = value => typeof value === 'string' && value.length > 0;
const isTextList = value => Array.isArray(value) && value.every(isText);

/** The row the rule left out: what it is, how it was recognised and why. */
function validExclusion(row) {
  return Boolean(row) && isText(row.id) && isText(row.name) && isText(row.kind) && isText(row.via) && isText(row.reason);
}

export function validateLibrary(parsed) {
  if (!parsed || parsed.format !== LIBRARY_FORMAT) return false;
  if (!isText(parsed.version) || !isText(parsed.retrievedAt)) return false;
  if (!Array.isArray(parsed.aircraft) || !Array.isArray(parsed.airlines)) return false;
  if (!parsed.aircraft.length || !parsed.airlines.length) return false;
  const counts = parsed.counts;
  if (!counts || typeof counts !== 'object') return false;
  if (counts.aircraft !== parsed.aircraft.length || counts.airlines !== parsed.airlines.length) return false;
  const excluded = parsed.excluded;
  if (!excluded || !Array.isArray(excluded.aircraft) || !Array.isArray(excluded.airlines)) return false;
  if (counts.excludedAircraft !== excluded.aircraft.length || counts.excludedAirlines !== excluded.airlines.length) return false;
  if (!excluded.aircraft.every(validExclusion) || !excluded.airlines.every(validExclusion)) return false;
  const outOfScope = parsed.outOfScope;
  if (!outOfScope || !Array.isArray(outOfScope.airlines)) return false;
  if (counts.outOfScopeAirlines !== outOfScope.airlines.length) return false;
  if (!outOfScope.airlines.every(row => row && isText(row.id) && isText(row.name) && isText(row.reason))) return false;

  const aircraftIds = new Set();
  for (const row of parsed.aircraft) {
    if (!row || !isText(row.id) || aircraftIds.has(row.id)) return false;
    if (!row.names || !isText(row.names.en)) return false;
    if (!DESIGNATOR_STATES.includes(row.designatorState)) return false;
    // A published designator is one the product's registry knows; a row that
    // claims the state without the designator is not addressable, and a row
    // that is not in that state never publishes one.
    if (row.designatorState === 'registry' ? !isText(row.designator) : row.designator != null) return false;
    if (!isTextList(row.designators)) return false;
    if (row.makers != null && !isTextList(row.makers)) return false;
    aircraftIds.add(row.id);
  }
  const airlineIds = new Set();
  for (const row of parsed.airlines) {
    if (!row || !isText(row.id) || airlineIds.has(row.id)) return false;
    if (!row.names || !isText(row.names.en)) return false;
    if (!isTextList(row.iata) || !row.iata.length) return false;
    if (!isTextList(row.icao)) return false;
    if (row.dissolved != null && !isText(row.dissolved)) return false;
    if (row.countries != null && !Array.isArray(row.countries)) return false;
    airlineIds.add(row.id);
  }
  return true;
}

function indexRows() {
  aircraftById = new Map(library.aircraft.map(row => [row.id, row]));
  airlineById = new Map(library.airlines.map(row => [row.id, row]));
  aircraftByCode = new Map();
  airlineByCode = new Map();
  // Only a published designator addresses a type. The candidate list of an
  // ambiguous or unverified row is search material, never an address.
  for (const row of library.aircraft) {
    if (!row.designator) continue;
    const code = row.designator.toUpperCase();
    if (!aircraftByCode.has(code)) aircraftByCode.set(code, []);
    aircraftByCode.get(code).push(row);
  }
  for (const row of library.airlines) {
    for (const code of [...row.iata, ...row.icao]) {
      const key = code.toUpperCase();
      if (!airlineByCode.has(key)) airlineByCode.set(key, []);
      airlineByCode.get(key).push(row);
    }
  }
}

export async function loadLibrary(url = LIBRARY_URL, { force = false } = {}) {
  if (!force && (state === 'error' || state === 'missing') && Date.now() - lastAttempt < RETRY_AFTER_MS) {
    return { state, count: 0, failure };
  }
  lastAttempt = Date.now();
  try {
    const response = await fetch(url, { headers: { Accept: 'application/json' } });
    if (response.status === 404) {
      state = 'missing';
      failure = 'missing';
      library = null;
      aircraftById = new Map();
      airlineById = new Map();
      aircraftByCode = new Map();
      airlineByCode = new Map();
      return { state, count: 0, failure };
    }
    if (!response.ok) throw new Error('http ' + response.status);
    const parsed = await response.json();
    if (!validateLibrary(parsed)) throw new Error('format');
    library = parsed;
    indexRows();
    state = 'ready';
    failure = '';
    return { state, count: parsed.aircraft.length + parsed.airlines.length, failure };
  } catch (error) {
    state = 'error';
    failure = String(error && error.message || error).slice(0, 80);
    library = null;
    aircraftById = new Map();
    airlineById = new Map();
    aircraftByCode = new Map();
    airlineByCode = new Map();
    return { state, count: 0, failure };
  }
}

export function libraryState() {
  return {
    state,
    failure,
    version: library?.version || '',
    // The day the extract was retrieved. It is a date the pack states, never a
    // version label.
    retrievedAt: library?.retrievedAt || '',
    licence: library?.licence || '',
    sourceUrl: library?.sourceUrl || '',
    counts: library ? { ...library.counts } : null,
    rule: library?.rule?.version || '',
  };
}

/** Every listed type, in pack order. Empty until the library is loaded. */
export function libraryAircraft() {
  return library ? library.aircraft : [];
}

/** Every listed airline, in pack order. Empty until the library is loaded. */
export function libraryAirlines() {
  return library ? library.airlines : [];
}

/** One row by its Wikidata id. `kind` is `aircraft` or `airline`. */
export function libraryEntity(kind, id) {
  if (!KINDS.includes(kind) || !id || state !== 'ready') return null;
  return (kind === 'aircraft' ? aircraftById : airlineById).get(String(id)) || null;
}

/**
 * Every row a code may mean. An airline is found by IATA or ICAO code, a type
 * only by a published designator. More than one row is an honest answer: the
 * caller must not pick one.
 */
export function libraryByCode(kind, code) {
  if (!KINDS.includes(kind) || !code || state !== 'ready') return [];
  const key = String(code).toUpperCase();
  return (kind === 'aircraft' ? aircraftByCode : airlineByCode).get(key) || [];
}

/**
 * The codes that address this row and nothing else: a type by a designator the
 * product's own registry publishes, an airline by an IATA or ICAO code that no
 * other listed airline claims. Every other code is a reference — it can be
 * searched, but it never decides which row a code means, so a row without an
 * addressing code is never lit.
 */
export function libraryAddresses(kind, row) {
  if (!row || state !== 'ready') return [];
  if (kind === 'aircraft') return row.designator ? [row.designator] : [];
  return [...row.iata, ...row.icao].filter(code => airlineByCode.get(code.toUpperCase())?.length === 1);
}

/** The rows the rule left out, each with its kind, signal and reason. */
export function libraryExcluded(kind) {
  if (!KINDS.includes(kind) || state !== 'ready') return [];
  return kind === 'aircraft' ? library.excluded.aircraft : library.excluded.airlines;
}

/** Airlines that were never in scope, with the reason and nothing else. */
export function libraryOutOfScope() {
  return state === 'ready' ? library.outOfScope.airlines : [];
}

/** The name to show: the Chinese one when the pack carries it, else English. */
export function libraryLabel(row) {
  if (!row || !row.names) return '';
  return row.names.zh || row.names.en || '';
}

/** Test seam: forget the loaded library. */
export function resetLibrary() {
  library = null;
  state = 'idle';
  failure = '';
  lastAttempt = 0;
  aircraftById = new Map();
  airlineById = new Map();
  aircraftByCode = new Map();
  airlineByCode = new Map();
}

/** Ranked search over codes, names and aliases: exact code, prefix, name. */
export function searchLibrary(kind, query, limit = 20) {
  const needle = String(query || '').trim().toLowerCase();
  if (!KINDS.includes(kind) || !needle || state !== 'ready') return [];
  const rows = kind === 'aircraft' ? library.aircraft : library.airlines;
  const scored = [];
  for (const row of rows) {
    const codes = kind === 'aircraft'
      ? [...(row.designator ? [row.designator] : []), ...row.designators]
      : [...row.iata, ...row.icao];
    const names = [row.names.en, row.names.zh, ...(row.aliases?.en || []), ...(row.aliases?.zh || [])].filter(Boolean).map(name => name.toLowerCase());
    const lowered = codes.map(code => code.toLowerCase());
    if (!lowered.some(code => code.includes(needle)) && !names.some(name => name.includes(needle))) continue;
    const score = lowered.includes(needle) ? 0
      : lowered.some(code => code.startsWith(needle)) ? 1
      : names.some(name => name.startsWith(needle)) ? 2 : 3;
    scored.push({ row, score });
  }
  return scored
    .sort((a, b) => a.score - b.score || libraryLabel(a.row).localeCompare(libraryLabel(b.row)))
    .slice(0, limit)
    .map(hit => hit.row);
}
