// Pure entity-pack and equipment-crosswalk logic. No network, no hidden state.
// SPARQL bindings from data/entities/raw/*.json are the only input.
import { createHash } from 'node:crypto';

export const LANGUAGES = ['en', 'zh'];
export const AIRCRAFT_CLASSES = {
  Q15056995: 'model',
  Q15056993: 'family',
};
export const AIRCRAFT_MANUFACTURERS = {
  Q67: 'Airbus',
  Q66: 'Boeing',
  Q105557: 'Embraer',
  Q1212660: 'COMAC',
  Q201815: 'McDonnell Douglas',
  Q650639: 'Aérospatiale',
  Q655224: 'British Aircraft Corporation',
};

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function canonicalJson(value) {
  return JSON.stringify(value, null, 2) + '\n';
}

// Fetch metadata is the seam between the network and the build. Without it a
// later query edit would silently inherit the old cached rows, because the
// build would recompute the query hash from the edited file. Bind the two
// artefacts at fetch time and refuse to build when either side drifts.
export function provenanceErrors({ queryText, rawText, meta }) {
  if (!meta) return ['missing fetch metadata; run npm run entities:fetch'];
  const errors = [];
  if (meta.querySha256 !== sha256(queryText)) {
    errors.push('query text changed after the last fetch; run npm run entities:fetch');
  }
  if (meta.sha256 !== sha256(rawText)) {
    errors.push('cached result does not match the fetch metadata');
  }
  let rows = null;
  try {
    rows = JSON.parse(rawText).results.bindings.length;
  } catch {
    errors.push('cached result is not valid JSON');
  }
  if (rows !== null && rows !== meta.rows) {
    errors.push('cached result row count does not match the fetch metadata');
  }
  return errors;
}

export function bindingValue(binding, name) {
  if (!binding || !binding[name]) return null;
  const raw = binding[name].value;
  return raw === undefined || raw === null ? null : String(raw);
}

export function bindingLanguage(binding, name = 'lang') {
  return bindingValue(binding, name);
}

export function qid(uri) {
  if (!uri) return null;
  const text = String(uri);
  const tail = text.slice(text.lastIndexOf('/') + 1);
  return /^Q\d+$/.test(tail) ? tail : null;
}

// Stable matching key: case, width, accents, punctuation and repeated spaces
// are ignored. CJK characters are preserved.
export function normalizeKey(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\u3400-\u9fff]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

export function normalizeAliasText(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim();
}

function addToIndex(map, key, value) {
  if (!key) return;
  if (!map.has(key)) map.set(key, new Set());
  map.get(key).add(value);
}

const MANUFACTURER_PREFIXES = [
  'British Aircraft Corporation',
  'McDonnell Douglas',
  'Aérospatiale',
  'Bombardier',
  'Embraer',
  'Airbus',
  'Boeing',
  'COMAC',
  'Comac',
];

function inferManufacturer(label) {
  const key = normalizeKey(label);
  const match = MANUFACTURER_PREFIXES.find(name => key === normalizeKey(name) || key.startsWith(normalizeKey(name) + ' '));
  if (!match) return null;
  if (match === 'Comac') return 'COMAC';
  return match;
}

const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function sortedUnique(values, key = value => normalizeKey(value)) {
  const seen = new Map();
  for (const value of values) {
    const text = normalizeAliasText(value);
    if (!text) continue;
    const normalized = key(text);
    if (!seen.has(normalized)) seen.set(normalized, text);
  }
  return [...seen.values()].sort(compareText);
}

function groupBindings(bindings) {
  const groups = new Map();
  for (const binding of bindings) {
    const id = qid(bindingValue(binding, 'item'));
    if (!id) continue;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(binding);
  }
  return groups;
}

function namesFrom(rows) {
  const names = {};
  for (const language of LANGUAGES) {
    const values = rows.map(row => bindingValue(row, language)).filter(Boolean).sort(compareText);
    if (values.length) names[language] = values[0];
  }
  return names;
}

function aliasesFrom(aliasRows, names) {
  const aliases = {};
  for (const language of LANGUAGES) {
    const values = [];
    for (const row of aliasRows || []) {
      const tag = bindingLanguage(row) || '';
      if (language === 'zh' ? !tag.startsWith('zh') : tag !== language) continue;
      values.push(bindingValue(row, 'alias'));
    }
    // The canonical label leads; alternatives follow in stable order.
    const canonical = normalizeAliasText(names[language]);
    aliases[language] = sortedUnique(values).filter(value => normalizeKey(value) !== normalizeKey(canonical));
    if (canonical) aliases[language].unshift(canonical);
  }
  return aliases;
}

