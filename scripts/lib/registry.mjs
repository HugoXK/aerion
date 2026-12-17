// Evidence-bounded entity registry packs.
//
// The curated core (data/taxonomy.json) is bundled with the app. These packs
// extend it with what the pinned BTS T-100 pack proves was operating scheduled
// passenger service inside a fixed window, and nothing else:
//
//   * a designator or carrier enters the denominator only when the source
//     resolves it unambiguously and the observation passes the seat rules;
//   * an ambiguous bundle, a generic label, a small aircraft or an observation
//     that contradicts the type's certified capacity stays out and is published
//     as a named reference entry with the reason;
//   * a designator that passes the rules but has no curated facts entry fails
//     the build. Metadata is never guessed.
//
// Everything here is pure: the CLI in scripts/build-registry.mjs reads and
// writes files, this module only transforms values.
import { createHash } from 'node:crypto';

export const REGISTRY_FORMAT = 'aerion-registry-v1';
export const INDEX_FORMAT = 'aerion-registry-index-v1';
export const AIRCRAFT_FACTS_FORMAT = 'aerion-aircraft-facts-v1';
export const AIRLINE_CURATION_FORMAT = 'aerion-airline-curation-v1';

// BTS service class F is "Scheduled Passenger/Cargo Service": the only
// scheduled passenger class present in the pinned international pack.
export const SERVICE_CLASS = 'F';
export const MIN_AVERAGE_SEATS = 30;

const LEGAL = new Set([
  'ltd', 'limited', 'inc', 'incorporated', 'corp', 'corporation', 'co', 'company', 'llc', 'llp', 'plc', 'gmbh', 'ag',
  'sa', 'sas', 'srl', 'spa', 'bv', 'nv', 'oy', 'oyj', 'ab', 'asa', 'aps', 'kft', 'zrt', 'doo', 'dba', 'sarl', 'pte',
  'pty', 'pcl', 'kg', 'ug', 'hf', 'ehf', 'grupo', 'gruppo', 'holding', 'holdings',
]);
const CONNECTORS = new Set([
  'the', 'and', 'of', 'de', 'del', 'la', 'el', 'los', 'las', 'y', 'e', 'da', 'do', 'dos', 'das', 'der', 'den', 'van',
  'von', 'for', 'in', 'at', 'on', 'et', 'und', 'aka', 'fka',
]);
// Words that say nothing about which airline this is. They still count when a
// name has to match exactly; they never make two different names compatible.
const GENERIC = new Set([
  'air', 'airline', 'airlines', 'airways', 'airway', 'aviation', 'international', 'intl', 'national', 'global',
  'express', 'cargo', 'group', 'services', 'service', 'transport', 'system', 'systems', 'sys', 'operations',
]);

export const sha256 = value => createHash('sha256').update(value).digest('hex');
export const canonicalJson = value => JSON.stringify(value, null, 2) + '\n';

