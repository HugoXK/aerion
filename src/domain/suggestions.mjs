// Suggestion rows for the entity inputs: airports, airlines, aircraft and the
// wishlist. A form never materialises a catalogue as a native datalist: the
// inputs ask this module for bounded, ranked rows and the combobox renders at
// most a screenful at a time.
//
// The airport table is bundled and always answers (IATA code and English name).
// Chinese names, English search aliases and ICAO codes live in the lazily
// loaded CC0 search index; when it is unavailable the bundled table still works
// and nothing is hidden behind a failed request.
const SEARCH_INDEX_URL = 'data/search-index.json';
const RETRY_AFTER_MS = 30000;

let aliasState = 'idle'; // idle | ready | error
let aliases = new Map();
let lastAttempt = 0;
let pending = null;

function clean(value) {
  return String(value ?? '').trim();
}

function uniqueStrings(values) {
  const seen = new Set();
  const out = [];
  for (const value of values) {
    const text = clean(value);
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
  }
  return out;
}

/**
 * Build the IATA -> alias map from the search index. A repeated IATA code or a
 * row flagged as shared is omitted: an ambiguous code is not an alias for one
 * airport and the table's own row stays the only canonical answer.
 */
export function airportAliasMap(rows = []) {
  const grouped = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!Array.isArray(row) || typeof row[0] !== 'string' || !row[0]) continue;
    const code = row[0].trim().toUpperCase();
    if (!code) continue;
    const entry = grouped.get(code) || { count: 0, flagged: false, row: null };
    entry.count += 1;
    const [, icao, zh, en, flag] = row;
    if (flag) entry.flagged = true;
    if (!entry.row) entry.row = { icao: clean(icao), zh: clean(zh), en: clean(en) };
    grouped.set(code, entry);
  }
  const result = new Map();
  for (const [code, entry] of grouped) {
    if (entry.flagged || entry.count > 1 || !entry.row) continue;
    const alias = {};
    if (entry.row.icao) alias.icao = entry.row.icao;
    if (entry.row.zh) alias.zh = entry.row.zh;
    if (entry.row.en) alias.en = entry.row.en;
    if (Object.keys(alias).length) result.set(code, alias);
  }
  return result;
}

/** The aliases currently available (empty until the lazy index is loaded). */
export function airportAliases() {
  return aliases;
}

/** Test seam: forget the lazy alias index. */
export function resetAirportAliases() {
  aliasState = 'idle';
  aliases = new Map();
  lastAttempt = 0;
  pending = null;
}

/**
 * Load the airport alias index once per session. A failed read is remembered
 * for a while so focusing a field cannot turn into a request loop.
 */
export function ensureAirportAliases(url = SEARCH_INDEX_URL, { force = false } = {}) {
  if (aliasState === 'ready') return Promise.resolve({ state: 'ready', count: aliases.size });
  if (!force && aliasState === 'error' && Date.now() - lastAttempt < RETRY_AFTER_MS) {
    return Promise.resolve({ state: 'error', count: 0 });
  }
  if (pending) return pending;
  lastAttempt = Date.now();
  pending = (async () => {
    try {
      const response = await fetch(url, { headers: { Accept: 'application/json' } });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const data = await response.json();
      if (!data || !Array.isArray(data.airports)) throw new Error('format');
      aliases = airportAliasMap(data.airports);
      aliasState = 'ready';
      return { state: 'ready', count: aliases.size };
    } catch {
      aliases = new Map();
      aliasState = 'error';
      return { state: 'error', count: 0 };
    } finally {
      pending = null;
    }
  })();
  return pending;
}

function airportRank(type) {
  if (type === 'large_airport') return 0;
  if (type === 'medium_airport') return 1;
  if (type === 'small_airport') return 2;
  return 3;
}

/** Suggestion rows for every airport in the bundled table. */
export function airportSuggestionRows(airports, aliasMap = new Map()) {
  const rows = [];
  const values = airports instanceof Map
    ? airports.values()
    : (Array.isArray(airports) ? airports : (airports ? Object.values(airports) : []));
  for (const row of values) {
    if (!Array.isArray(row)) continue;
    const code = clean(row[0]).toUpperCase();
    const name = clean(row[1]);
    if (!code || !name) continue;
    const country = clean(row[4]);
    const type = clean(row[5]);
    const alias = aliasMap.get(code) || {};
    const aliases = uniqueStrings([alias.icao, alias.zh, alias.en])
      .filter(value => value.toLowerCase() !== name.toLowerCase() && value.toLowerCase() !== code.toLowerCase());
    const meta = uniqueStrings([alias.icao, alias.zh, country]).join(' · ');
    rows.push({
      kind: 'airport',
      code,
      name,
      meta,
      aliases,
      rank: airportRank(type),
    });
  }
  return rows;
}

/** Suggestion rows for airlines from the active registry or the catalogue. */
export function airlineSuggestionRows(entities = []) {
  const rows = [];
  for (const entity of Array.isArray(entities) ? entities : []) {
    if (!entity || entity.included === false) continue;
    const code = clean(entity.code || entity.iata).toUpperCase();
    if (!code) continue;
    const name = clean(entity.name);
    const aliases = uniqueStrings([
      entity.icao,
      entity.btsCode,
      ...(Array.isArray(entity.reportingCodes) ? entity.reportingCodes : []),
      ...(Array.isArray(entity.aliases) ? entity.aliases : []),
      entity.iata !== code ? entity.iata : '',
    ]).filter(value => value.toLowerCase() !== code.toLowerCase() && value.toLowerCase() !== name.toLowerCase());
    const meta = uniqueStrings([
      entity.icao && clean(entity.icao).toUpperCase() !== code ? entity.icao : '',
      entity.country,
      entity.alliance,
    ]).join(' · ');
    const rank = entity.tier === 'core' ? 0 : entity.mark === true ? 1 : 2;
    rows.push({ kind: 'airline', code, name, meta, aliases, rank });
  }
  return rows;
}

/** Suggestion rows for aircraft types and variants. */
export function aircraftSuggestionRows(entities = []) {
  const rows = [];
  for (const entity of Array.isArray(entities) ? entities : []) {
    if (!entity || entity.included === false) continue;
    const code = clean(entity.code).toUpperCase();
    if (!code) continue;
    const name = clean(entity.name);
    const manufacturer = clean(entity.manufacturer);
    const family = clean(entity.family);
    const aliases = uniqueStrings([
      entity.iata,
      ...(Array.isArray(entity.aliases) ? entity.aliases : []),
    ]).filter(value => value.toLowerCase() !== code.toLowerCase() && value.toLowerCase() !== name.toLowerCase());
    const meta = uniqueStrings([manufacturer, family]).join(' · ');
    const rank = entity.tier === 'core' ? 0 : 1;
    rows.push({ kind: 'aircraft', code, name, meta, aliases, rank });
  }
  return rows;
}