function countriesFrom(rows) {
  const countries = new Map();
  for (const row of rows) {
    const id = qid(bindingValue(row, 'country'));
    if (!id) continue;
    const label = bindingValue(row, 'countryLabel');
    if (!countries.has(id)) countries.set(id, label || id);
  }
  return [...countries.entries()]
    .map(([id, label]) => ({ id, label }))
    .sort((a, b) => compareText(a.id, b.id));
}

const VALID_IATA_AIRLINE = /^(?=.*[A-Z])[A-Z0-9]{2}$/;
const VALID_ICAO_AIRLINE = /^[A-Z0-9]{3}$/;
const VALID_IATA_AIRPORT = /^[A-Z]{3}$/;
const VALID_ICAO_AIRPORT = /^[A-Z0-9]{4}$/;

function uniqueCodes(rows, field, pattern) {
  return [...new Set(rows.map(row => bindingValue(row, field)).filter(value => value && pattern.test(value)))].sort();
}

export function buildAirlinePack(bindings, aliasBindings = []) {
  const aliases = groupBindings(aliasBindings);
  const entities = [];
  for (const [id, rows] of groupBindings(bindings)) {
    const names = namesFrom(rows);
    if (!names.en || !names.zh) continue;
    const iataCodes = uniqueCodes(rows, 'iata', VALID_IATA_AIRLINE);
    if (!iataCodes.length) continue;
    const icaoCodes = uniqueCodes(rows, 'icao', VALID_ICAO_AIRLINE);
    const entity = {
      id,
      kind: 'airline',
      iata: iataCodes[0],
      icao: icaoCodes[0] || null,
      names,
      aliases: aliasesFrom(aliases.get(id), names),
    };
    const countries = countriesFrom(rows);
    if (countries.length) entity.countries = countries;
    if (iataCodes.length > 1) entity.extraIata = iataCodes.slice(1);
    if (icaoCodes.length > 1) entity.extraIcao = icaoCodes.slice(1);
    entities.push(entity);
  }
  entities.sort((a, b) => compareText(a.id, b.id));
  return { kind: 'airline', count: entities.length, entities };
}

export function buildAirportPack(bindings, aliasBindings = []) {
  const aliases = groupBindings(aliasBindings);
  const entities = [];
  for (const [id, rows] of groupBindings(bindings)) {
    const names = namesFrom(rows);
    if (!names.en || !names.zh) continue;
    const iataCodes = uniqueCodes(rows, 'iata', VALID_IATA_AIRPORT);
    const icaoCodes = uniqueCodes(rows, 'icao', VALID_ICAO_AIRPORT);
    if (!iataCodes.length || !icaoCodes.length) continue;
    const entity = {
      id,
      kind: 'airport',
      iata: iataCodes[0],
      icao: icaoCodes[0],
      names,
      aliases: aliasesFrom(aliases.get(id), names),
    };
    const countries = countriesFrom(rows);
    if (countries.length) entity.countries = countries;
    if (iataCodes.length > 1) entity.extraIata = iataCodes.slice(1);
    if (icaoCodes.length > 1) entity.extraIcao = icaoCodes.slice(1);
    entities.push(entity);
  }
  entities.sort((a, b) => compareText(a.id, b.id));
  return { kind: 'airport', count: entities.length, entities };
}

// The taxonomy-specific query returns the English label plus the exact label
// or alias that matched. Fold those rows into the broad manufacturer result so
// specific models without a P176 claim are still visible to the crosswalk.
export function mergeAircraftVariants(bindings, variantBindings) {
  const rows = variantBindings.map(row => ({ ...row, en: row.label }));
  const aliases = variantBindings
    .filter(row => row.match && row.label && row.match.value !== row.label.value)
    .map(row => ({ item: row.item, alias: row.match, lang: { type: 'literal', value: 'en' } }));
  return { bindings: [...bindings, ...rows], aliases };
}