const normalise = text => String(text ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
export const digitRuns = text => normalise(text).match(/\d+/g) || [];
export function nameTokens(text) {
  return normalise(text).split(/[^a-z0-9]+/).filter(token => token.length >= 3 && !LEGAL.has(token) && !CONNECTORS.has(token));
}
export const significantTokens = text => nameTokens(text).filter(token => !GENERIC.has(token));
const sameSet = (a, b) => new Set(a).size === new Set(b).size && a.every(token => b.includes(token));
const sameText = (a, b) => normalise(a).trim() === normalise(b).trim();
const oneDecimal = value => Math.round(value * 10) / 10;

/** Do two names share a word that means something, or a number? */
export function sharesName(a, b) {
  const left = significantTokens(a), right = significantTokens(b), digits = digitRuns(a);
  return right.some(token => left.includes(token)) || digitRuns(b).some(digit => digits.includes(digit));
}

/** Row layout of an observation part: see scripts/lib/observations.mjs COLUMNS. */
const COLUMN = { carrier: 0, typeCode: 5, serviceClass: 7, departures: 9, seats: 10 };

/** Scheduled-passenger totals per BTS type code and per BTS carrier code. */
export function aggregate(parts) {
  const types = new Map(), carriers = new Map(), months = [];
  for (const part of parts) {
    months.push(part.month);
    for (const row of part.rows) {
      if (row[COLUMN.serviceClass] !== SERVICE_CLASS) continue;
      const departures = Number(row[COLUMN.departures]), seats = Number(row[COLUMN.seats]);
      if (!(departures > 0)) continue;
      const type = types.get(row[COLUMN.typeCode]) || { departures: 0, seats: 0, months: new Set() };
      type.departures += departures;
      type.seats += seats;
      type.months.add(part.month);
      types.set(row[COLUMN.typeCode], type);
      const code = row[COLUMN.carrier];
      const name = part.carriers?.[code] ?? '';
      const carrier = carriers.get(code) || { departures: 0, seats: 0, months: new Set(), name };
      if (carrier.name && name && carrier.name !== name) {
        throw new Error(`registry: BTS carrier ${code} is reported as "${carrier.name}" and "${name}" in the pinned window; resolve it before building`);
      }
      carrier.name = carrier.name || name;
      carrier.departures += departures;
      carrier.seats += seats;
      carrier.months.add(part.month);
      carriers.set(code, carrier);
    }
  }
  return { months: [...new Set(months)].sort(), types, carriers };
}

function windowOf(months) {
  return { firstMonth: months[0], lastMonth: months.at(-1), months: months.length };
}

function evidence(datasetId, datasetVersion, entry) {
  const months = [...entry.months].sort();
  return {
    datasetId,
    datasetVersion,
    serviceClass: SERVICE_CLASS,
    departures: entry.departures,
    seats: entry.seats,
    averageSeats: oneDecimal(entry.seats / entry.departures),
    months: months.length,
    firstMonth: months[0],
    lastMonth: months.at(-1),
  };
}

function assertFormat(value, format, label) {
  if (!value || value.format !== format) throw new Error(`registry: ${label} must declare format ${format}`);
}

function validFact(code, fact) {
  const errors = [];
  if (!fact || typeof fact !== 'object') return [`${code}: facts entry must be an object`];
  for (const field of ['manufacturer', 'family', 'name']) {
    if (typeof fact[field] !== 'string' || !fact[field].trim()) errors.push(`${code}: ${field} is required`);
  }
  if (!Number.isInteger(fact.engines) || fact.engines < 1 || fact.engines > 8) errors.push(`${code}: engines must be an integer between 1 and 8`);
  if (typeof fact.widebody !== 'boolean') errors.push(`${code}: widebody must be true or false`);
  if (!Number.isInteger(fact.maxSeats) || fact.maxSeats < 1) errors.push(`${code}: maxSeats must be a positive integer`);
  if (typeof fact.maxSeatsSource !== 'string' || !fact.maxSeatsSource.trim()) errors.push(`${code}: maxSeatsSource is required`);
  if (fact.iata !== undefined && !/^[A-Z0-9]{2,4}$/.test(fact.iata)) errors.push(`${code}: iata must be 2 to 4 upper-case characters`);
  if (fact.aliases !== undefined && (!Array.isArray(fact.aliases) || !fact.aliases.length || fact.aliases.some(alias => typeof alias !== 'string' || !alias.trim()))) {
    errors.push(`${code}: aliases must be a non-empty array of names`);
  }
  if (fact.note !== undefined && (typeof fact.note !== 'string' || !fact.note.trim())) errors.push(`${code}: note must be text`);
  return errors;
}

/**
 * Every other code a ledger row may use for an entity. The runtime index and
 * the build's collision check both need the same list.
 */
export function alternativeCodes(entity, kind) {
  if (kind === 'aircraft') {
    return [...new Set([entity.iata, ...(entity.aliases || []).map(alias => String(alias).toUpperCase())].filter(Boolean))];
  }
  return [...new Set([entity.icao, entity.btsCode, ...(entity.reportingCodes || [])].filter(Boolean))];
}

/** No alternative code may point at a different entity. */
function assertNoAliasCollisions(list, kind) {
  const label = kind === 'aircraft' ? 'aircraft type' : 'airline';
  const codes = new Set(list.map(entity => entity.code));
  const owners = new Map();
  for (const entity of list) {
    for (const alias of alternativeCodes(entity, kind)) {
      if (codes.has(alias) && alias !== entity.code) {
        throw new Error(`registry: ${label} ${entity.code} can also be addressed as ${alias}, which is the code of another ${label}`);
      }
      const owner = owners.get(alias);
      if (owner && owner !== entity.code) {
        throw new Error(`registry: ${label} ${entity.code} and ${owner} can both be addressed as ${alias}`);
      }
      owners.set(alias, entity.code);
    }
  }
}

/**
 * Aircraft pack: curated core ∪ designators the window proves were operating.
 * Throws when the evidence needs a fact nobody curated.
 */
export function buildAircraftPack({ core, crosswalk, parts, facts, datasetId, datasetVersion }) {
  assertFormat(facts, AIRCRAFT_FACTS_FORMAT, 'data/curation/aircraft-facts.json');
  if (!core?.version || !Array.isArray(core.variants)) throw new Error('registry: the curated core is missing or malformed');
  if (!Array.isArray(crosswalk?.rows)) throw new Error('registry: the BTS aircraft crosswalk is missing or malformed');
  const { types: byBts, months } = aggregate(parts);
  const crosswalkByCode = new Map(crosswalk.rows.map(row => [row.code, row]));
  const coreByCode = new Map(core.variants.map(variant => [variant.code, variant]));

  const groups = new Map();
  for (const [btsCode, totals] of byBts) {
    const row = crosswalkByCode.get(btsCode);
    if (!row) throw new Error(`registry: BTS type ${btsCode} has no crosswalk row; an undecided observed code is never guessed`);
    const key = row.status === 'mapped' ? row.icao8643 : row.status === 'ambiguous' ? row.candidates.slice().sort().join('/') : `bts:${btsCode}`;
    const group = groups.get(key) || { key, status: row.status, candidates: row.candidates || [], btsCodes: [], descriptions: [], notes: [], departures: 0, seats: 0, months: new Set() };
    group.btsCodes.push(btsCode);
    group.descriptions.push(row.description);
    if (row.note) group.notes.push(row.note);
    group.departures += totals.departures;
    group.seats += totals.seats;
    for (const month of totals.months) group.months.add(month);
    groups.set(key, group);
  }

  const types = core.variants.map(variant => ({ ...variant, tier: 'core' }));
  const reference = [], decisions = [], usedFacts = new Set();
  const window = windowOf(months);
  const ordered = [...groups.values()].sort((a, b) => a.key.localeCompare(b.key));
  const admitted = new Set(core.variants.map(variant => variant.code));

  const decideMapped = group => {
    const averageSeats = oneDecimal(group.seats / group.departures);
    const btsCodes = group.btsCodes.slice().sort();
    const code = group.key;
    if (coreByCode.has(code)) {
      decisions.push({ code, decision: 'core', departures: group.departures, averageSeats });
      return;
    }
    const fact = facts.designators?.[code];
    if (averageSeats < MIN_AVERAGE_SEATS) {
      reference.push({
        code,
        name: group.descriptions[0],
        reason: `固定窗口内观测到 ${group.departures} 班、平均每班 ${averageSeats} 座，低于 ${MIN_AVERAGE_SEATS} 座的客运分母门槛，未计入分母`,
        btsCodes,
      });
      decisions.push({ code, decision: 'below-seat-threshold', departures: group.departures, averageSeats });
      return;
    }
    if (!fact) {
      throw new Error(`registry: ${code} is observed with ${group.departures} departures and ${averageSeats} seats per departure but has no curated facts entry; add it to data/curation/aircraft-facts.json`);
    }
    const errors = validFact(code, fact);
    if (!errors.length) {
      const digits = digitRuns(fact.name);
      if (!group.descriptions.some(description => digits.every(digit => digitRuns(description).includes(digit)))) {
        errors.push(`${code}: the model digits in "${fact.name}" do not occur in the BTS description "${group.descriptions.join(' / ')}"`);
      }
    }
    if (errors.length) throw new Error(`registry: curated facts are invalid — ${errors.join('; ')}`);
    usedFacts.add(code);
    if (averageSeats > fact.maxSeats) {
      reference.push({
        code,
        name: fact.name,
        reason: `固定窗口内观测平均每班 ${averageSeats} 座，超过该型号标准出口布置下的最大取证座位数 ${fact.maxSeats}，无法据此确认该型号在窗口内运营，未计入分母`,
        btsCodes,
        ...(fact.note ? { note: fact.note } : {}),
      });
      decisions.push({ code, decision: 'implausible-seats', departures: group.departures, averageSeats, maxSeats: fact.maxSeats });
      return;
    }
    admitted.add(code);
    types.push({
      id: `aircraft:${code}`,
      code,
      ...(fact.iata ? { iata: fact.iata } : {}),
      ...(fact.aliases ? { aliases: fact.aliases } : {}),
      manufacturer: fact.manufacturer,
      family: fact.family,
      name: fact.name,
      engines: fact.engines,
      widebody: fact.widebody,
      maxSeats: fact.maxSeats,
      maxSeatsSource: fact.maxSeatsSource,
      ...(fact.note ? { note: fact.note } : {}),
      ...(group.notes.length ? { notes: [...new Set(group.notes)] } : {}),
      inService: true,
      included: true,
      tier: 'observed',
      evidence: evidence(datasetId, datasetVersion, group),
    });
    decisions.push({ code, decision: 'observed', departures: group.departures, averageSeats });
  };

  // Mapped designators first: a candidate of an ambiguous bundle that a mapped
  // code already admits must never be published as "not counted".
  for (const group of ordered.filter(group => group.status === 'mapped')) decideMapped(group);
  for (const group of ordered.filter(group => group.status !== 'mapped')) {
    const averageSeats = oneDecimal(group.seats / group.departures);
    const btsCodes = group.btsCodes.slice().sort();
    if (group.status === 'ambiguous') {
      const counted = group.candidates.filter(candidate => admitted.has(candidate));
      const uncounted = group.candidates.filter(candidate => !admitted.has(candidate));
      const bundle = `BTS 以合并代码 ${btsCodes.join('、')} 报告「${group.descriptions[0]}」，无法区分 ${group.candidates.join(' / ')}，该合并代码的观测不计入分母`;
      for (const candidate of uncounted) {
        reference.push({ code: candidate, name: group.descriptions[0], reason: `${bundle}；${candidate} 未计入分母`, btsCodes, candidates: group.candidates.slice() });
      }
      if (!uncounted.length) {
        reference.push({
          code: group.key,
          name: group.descriptions[0],
          reason: `${bundle}；${group.candidates.join(' 与 ')} 均已由各自代码单独报告并计入分母`,
          btsCodes,
          candidates: group.candidates.slice(),
        });
      }
      decisions.push({ code: group.key, decision: 'ambiguous-bundle', departures: group.departures, averageSeats, candidates: group.candidates, counted });
      continue;
    }
    reference.push({
      code: btsCodes[0],
      name: group.descriptions[0],
      reason: `BTS 通用机型标签「${group.descriptions[0]}」，无法对应到具体型号，未计入分母`,
      btsCodes,
    });
    decisions.push({ code: `bts:${btsCodes[0]}`, decision: 'unclassified', departures: group.departures, averageSeats });
  }

  const orphans = Object.keys(facts.designators || {}).filter(code => !usedFacts.has(code));
  if (orphans.length) {
    throw new Error(`registry: curated facts exist for designators the evidence does not admit: ${orphans.join(', ')}`);
  }
  assertNoAliasCollisions(types, 'aircraft');

  const version = `${core.version}+${datasetId}.${datasetVersion}`;
  const pack = {
    format: REGISTRY_FORMAT,
    kind: 'aircraft',
    version,
    scope: `Aerion 精选核心，合并固定窗口 ${window.firstMonth} 至 ${window.lastMonth} 内 BTS T-100 国际航段（至少一端在美国）定期客运中观测到的机型；观测机型须平均每班不少于 ${MIN_AVERAGE_SEATS} 座，且不超过该型号标准出口布置下的最大取证座位数`,
    exclusions: [
      ...(core.exclusions || []),
      'BTS 合并报告的机型无法区分到单一型号，不计入分母，仅作为参考条目',
      `平均每班不足 ${MIN_AVERAGE_SEATS} 座的观测机型不计入分母`,
      '观测平均座位数超过型号最大取证座位数的记录无法确认该型号在窗口内运营，不计入分母',
    ],
    sources: [
      { id: 'aerion-taxonomy', version: core.version, role: 'curated core' },
      { id: datasetId, version: datasetVersion, role: 'observed window' },
      { id: 'aerion-registry', version: facts.version, role: 'curated facts for observed designators' },
    ],
    window: { datasetId, datasetVersion, ...window, serviceClass: SERVICE_CLASS, minAverageSeats: MIN_AVERAGE_SEATS },
    types,
    reference: reference.sort((a, b) => a.code.localeCompare(b.code)),
  };
  return { pack, decisions: decisions.sort((a, b) => a.code.localeCompare(b.code)), window };
}

const namesOf = entity => [entity.names?.en, ...(entity.aliases?.en || [])].filter(Boolean);
const countryLabels = entity => (entity.countries || []).map(country => country.label).filter(Boolean);

/**
 * Match a BTS-reported carrier name against the pinned Wikidata entities that
 * share its code. An exact name match wins; otherwise exactly one entity whose
 * name or alias shares a significant word (or number) with the reported name.
 * Two items that merely share a name are never collapsed into one, and
 * anything unresolved stays unresolved rather than being attributed to a
 * guess.
 */
export function resolveEntity(reportedName, candidates) {
  const target = nameTokens(reportedName);
  const exact = [], compatible = [];
  for (const entity of candidates) {
    const names = namesOf(entity);
    if (names.some(name => sameSet(nameTokens(name), target))) {
      exact.push(entity);
      continue;
    }
    if (names.some(name => sharesName(reportedName, name))) compatible.push(entity);
  }
  if (exact.length === 1) return { entity: exact[0], how: 'exact' };
  if (compatible.length === 1) return { entity: compatible[0], how: 'compatible' };
  return null;
}

const CURATED_KEYS = new Set(['name', 'iata', 'icao', 'entity', 'sameAs', 'country', 'allowMismatch', 'basis', 'lifecycle']);
const LIFECYCLE_KEYS = new Set(['status', 'date', 'into', 'basis', 'sources']);

/**
 * A lifecycle fact says what happened to a carrier after the pinned window:
 * it ceased operating under its own name on `date`, and `into` names the
 * carrier that took over when there is one. The fact never removes the carrier
 * from the denominator — a traveller who flew it before that date still
 * lights it — so it carries its own basis and sources like any other curated
 * statement, and a date that is not a real calendar day is refused.
 */
function lifecycleErrors(code, value) {
  const prefix = `${code}: lifecycle`;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [`${prefix} must be an object`];
  const errors = [];
  for (const key of Object.keys(value)) if (!LIFECYCLE_KEYS.has(key)) errors.push(`${prefix}: unknown field ${key}`);
  if (value.status !== 'ceased') errors.push(`${prefix}: status must be ceased`);
  const day = /^\d{4}-\d{2}-\d{2}$/.test(value.date || '') ? new Date(`${value.date}T00:00:00Z`) : null;
  if (!day || Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== value.date) errors.push(`${prefix}: date must be a real YYYY-MM-DD date`);
  if (value.into !== undefined && !/^[A-Z0-9]{2,3}$/.test(value.into)) errors.push(`${prefix}: into must be a carrier code`);
  if (typeof value.basis !== 'string' || !value.basis.trim()) errors.push(`${prefix}: a lifecycle fact needs a basis`);
  if (!Array.isArray(value.sources) || !value.sources.length || value.sources.some(url => typeof url !== 'string' || !url.startsWith('https://'))) {
    errors.push(`${prefix}: sources must be a list of https URLs`);
  }
  return errors;
}

function curatedEntryErrors(code, entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [`${code}: a curated carrier entry must be an object`];
  const errors = [];
  for (const key of Object.keys(entry)) if (!CURATED_KEYS.has(key)) errors.push(`${code}: unknown curated field ${key}`);
  if (typeof entry.basis !== 'string' || !entry.basis.trim()) errors.push(`${code}: a curated carrier needs a basis`);
  if (entry.name !== undefined && (typeof entry.name !== 'string' || !entry.name.trim())) errors.push(`${code}: name must be text`);
  if (entry.iata !== undefined && !/^[A-Z0-9]{2}$/.test(entry.iata)) errors.push(`${code}: iata must be two upper-case characters`);
  if (entry.icao !== undefined && !/^[A-Z]{3}$/.test(entry.icao)) errors.push(`${code}: icao must be three upper-case letters`);
  if (entry.entity !== undefined && !/^Q\d+$/.test(entry.entity)) errors.push(`${code}: entity must be a Wikidata item id such as Q42`);
  if (entry.sameAs !== undefined && !/^[A-Z0-9]{2,3}$/.test(entry.sameAs)) errors.push(`${code}: sameAs must be a carrier code this pack publishes`);
  const pointers = ['iata', 'icao', 'entity'].filter(key => entry[key] !== undefined);
  if (pointers.length > 1) errors.push(`${code}: point at one code or entity, not ${pointers.join(' and ')}`);
  if (entry.lifecycle !== undefined) errors.push(...lifecycleErrors(code, entry.lifecycle));
  if (entry.sameAs && (entry.name || pointers.length || entry.country || entry.lifecycle)) {
    errors.push(`${code}: sameAs only folds a reporting code into a carrier; it cannot also rename, re-point or date it`);
  }
  if (entry.country !== undefined && (typeof entry.country !== 'string' || !entry.country.trim())) errors.push(`${code}: country must be text`);
  if (entry.allowMismatch !== undefined && typeof entry.allowMismatch !== 'boolean') errors.push(`${code}: allowMismatch must be true or false`);
  if (!entry.name && !pointers.length && !entry.sameAs && entry.lifecycle === undefined) errors.push(`${code}: a curated carrier must set a name, a code, an entity, sameAs or lifecycle`);
  return errors;
}

function pushAll(map, key, entity) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(entity);
}