export function buildAircraftPack(bindings, aliasBindings = []) {
  const aliases = groupBindings(aliasBindings);
  const entities = [];
  for (const [id, rows] of groupBindings(bindings)) {
    const names = namesFrom(rows);
    if (!names.en || !names.zh) continue;
    const classes = [...new Set(rows.map(row => AIRCRAFT_CLASSES[qid(bindingValue(row, 'class'))]).filter(Boolean))].sort();
    if (!classes.length) classes.push('aircraft');
    const makers = rows
      .map(row => ({ id: qid(bindingValue(row, 'maker')), label: bindingValue(row, 'makerLabel') }))
      .filter(maker => maker.id || maker.label);
    const makerId = makers.find(maker => maker.id)?.id || null;
    const makerLabel = makers.find(maker => maker.label)?.label
      || AIRCRAFT_MANUFACTURERS[makerId]
      || inferManufacturer(names.en)
      || makerId
      || 'Unknown';
    const parents = [];
    for (const row of rows) {
      const parentId = qid(bindingValue(row, 'parent'));
      if (parentId && !parents.some(parent => parent.id === parentId)) parents.push({ id: parentId, label: bindingValue(row, 'parentLabel') || parentId });
    }
    parents.sort((a, b) => compareText(a.id, b.id));
    const shortNames = sortedUnique(rows.map(row => bindingValue(row, 'short')).filter(Boolean), value => value.toUpperCase());
    const entity = {
      id,
      kind: 'aircraft',
      classes,
      manufacturer: { id: makerId, label: makerLabel },
      names,
      aliases: aliasesFrom(aliases.get(id), names),
    };
    if (parents.length) entity.family = parents[0];
    if (shortNames.length) entity.shortNames = shortNames;
    entities.push(entity);
  }
  entities.sort((a, b) => compareText(a.id, b.id));
  return { kind: 'aircraft', count: entities.length, entities };
}

function variantKeys(variant) {
  const keys = [variant.code, variant.iata, variant.name];
  if (variant.manufacturer && variant.name) keys.push(`${variant.manufacturer} ${variant.name}`);
  if (variant.family && variant.name) keys.push(`${variant.family} ${variant.name}`);
  return [...new Set(keys.map(normalizeKey).filter(Boolean))];
}

// Family lookup keys are deliberately separate from identity keys. "Airbus
// A330" may justify `reason=family_only` for an A330-200, but it must never
// compete with the exact "Airbus A330-200" identity.
function variantFamilyKeys(variant) {
  const keys = [variant.family];
  if (variant.manufacturer && variant.family) keys.push(`${variant.manufacturer} ${variant.family}`);
  return [...new Set(keys.map(normalizeKey).filter(Boolean))];
}

// Wikidata often files a whole family under one item whose label ends in
// "family" (for example "Airbus A320 family"). Such an item can legitimately
// answer "which family is this?", but it must never be published as the unique
// identity of a specific variant. Aggregate items are therefore kept out of the
// identity index and only ever produce `reason=family_only`.
const AGGREGATE_WORDS = /\b(family|series|group)\b/gi;
function isAggregateEntity(entity) {
  return /\b(family|series|group)\b/i.test(entity.names?.en || '');
}

// Evidence tiers, strongest first. A canonical title or the manufacturer-prefixed
// marketed name outranks an alias, and an alias outranks a Wikidata short name
// (P1813 is not guaranteed to be an ICAO 8643 designator). Matching stops at
// the strongest tier that has any hit, so an alias shared by a family cannot
// drag a specific model into ambiguity when its exact name already matched.
const IDENTITY_TIERS = ['name', 'alias', 'designator'];

// Identity keys are the names that can legitimately stand for a specific
// aircraft type: Wikidata labels, aliases and ICAO/IATA short designators. A
// parent family label is deliberately kept out of this index: "Boeing 737"
// must never answer a question about "737-800".
function identityEntries(entity) {
  const entries = [];
  const push = (value, kind) => {
    const key = normalizeKey(value);
    if (key) entries.push({ key, kind, value: normalizeAliasText(value) });
  };
  for (const language of LANGUAGES) {
    if (entity.names?.[language]) push(entity.names[language], 'name');
    for (const alias of entity.aliases?.[language] || []) push(alias, 'alias');
  }
  for (const short of entity.shortNames || []) push(short, 'designator');
  return entries;
}

function parentFamilyKey(entity) {
  const key = normalizeKey(entity.family?.label);
  return key ? [key] : [];
}

function aggregateFamilyKeys(entity) {
  const keys = identityEntries(entity).map(entry => entry.key);
  // "Airbus A320 family" should answer an "Airbus A320" family lookup even
  // when Wikidata does not publish that exact alias.
  const stripped = normalizeKey(String(entity.names?.en || '').replace(AGGREGATE_WORDS, ' '));
  if (stripped) keys.push(stripped);
  return [...new Set(keys)];
}

function addIdentity(index, key, id, entry) {
  if (!index.has(key)) index.set(key, new Map());
  const byId = index.get(key);
  // One entity can expose the same key as both a name and an alias; keep the
  // stronger tier for that key.
  const current = byId.get(id);
  if (!current || IDENTITY_TIERS.indexOf(entry.kind) < IDENTITY_TIERS.indexOf(current.kind)) {
    byId.set(id, entry);
  }
}

export function buildEquipmentCrosswalk(taxonomy, aircraftPack) {
  const identityIndex = new Map();
  const familyIndex = new Map();
  for (const entity of aircraftPack.entities) {
    if (isAggregateEntity(entity)) {
      for (const key of aggregateFamilyKeys(entity)) addToIndex(familyIndex, key, entity.id);
      continue;
    }
    for (const entry of identityEntries(entity)) addIdentity(identityIndex, entry.key, entity.id, entry);
    // The same labels also form a family lookup. Identity matching always wins,
    // so this only supplies `reason=family_only` when no exact variant exists.
    for (const entry of identityEntries(entity)) addToIndex(familyIndex, entry.key, entity.id);
    // A non-aggregate model can still tell us which family a variant belongs
    // to. Report the family QID itself, never the sibling model that named it.
    if (entity.family?.id) {
      for (const key of parentFamilyKey(entity)) addToIndex(familyIndex, key, entity.family.id);
    }
  }
  const byId = new Map(aircraftPack.entities.map(entity => [entity.id, entity]));
  const rows = [];
  for (const variant of taxonomy.variants || []) {
    // Bucket every match by evidence tier, then keep only the strongest tier
    // that has a hit.
    const tiers = { name: new Map(), alias: new Map(), designator: new Map() };
    for (const key of variantKeys(variant)) {
      const hits = identityIndex.get(key);
      if (!hits) continue;
      for (const [id, entry] of hits) {
        if (!tiers[entry.kind].has(id)) tiers[entry.kind].set(id, { ...entry, key });
      }
    }
    const tier = IDENTITY_TIERS.find(kind => tiers[kind].size) || null;
    const candidates = tier ? [...tiers[tier].keys()].sort() : [];
    const familyCandidates = new Set();
    if (!candidates.length) {
      for (const key of new Set([...variantKeys(variant), ...variantFamilyKeys(variant)])) {
        for (const id of familyIndex.get(key) || []) familyCandidates.add(id);
      }
    }
    let status = 'unmapped';
    let reason = 'no_match';
    let wikidata = null;
    let matchedOn = null;
    if (candidates.length === 1) {
      status = 'mapped';
      reason = null;
      wikidata = candidates[0];
      matchedOn = { ...tiers[tier].get(candidates[0]) };
    } else if (candidates.length > 1) {
      status = 'ambiguous';
      reason = `multiple_${tier}_matches`;
    } else if (familyCandidates.size) {
      reason = 'family_only';
    }
    const entities = candidates.map(id => byId.get(id)).filter(Boolean);
    const display = [variant.name, variant.code, variant.iata,
      ...entities.flatMap(entity => [
        entity.names.en,
        entity.names.zh,
        ...(entity.shortNames || []),
        ...(entity.aliases.en || []),
        ...(entity.aliases.zh || []),
        entity.manufacturer?.label ? `${entity.manufacturer.label} ${entity.names.en}` : null,
      ])];
    const row = {
      aerionVariantId: variant.id,
      icao8643: variant.code,
      iataType: variant.iata || null,
      name: variant.name,
      manufacturer: variant.manufacturer,
      family: variant.family,
      status,
      wikidata,
      matchedOn,
      candidates,
      familyCandidates: [...familyCandidates].sort(),
      reason,
      aliases: sortedUnique(display),
    };
    rows.push(row);
  }
  rows.sort((a, b) => compareText(a.icao8643, b.icao8643));
  const summary = {
    variants: rows.length,
    mapped: rows.filter(row => row.status === 'mapped').length,
    ambiguous: rows.filter(row => row.status === 'ambiguous').length,
    unmapped: rows.filter(row => row.status === 'unmapped').length,
    familyOnly: rows.filter(row => row.reason === 'family_only').length,
    noMatch: rows.filter(row => row.reason === 'no_match').length,
  };
  summary.coverage = summary.variants ? Math.round((summary.mapped / summary.variants) * 1000) / 10 : 0;
  return {
    version: null,
    taxonomyVersion: taxonomy.version,
    source: 'wikidata-entities',
    rows,
    summary,
  };
}