/**
 * Airline pack: curated core ∪ carriers the window proves operated scheduled
 * passenger service. A name comes from curation, from the pinned Wikidata
 * entity when the reported name matches it, or verbatim from BTS.
 */
export function buildAirlinePack({ core, parts, entities, curation, datasetId, datasetVersion }) {
  assertFormat(curation, AIRLINE_CURATION_FORMAT, 'data/curation/airlines.json');
  if (!core?.version || !Array.isArray(core.airlines)) throw new Error('registry: the curated core is missing or malformed');
  const { carriers, months } = aggregate(parts);
  const window = windowOf(months);
  const byIata = new Map(), byIcao = new Map(), byId = new Map();
  for (const entity of entities || []) {
    if (entity.iata) pushAll(byIata, entity.iata.toUpperCase(), entity);
    if (entity.icao) pushAll(byIcao, entity.icao.toUpperCase(), entity);
    if (entity.id) byId.set(entity.id, entity);
  }

  const airlines = core.airlines.map(airline => ({ ...airline, code: airline.iata, nameSource: 'curated', tier: 'core' }));
  const usedCodes = new Set(airlines.map(airline => airline.code));
  const decisions = [], usedCurated = new Set();
  const sourceByBts = new Map(), totalsByCode = new Map(), reportedByCode = new Map();
  for (const [btsCode, totals] of [...carriers].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (core.airlines.some(airline => airline.iata === btsCode)) {
      decisions.push({ code: btsCode, decision: 'core', departures: totals.departures });
      continue;
    }
    const reportedName = totals.name;
    const curated = curation.carriers?.[btsCode];
    if (curated) {
      const errors = curatedEntryErrors(btsCode, curated);
      if (errors.length) throw new Error(`registry: curated airline data is invalid — ${errors.join('; ')}`);
      usedCurated.add(btsCode);
    }

    // A two-character BTS code is an IATA code. A longer one is a BTS-assigned
    // code that may still be the carrier's ICAO code (NOS → Neos). A curated
    // entry may point at a code or at one pinned entity instead.
    const join = curated?.entity ? 'curated-entity' : curated?.iata ? 'curated-iata' : curated?.icao ? 'curated-icao' : btsCode.length === 2 ? 'iata' : 'icao';
    const pointer = curated?.entity || curated?.iata || curated?.icao || btsCode;
    if (curated?.entity && !byId.has(curated.entity)) {
      throw new Error(`registry: curated entity ${curated.entity} for BTS ${btsCode} is not in the pinned entity pack`);
    }
    const pool = join === 'curated-entity' ? [byId.get(pointer)]
      : (join === 'iata' || join === 'curated-iata' ? byIata : byIcao).get(pointer) || [];
    let match = null;
    if (join.startsWith('curated-')) {
      // A code can be shared by more than one pinned entity (WK is both a
      // defunct Argentine carrier and Edelweiss Air), so the reported name
      // decides which entity the pointer means.
      const pick = pool.length === 1 ? { entity: pool[0], how: join } : resolveEntity(reportedName, pool);
      if (!pick) {
        throw new Error(`registry: curated ${pointer} for BTS ${btsCode} resolves to ${pool.length} pinned entities and none is the one reporting "${reportedName}"`);
      }
      if (!curated.allowMismatch && !namesOf(pick.entity).some(name => sharesName(reportedName, name))) {
        throw new Error(`registry: curated ${pointer} for BTS ${btsCode} points at "${pick.entity.names?.en}", which shares nothing with the reported name "${reportedName}"; set allowMismatch with a basis`);
      }
      match = { entity: pick.entity, how: pool.length === 1 ? join : `${join}:${pick.how}` };
    } else {
      match = resolveEntity(reportedName, pool);
      if (!match && curated?.name) {
        const named = pool.filter(entity => namesOf(entity).some(name => sameText(name, curated.name)));
        if (named.length === 1) match = { entity: named[0], how: 'curated-name' };
      }
      if (match && !curated?.allowMismatch && !namesOf(match.entity).some(name => sharesName(reportedName, name))) {
        throw new Error(`registry: curated name "${curated.name}" for BTS ${btsCode} points at "${match.entity.names?.en}", which shares nothing with the reported name "${reportedName}"; set allowMismatch with a basis`);
      }
    }
    if (curated?.name && match && !namesOf(match.entity).some(name => sameText(name, curated.name))) {
      throw new Error(`registry: curated name "${curated.name}" for BTS ${btsCode} is not a name or alias of the pinned entity ${match.entity.id}`);
    }
    if (!match && curated?.name && !curated.allowMismatch && !sharesName(reportedName, curated.name)) {
      throw new Error(`registry: curated name "${curated.name}" for BTS ${btsCode} shares nothing with the reported name "${reportedName}"; set allowMismatch with a basis`);
    }

    let code = btsCode;
    if (curated?.iata) {
      if (match.entity.iata?.toUpperCase() !== curated.iata) {
        throw new Error(`registry: curated IATA ${curated.iata} for BTS ${btsCode} is not the IATA code of the pinned entity ${match.entity.id} (${match.entity.iata || 'none'})`);
      }
      code = curated.iata;
    } else if (!curated && btsCode.length !== 2 && match?.entity.iata) {
      code = match.entity.iata.toUpperCase();
    }
    if (usedCodes.has(code)) throw new Error(`registry: carrier code ${code} (BTS ${btsCode}) collides with an existing entity`);
    // The published code decides how a ledger row may name this carrier.
    const codeType = code.length === 2 ? 'iata' : 'bts';

    const countries = match ? countryLabels(match.entity) : [];
    const entity = {
      id: `airline:${code}`,
      code,
      ...(code !== btsCode ? { btsCode } : {}),
      codeType,
      name: curated?.name || match?.entity.names?.en || reportedName,
      nameSource: curated?.name ? 'curated' : match ? 'wikidata' : 'bts',
      ...(match ? { identity: { join, match: match.how, entity: match.entity.id } } : {}),
      ...(match?.entity.icao ? { icao: match.entity.icao } : {}),
      ...(curated?.country ? { country: curated.country, countrySource: 'curated' } : countries.length === 1 ? { country: countries[0], countrySource: 'wikidata' } : {}),
      ...(countries.length > 1 ? { countries } : {}),
      active: !curated?.lifecycle,
      included: true,
      ...(curated?.lifecycle
        ? {
            lifecycle: {
              status: 'ceased',
              date: curated.lifecycle.date,
              ...(curated.lifecycle.into ? { into: curated.lifecycle.into } : {}),
              basis: curated.lifecycle.basis,
              sources: [...curated.lifecycle.sources],
            },
          }
        : {}),
      tier: 'observed',
      evidence: evidence(datasetId, datasetVersion, totals),
    };
    if (!entity.name) throw new Error(`registry: BTS carrier ${btsCode} has no reported name in the pinned window`);
    usedCodes.add(code);
    airlines.push(entity);
    sourceByBts.set(btsCode, { code, totals, reportedName, decision: decisions.length });
    reportedByCode.set(code, reportedName);
    if (!totalsByCode.has(code)) totalsByCode.set(code, []);
    totalsByCode.get(code).push(totals);
    decisions.push({
      code,
      btsCode,
      decision: 'observed',
      departures: totals.departures,
      name: entity.name,
      nameSource: entity.nameSource,
      identity: entity.identity || null,
    });
  }

  // One carrier can report under several BTS codes (Porter's Canadian and US
  // certificates). A curated sameAs folds a reporting code into the carrier the
  // ledger collects; every reporting code stays addressable.
  const byCode = new Map(airlines.map(airline => [airline.code, airline]));
  for (const [btsCode, entry] of Object.entries(curation.carriers || {})) {
    if (!entry.sameAs) continue;
    const source = sourceByBts.get(btsCode);
    if (!source) throw new Error(`registry: curated sameAs for BTS ${btsCode} has no observed carrier`);
    const target = byCode.get(entry.sameAs);
    if (!target) throw new Error(`registry: curated sameAs for BTS ${btsCode} points at ${entry.sameAs}, which this pack does not publish`);
    if (target.tier !== 'observed') {
      throw new Error(`registry: curated sameAs for BTS ${btsCode} points at ${entry.sameAs}, which is curated core; merge into an observed carrier instead`);
    }
    const targetName = reportedByCode.get(target.code) || '';
    if (!entry.allowMismatch && !sharesName(source.reportedName, targetName)) {
      throw new Error(`registry: curated sameAs for BTS ${btsCode} folds "${source.reportedName}" into ${target.code}, reported as "${targetName}", with nothing in common; set allowMismatch with a basis`);
    }
    airlines.splice(airlines.indexOf(byCode.get(source.code)), 1);
    byCode.delete(source.code);
    target.reportingCodes = [...new Set([...(target.reportingCodes || []), target.code, source.code])].sort();
    target.mergedFrom = [...(target.mergedFrom || []), { code: source.code, ...(source.code !== btsCode ? { btsCode } : {}), reportedName: source.reportedName }];
    totalsByCode.get(target.code).push(source.totals);
    const merged = totalsByCode.get(target.code);
    target.evidence = evidence(datasetId, datasetVersion, {
      departures: merged.reduce((sum, item) => sum + item.departures, 0),
      seats: merged.reduce((sum, item) => sum + item.seats, 0),
      months: new Set(merged.flatMap(item => [...item.months])),
    });
    decisions[source.decision].mergedInto = target.code;
    decisions.push({ code: target.code, btsCode, decision: 'merged', departures: source.totals.departures, name: source.reportedName });
  }

  // A lifecycle fact names the carrier that took over. The pack publishes that
  // name only when the carrier is one this pack publishes, so a surface can
  // print the sentence without a second lookup and a typo fails the build.
  for (const airline of airlines) {
    if (!airline.lifecycle?.into) continue;
    const target = byCode.get(airline.lifecycle.into);
    if (target === airline) throw new Error(`registry: lifecycle for ${airline.code} says it ceased into itself`);
    if (!target) throw new Error(`registry: lifecycle for ${airline.code} points at ${airline.lifecycle.into}, which this pack does not publish`);
    airline.lifecycle.intoName = target.name;
  }

  const orphans = Object.keys(curation.carriers || {}).filter(code => !usedCurated.has(code));
  if (orphans.length) throw new Error(`registry: curated airline data is not used by the evidence: ${orphans.join(', ')}`);
  assertNoAliasCollisions(airlines, 'airlines');

  const version = `${core.version}+${datasetId}.${datasetVersion}`;
  const pack = {
    format: REGISTRY_FORMAT,
    kind: 'airlines',
    version,
    scope: `Aerion 精选核心，合并固定窗口 ${window.firstMonth} 至 ${window.lastMonth} 内 BTS T-100 国际航段（至少一端在美国）定期客运中观测到的承运人；承运人以承运人向 BTS 报告的代码为键，无法对应 IATA 代码时保留 BTS 代码；同一承运人以多个 BTS 代码报告时合并为一个承运人，所有报告代码都保留可查；窗口内承运、此后停止以本名运营的承运人仍计入分母，以 lifecycle 记录停止日期与承接方，历史航段仍可点亮`,
    exclusions: [
      ...(core.exclusions || []),
      '只覆盖至少一端在美国的国际航段，不包含外国国内航线承运人',
      '包机与非定期客运（服务等级 L）不计入分母',
    ],
    sources: [
      { id: 'aerion-taxonomy', version: core.version, role: 'curated core' },
      { id: datasetId, version: datasetVersion, role: 'observed window' },
      { id: 'wikidata-entities', version: curation.wikidataVersion, role: 'identity for reported names' },
      { id: 'aerion-registry', version: curation.version, role: 'curated display names, code mappings, merges and lifecycle facts' },
    ],
    window: { datasetId, datasetVersion, ...window, serviceClass: SERVICE_CLASS },
    airlines,
  };
  return { pack, decisions: decisions.sort((a, b) => a.code.localeCompare(b.code)), window };
}