export function buildEquipmentIndex(crosswalk) {
  const codeIndex = new Map();
  const textIndex = new Map();
  const byVariant = new Map();
  for (const row of crosswalk.rows) {
    byVariant.set(row.aerionVariantId, row);
    for (const code of [row.icao8643, row.iataType]) {
      if (code) addToIndex(codeIndex, normalizeKey(code), row.aerionVariantId);
    }
    for (const alias of row.aliases) addToIndex(textIndex, normalizeKey(alias), row.aerionVariantId);
  }
  return { crosswalk, codeIndex, textIndex, byVariant };
}

function candidateKeys(raw) {
  const keys = [raw];
  const withoutParentheses = String(raw).replace(/\([^)]*\)/g, ' ');
  keys.push(withoutParentheses);
  for (const manufacturer of Object.values(AIRCRAFT_MANUFACTURERS)) {
    const prefix = new RegExp(`^\\s*${manufacturer.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+`, 'i');
    if (prefix.test(withoutParentheses)) keys.push(withoutParentheses.replace(prefix, ''));
  }
  return [...new Set(keys.map(normalizeKey).filter(Boolean))];
}

// Exact ICAO/IATA designators win; otherwise a normalized alias must identify
// exactly one variant. Ambiguity is returned, never guessed.
export function resolveEquipment(raw, index) {
  const text = String(raw ?? '').trim();
  if (!text) return { status: 'unknown_equipment', raw: text, variantId: null, candidates: [] };
  const codeKey = normalizeKey(text).replace(/\s+/g, '');
  const direct = index.codeIndex.get(codeKey);
  if (direct && direct.size === 1) {
    return { status: 'mapped', raw: text, variantId: [...direct][0], candidates: [...direct] };
  }
  if (direct && direct.size > 1) {
    return { status: 'ambiguous', raw: text, variantId: null, candidates: [...direct].sort() };
  }
  const candidates = new Set();
  for (const key of candidateKeys(text)) {
    for (const id of index.textIndex.get(key) || []) candidates.add(id);
  }
  if (candidates.size === 1) {
    return { status: 'mapped', raw: text, variantId: [...candidates][0], candidates: [...candidates] };
  }
  if (candidates.size > 1) {
    return { status: 'ambiguous', raw: text, variantId: null, candidates: [...candidates].sort() };
  }
  return { status: 'unknown_equipment', raw: text, variantId: null, candidates: [] };
}

function recordEquipmentText(record) {
  if (record.aircraftTypeRaw && record.aircraftConfigRaw) return `${record.aircraftTypeRaw} ${record.aircraftConfigRaw}`;
  return record.aircraftTypeRaw || record.aircraftConfigRaw || record.aircraftActual || record.raw || '';
}

export function equipmentReport(records, index) {
  const counts = new Map();
  let blank = 0;
  for (const record of records) {
    const raw = normalizeAliasText(recordEquipmentText(record));
    if (!raw) {
      blank++;
      continue;
    }
    counts.set(raw, (counts.get(raw) || 0) + 1);
  }
  const rows = [...counts.entries()].map(([raw, count]) => ({ raw, count, ...resolveEquipment(raw, index) }));
  rows.sort((a, b) => b.count - a.count || compareText(a.raw, b.raw));
  const tally = { mapped: 0, ambiguous: 0, unknown_equipment: 0 };
  for (const row of rows) tally[row.status] = (tally[row.status] || 0) + row.count;
  const total = rows.reduce((sum, row) => sum + row.count, 0);
  return {
    records: records.length,
    total,
    blank,
    mapped: tally.mapped,
    ambiguous: tally.ambiguous,
    unknown: tally.unknown_equipment,
    coverage: total ? Math.round((tally.mapped / total) * 1000) / 10 : 0,
    distinctCodes: rows.length,
    rows,
    topUnmapped: rows.filter(row => row.status !== 'mapped').slice(0, 20).map(({ raw, count, status }) => ({ raw, count, status })),
  };
}

export function entityResolutionReport(flights, { airlines, airports, equipment }) {
  const normalizeCode = value => String(value ?? '').trim().toUpperCase();
  const airlineCounts = new Map();
  const airportCounts = new Map();
  const aircraftCounts = new Map();
  for (const flight of flights || []) {
    const carrier = normalizeCode(flight.marketingCarrier);
    if (carrier) airlineCounts.set(carrier, (airlineCounts.get(carrier) || 0) + 1);
    for (const value of [flight.from, flight.to]) {
      const code = normalizeCode(value);
      if (code) airportCounts.set(code, (airportCounts.get(code) || 0) + 1);
    }
    if (flight.aircraftActual) aircraftCounts.set(flight.aircraftActual, (aircraftCounts.get(flight.aircraftActual) || 0) + 1);
  }
  const codeIndex = pack => {
    const map = new Map();
    for (const entity of pack.entities) {
      const codes = [entity.iata, entity.icao, ...(entity.extraIata || []), ...(entity.extraIcao || [])];
      for (const code of codes) if (code && !map.has(code)) map.set(code, entity);
    }
    return map;
  };
  const airlineById = codeIndex(airlines);
  const airportById = codeIndex(airports);
  const resolveCounts = (counts, lookup) => {
    const resolved = [];
    const unresolved = [];
    for (const [code, count] of [...counts.entries()].sort((a, b) => compareText(a[0], b[0]))) {
      const entity = lookup.get(code);
      if (entity) resolved.push({ code, count, id: entity.id, name: entity.names.en });
      else unresolved.push({ code, count });
    }
    return { total: [...counts.values()].reduce((sum, value) => sum + value, 0), resolved, unresolved };
  };
  const aircraftRows = [...aircraftCounts.entries()].map(([raw, count]) => ({ raw, count, ...resolveEquipment(raw, equipment) }));
  const aircraftResolved = aircraftRows.filter(row => row.status === 'mapped');
  const aircraftAmbiguous = aircraftRows.filter(row => row.status === 'ambiguous');
  const aircraftUnresolved = aircraftRows.filter(row => row.status === 'unknown_equipment');
  return {
    airlines: resolveCounts(airlineCounts, airlineById),
    airports: resolveCounts(airportCounts, airportById),
    aircraft: {
      total: aircraftRows.reduce((sum, row) => sum + row.count, 0),
      resolved: aircraftResolved,
      ambiguous: aircraftAmbiguous,
      unresolved: aircraftUnresolved,
    },
  };
}

export function buildEntityIndex({ version, retrievedAt, source = 'wikidata-entities', sourceUrl, licence, licenceUrl, attribution, packs, queries, results, crosswalk }) {
  const all = [packs.airlines, packs.aircraft, packs.airports].flatMap(pack => pack.entities);
  const count = all.length;
  const labelCoverage = Object.fromEntries(
    LANGUAGES.map(language => [language, all.filter(entity => Boolean(entity.names?.[language])).length]),
  );
  const aliasCoverage = Object.fromEntries(
    LANGUAGES.map(language => [
      language,
      all.filter(entity => (entity.aliases?.[language] || []).some(alias => alias !== entity.names?.[language])).length,
    ]),
  );
  return {
    version,
    source,
    sourceUrl: sourceUrl || 'https://qlever.dev/api/wikidata',
    licence: licence || 'CC0-1.0',
    licenceUrl: licenceUrl || 'https://creativecommons.org/publicdomain/zero/1.0/',
    attribution: attribution || 'Wikidata, CC0-1.0, via the QLever Wikidata index',
    retrievedAt,
    counts: {
      airlines: packs.airlines.count,
      aircraft: packs.aircraft.count,
      airports: packs.airports.count,
      total: count,
    },
    // Labels are mandatory. Extra aliases are best-effort: Wikidata simply does
    // not have a second Chinese name for every airport, so reporting them as a
    // percentage is honest while claiming 100% would not be.
    labelCoverage,
    aliasCoverage,
    packs: {
      airlines: { path: 'data/entities/airlines.json', count: packs.airlines.count, sha256: sha256(canonicalJson(packs.airlines)) },
      aircraft: { path: 'data/entities/aircraft.json', count: packs.aircraft.count, sha256: sha256(canonicalJson(packs.aircraft)) },
      airports: { path: 'data/entities/airports.json', count: packs.airports.count, sha256: sha256(canonicalJson(packs.airports)) },
    },
    queries,
    results,
    crosswalk: {
      path: 'data/crosswalk/equipment.json',
      rows: crosswalk.rows.length,
      ...crosswalk.summary,
      sha256: sha256(canonicalJson(crosswalk)),
    },
  };
}