/**
 * The lifecycle facts as a module the app imports. The curated core is the
 * default registry and the packs are fetched on demand, so without this a
 * carrier that ceased would be unlabelled for every traveller who never
 * switched to the extended catalogue. The module is generated from the same
 * validated pack the registry publishes, so the two cannot disagree.
 */
export function buildLifecycleModule(airlinePack, version) {
  const facts = {};
  for (const airline of airlinePack.airlines) if (airline.lifecycle) facts[airline.code] = airline.lifecycle;
  return [
    '// Generated by scripts/build-registry.mjs from data/curation/airlines.json. Do not edit by hand.',
    '// Run npm run registry:build after changing a lifecycle fact.',
    `export const LIFECYCLE_VERSION = ${JSON.stringify(version)};`,
    `export const LIFECYCLE = ${JSON.stringify(facts, null, 2)};`,
    '',
  ].join('\n');
}

/** Index that pins both packs and the inputs they were built from. */
export function buildIndex({ aircraft, airlines, aircraftText, airlinesText, inputs, coreVersion }) {
  const count = list => list.filter(entity => entity.included !== false).length;
  const types = aircraft.types.length, carriers = airlines.airlines.length;
  return {
    format: INDEX_FORMAT,
    version: aircraft.version,
    coreVersion,
    window: aircraft.window,
    inputs,
    packs: {
      aircraft: {
        path: 'data/registry/aircraft.json',
        sha256: sha256(aircraftText),
        types,
        included: count(aircraft.types),
        reference: aircraft.reference.length,
      },
      airlines: {
        path: 'data/registry/airlines.json',
        sha256: sha256(airlinesText),
        airlines: carriers,
        included: count(airlines.airlines),
      },
    },
    totals: { rows: types + carriers, types, airlines: carriers },
  };
}
