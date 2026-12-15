// Pure passenger-library logic: pinned SPARQL bindings in, the library pack out.
// No network and no hidden state; scripts/library.mjs does the I/O and the
// provenance bookkeeping.
//
// The pack answers one question for the product: which aircraft types and which
// airlines belong in a passenger library, and why everything else is not there.
// Every entry the rule leaves out is published with the signal that left it
// out, so a reader can see what was decided instead of trusting a count.
import { bindingValue, normalizeKey, qid } from './entities.mjs';
import {
  AIRCRAFT_EXCLUSION_KINDS,
  AIRCRAFT_SOFT_ORDER,
  AIRLINE_EXCLUSION_KINDS,
  AIRLINE_SOFT_ORDER,
  PASSENGER_RULE_VERSION,
  TYPE_LEVEL_SIGNALS,
  aircraftExclusion,
  airlineExclusion,
} from './passenger.mjs';

export const LIBRARY_FORMAT = 'aerion-passenger-library-v1';

/** The Chinese label the product reads first when an item carries several. */
const ZH_PREFERENCE = ['zh-hans', 'zh-cn', 'zh', 'zh-sg', 'zh-my', 'zh-hant', 'zh-tw', 'zh-hk', 'zh-mo'];

/** An ICAO type designator is four characters and starts with a letter. */
const DESIGNATOR = /^[A-Z][A-Z0-9]{3}$/;
/** An IATA airline designator is two characters, at least one of them a letter. */
const VALID_IATA_AIRLINE = /^(?=.*[A-Z])[A-Z0-9]{2}$/;
const VALID_ICAO_AIRLINE = /^[A-Z0-9]{3}$/;

const propOf = value => {
  const tail = String(value || '').slice(String(value || '').lastIndexOf('/') + 1);
  return /^P\d+$/.test(tail) ? tail : null;
};

const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function sortedUnique(values) {
  return [...new Set(values.filter(Boolean))].sort(compareText);
}

function languageOf(binding, name) {
  const cell = binding?.[name];
  return cell?.['xml:lang'] || '';
}

/**
 * The name a scope row carries. The pinned queries accept the English label
 * and, for an item the mirror carries no English label for, the
 * language-independent one; the English label always wins, and between two
 * rows of the same kind the build keeps the smaller string so the result does
 * not depend on row order.
 */
function pickName(current, binding, name) {
  const label = bindingValue(binding, name);
  if (!label) return current;
  const score = languageOf(binding, name) === 'en' ? 0 : 1;
  if (!current || score < current.score || (score === current.score && label < current.label)) {
    return { score, label };
  }
  return current;
}

// Wikidata can carry several English descriptions on one item. The shortest is
// the generic sentence ("airliner model by Fokker") and the longer ones are
// usually a regional variant of it, so the build keeps the shortest and the
// rule reads one sentence.
function shorter(current, text) {
  if (!current) return text;
  if (text.length !== current.length) return text.length < current.length ? text : current;
  return text < current ? text : current;
}

/**
 * The aircraft types in scope, keyed by Wikidata QID, with every signal the
 * passenger rule can read. `raw` is the cached result of the pinned aircraft
 * queries, keyed by query name.
 */
export function buildAircraftItems(raw) {
  const items = new Map();
  const ensure = id => {
    if (!items.has(id)) {
      items.set(id, {
        id,
        enPick: null,
        aliases: { en: [], zh: [] },
        makers: [],
        classes: [],
        parents: [],
        parentIds: [],
        uses: [],
        operators: [],
        description: null,
        zhPick: null,
      });
    }
    return items.get(id);
  };

  // The scope query is the only one that decides which items exist: an item
  // that is not in it is not in the library, whatever the other queries say.
  for (const row of raw['aircraft-airliners'].results.bindings) {
    const id = qid(bindingValue(row, 'item'));
    if (!id) continue;
    const item = ensure(id);
    item.enPick = pickName(item.enPick, row, 'en');
  }

  for (const row of raw['aircraft-airliner-labels-zh'].results.bindings) {
    const id = qid(bindingValue(row, 'item'));
    const label = bindingValue(row, 'zh');
    if (!id || !label || !items.has(id)) continue;
    const rank = ZH_PREFERENCE.indexOf(languageOf(row, 'zh'));
    const score = rank === -1 ? ZH_PREFERENCE.length : rank;
    const current = items.get(id).zhPick;
    if (!current || score < current.score || (score === current.score && label < current.label)) {
      items.get(id).zhPick = { score, label };
    }
  }

  for (const row of raw['aircraft-airliner-makers'].results.bindings) {
    const id = qid(bindingValue(row, 'item'));
    const label = bindingValue(row, 'makerLabel');
    if (!id || !label || !items.has(id)) continue;
    items.get(id).makers.push(label);
  }

  for (const row of raw['aircraft-airliner-classes'].results.bindings) {
    const id = qid(bindingValue(row, 'item'));
    const prop = propOf(bindingValue(row, 'prop'));
    const label = bindingValue(row, 'classLabel');
    if (!id || !label || !items.has(id)) continue;
    if (prop === 'P31') {
      items.get(id).classes.push(label);
    } else if (prop === 'P279') {
      const item = items.get(id);
      item.parents.push(label);
      // The lineage signal compares the parent with the rule's own verdict, so
      // the parent's QID is kept next to its label.
      const parentId = qid(bindingValue(row, 'class'));
      if (parentId) item.parentIds.push(parentId);
    }
  }

  for (const row of raw['aircraft-airliner-aliases'].results.bindings) {
    const id = qid(bindingValue(row, 'item'));
    const alias = bindingValue(row, 'alias');
    if (!id || !alias || !items.has(id)) continue;
    const tag = bindingValue(row, 'lang') || languageOf(row, 'alias');
    const item = items.get(id);
    if (tag === 'en') item.aliases.en.push(alias);
    else if (tag.startsWith('zh')) item.aliases.zh.push(alias);
  }

  for (const row of raw['aircraft-airliner-roles'].results.bindings) {
    const id = qid(bindingValue(row, 'item'));
    const prop = propOf(bindingValue(row, 'prop'));
    const label = bindingValue(row, 'valueLabel');
    if (!id || !label || !items.has(id)) continue;
    if (prop === 'P366') items.get(id).uses.push(label);
    else if (prop === 'P137') items.get(id).operators.push(label);
  }

  for (const row of raw['aircraft-airliner-descriptions'].results.bindings) {
    const id = qid(bindingValue(row, 'item'));
    const text = bindingValue(row, 'desc');
    if (!id || !text || !items.has(id)) continue;
    const item = items.get(id);
    item.description = shorter(item.description, text);
  }

  const result = new Map();
  for (const [id, item] of items) {
    if (!item.enPick) continue;
    const names = { en: item.enPick.label };
    if (item.zhPick) names.zh = item.zhPick.label;
    // An alias that repeats the canonical name is not an alternative; the
    // entity pack drops it the same way.
    const aliases = {
      en: sortedUnique(item.aliases.en).filter(value => normalizeKey(value) !== normalizeKey(names.en)),
      zh: sortedUnique(item.aliases.zh).filter(value => normalizeKey(value) !== normalizeKey(names.zh || '')),
    };
    result.set(id, {
      id,
      names,
      aliases,
      makers: sortedUnique(item.makers),
      classes: sortedUnique(item.classes),
      parents: sortedUnique(item.parents),
      parentIds: sortedUnique(item.parentIds),
      uses: sortedUnique(item.uses),
      operators: sortedUnique(item.operators),
      description: item.description,
    });
  }
  return result;
}

/**
 * The airlines in scope, keyed by Wikidata QID. `raw` is the cached result of
 * the pinned airline queries. An item whose IATA statement is not a designator
 * (Wikidata files a few with a dash) is out of scope, because a flight record
 * cannot name it; the caller reports those.
 */
export function buildAirlineItems(raw) {
  const items = new Map();
  const ensure = id => {
    if (!items.has(id)) {
      items.set(id, {
        id,
        enPick: null,
        iata: new Set(),
        icao: new Set(),
        aliases: { en: [], zh: [] },
        countries: new Map(),
        classes: [],
        dissolved: null,
        description: null,
        zhPick: null,
      });
    }
    return items.get(id);
  };

  for (const row of raw.airlines.results.bindings) {
    const id = qid(bindingValue(row, 'item'));
    if (!id) continue;
    const item = ensure(id);
    item.enPick = pickName(item.enPick, row, 'en');
    const iata = bindingValue(row, 'iata');
    if (iata && VALID_IATA_AIRLINE.test(iata)) item.iata.add(iata);
    const icao = bindingValue(row, 'icao');
    if (icao && VALID_ICAO_AIRLINE.test(icao)) item.icao.add(icao);
    const label = bindingValue(row, 'zh');
    if (label) {
      const rank = ZH_PREFERENCE.indexOf(languageOf(row, 'zh'));
      const score = rank === -1 ? ZH_PREFERENCE.length : rank;
      const current = item.zhPick;
      if (!current || score < current.score || (score === current.score && label < current.label)) {
        item.zhPick = { score, label };
      }
    }
    const countryId = qid(bindingValue(row, 'country'));
    if (countryId && !item.countries.has(countryId)) {
      item.countries.set(countryId, bindingValue(row, 'countryLabel') || countryId);
    }
  }

  for (const row of raw['airline-aliases'].results.bindings) {
    const id = qid(bindingValue(row, 'item'));
    const alias = bindingValue(row, 'alias');
    if (!id || !alias || !items.has(id)) continue;
    const tag = bindingValue(row, 'lang') || languageOf(row, 'alias');
    const item = items.get(id);
    if (tag === 'en') item.aliases.en.push(alias);
    else if (tag.startsWith('zh')) item.aliases.zh.push(alias);
  }

  for (const row of raw['airline-classes'].results.bindings) {
    const id = qid(bindingValue(row, 'item'));
    const label = bindingValue(row, 'classLabel');
    if (!id || !label || !items.has(id)) continue;
    items.get(id).classes.push(label);
  }

  for (const row of raw['airline-status'].results.bindings) {
    const id = qid(bindingValue(row, 'item'));
    const date = String(bindingValue(row, 'dissolved') || '').slice(0, 10);
    if (!id || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !items.has(id)) continue;
    const item = items.get(id);
    if (!item.dissolved || date < item.dissolved) item.dissolved = date;
  }

  for (const row of raw['airline-descriptions'].results.bindings) {
    const id = qid(bindingValue(row, 'item'));
    const text = bindingValue(row, 'desc');
    if (!id || !text || !items.has(id)) continue;
    const item = items.get(id);
    item.description = shorter(item.description, text);
  }

  const result = new Map();
  const dropped = [];
  for (const [id, item] of [...items].sort((a, b) => compareText(a[0], b[0]))) {
    if (!item.enPick) continue;
    if (!item.iata.size) {
      dropped.push({ id, name: item.enPick.label, reason: 'no valid IATA designator' });
      continue;
    }
    const names = { en: item.enPick.label };
    if (item.zhPick) names.zh = item.zhPick.label;
    result.set(id, {
      id,
      iata: sortedUnique([...item.iata]),
      icao: sortedUnique([...item.icao]),
      names,
      aliases: {
        en: sortedUnique(item.aliases.en).filter(value => normalizeKey(value) !== normalizeKey(names.en)),
        zh: sortedUnique(item.aliases.zh).filter(value => normalizeKey(value) !== normalizeKey(names.zh || '')),
      },
      countries: [...item.countries.entries()].map(([countryId, label]) => ({ id: countryId, label })).sort((a, b) => compareText(a.id, b.id)),
      classes: sortedUnique(item.classes),
      dissolved: item.dissolved,
      description: item.description,
    });
  }
  return { items: result, dropped };
}

/**
 * Every alias of a type that has the shape of an ICAO type designator. An
 * alias is read whatever language it is tagged with: a designator is Latin
 * letters and digits, and Wikidata tags "A320" as a Chinese alias of the A320
 * family.
 */
export function designatorCandidates(entry) {
  const pool = [entry.names?.en, ...(entry.aliases?.en || []), ...(entry.aliases?.zh || [])];
  return sortedUnique(pool.map(value => String(value || '').trim()).filter(value => DESIGNATOR.test(value)));
}

/**
 * The designator a type is published with.
 *
 * Wikidata does not model ICAO 8643 on aircraft items, and an alias of the
 * right shape is not a designator: "C-32A" is the US Army's name for the DC-2
 * and "UC-85" a military name for the Lockheed Orion. So a designator is
 * published only when the product's own aircraft registry knows the code and
 * exactly one listed type claims it. `authority` is the set of designators
 * that registry holds. Every other alias of that shape stays a candidate, and
 * the state says why no designator was published:
 *
 *   registry     one designator the registry knows
 *   ambiguous    several candidates, or a candidate another listed type claims
 *   unverified   one candidate the registry does not know
 *   none         no alias of that shape
 */
export function assignDesignators(entries, authority = new Set()) {
  const claims = new Map();
  for (const entry of entries) {
    for (const candidate of entry.designators) claims.set(candidate, (claims.get(candidate) || 0) + 1);
  }
  return entries.map(entry => {
    const verified = entry.designators.filter(candidate => authority.has(candidate) && claims.get(candidate) === 1);
    if (verified.length === 1) return { ...entry, designator: verified[0], designatorState: 'registry' };
    if (!entry.designators.length) return { ...entry, designator: null, designatorState: 'none' };
    const shared = entry.designators.some(candidate => claims.get(candidate) > 1);
    const state = verified.length > 1 || entry.designators.length > 1 || shared ? 'ambiguous' : 'unverified';
    return { ...entry, designator: null, designatorState: state };
  });
}

function tally(rows) {
  const counts = {};
  for (const row of rows) {
    const key = `${row.kind}/${row.via}`;
    counts[key] = (counts[key] || 0) + 1;
  }
  return Object.fromEntries(Object.entries(counts).sort((a, b) => compareText(a[0], b[0])));
}

/**
 * The library pack.
 *
 * `aircraftItems` is the map from buildAircraftItems and `airlineItems` the map
 * from buildAirlineItems; `evidence` is the set of codes the active registry
 * lists as observed passenger carriers; `curated` is the cargo and non-airline
 * module; `designatorAuthority` is the set of aircraft designators the active
 * registry holds; `outOfScopeAirlines` is the list from buildAirlineItems;
 * `meta` carries the provenance the pack header repeats.
 *
 * Registry evidence is a statement about a code, not about an item. It applies
 * to an item only when no other item carrying the same code is listed by the
 * rule itself: a cargo subsidiary that shares its parent's IATA designator
 * stays out, and the code is represented by the passenger airline.
 */
export function buildLibrary({
  aircraftItems,
  airlineItems,
  evidence = new Set(),
  curated = null,
  designatorAuthority = new Set(),
  outOfScopeAirlines = [],
  meta,
}) {
  // ---- airlines
  const airlineEntries = [...airlineItems.values()].sort((a, b) => compareText(a.id, b.id));
  const verdicts = new Map();
  const listedCodes = new Set();
  for (const entry of airlineEntries) {
    const verdict = airlineExclusion(entry, { curated });
    verdicts.set(entry.id, verdict);
    if (!verdict) for (const code of entry.iata) listedCodes.add(code);
  }
  const byEvidence = [];
  for (const entry of airlineEntries) {
    if (!verdicts.get(entry.id)) continue;
    const codes = entry.iata.filter(code => evidence.has(code) && !listedCodes.has(code));
    if (!codes.length) continue;
    if (airlineExclusion(entry, { curated, evidence: new Set(codes) })) continue;
    verdicts.set(entry.id, null);
    for (const code of codes) listedCodes.add(code);
    byEvidence.push({ id: entry.id, name: entry.names.en, iata: codes, reason: 'the active registry lists the code as an observed passenger carrier' });
  }

  const listedAirlines = [];
  const excludedAirlines = [];
  for (const entry of airlineEntries) {
    const verdict = verdicts.get(entry.id);
    if (verdict) {
      excludedAirlines.push({
        id: entry.id,
        iata: entry.iata,
        name: entry.names.en,
        kind: verdict.kind,
        via: verdict.via,
        reason: verdict.reason,
      });
      continue;
    }
    listedAirlines.push({
      id: entry.id,
      iata: entry.iata,
      icao: entry.icao,
      names: entry.names,
      aliases: entry.aliases,
      countries: entry.countries,
      dissolved: entry.dissolved,
      description: entry.description,
    });
  }

  // A curated line the rule overruled. A wrong line in the curated list — a
  // carrier that carries passengers — is otherwise invisible, because the
  // listing looks exactly like any other.
  const curatedOverridden = [];
  if (curated) {
    for (const entry of listedAirlines) {
      for (const code of entry.iata) {
        const hit = curated.exclusionFor(code, entry.names.en, new Set());
        if (hit) curatedOverridden.push({ id: entry.id, name: entry.names.en, iata: code, kind: hit.kind, reason: hit.reason });
      }
    }
  }

  // An operator counts as civil evidence only when the library itself lists it
  // as a passenger airline: a cargo operator flying a type says nothing about
  // whether a traveller can fly it.
  const civilOperators = new Set();
  for (const entry of listedAirlines) {
    if (entry.names.en) civilOperators.add(entry.names.en.toLowerCase());
    for (const alias of entry.aliases.en || []) civilOperators.add(String(alias).toLowerCase());
  }

  // ---- aircraft
  const items = [...aircraftItems.values()].sort((a, b) => compareText(a.id, b.id));
  const aircraftVerdicts = new Map();
  const militaryParents = new Map();
  // Only a parent excluded on its own statements passes its verdict on. A
  // parent excluded because a military flies it says nothing about what its
  // derivatives are.
  const passesOn = verdict => verdict?.kind === 'military' && TYPE_LEVEL_SIGNALS.includes(verdict.via);
  for (const item of items) {
    const verdict = aircraftExclusion(item, { airlineNames: civilOperators });
    aircraftVerdicts.set(item.id, verdict);
    if (passesOn(verdict)) militaryParents.set(item.id, item.names.en);
  }
  // A type whose direct parent the rule excluded as military inherits that
  // verdict unless passenger evidence overrides it. The pass repeats until no
  // new type is excluded, so a chain of derivatives reaches a fixed point.
  let lineageRounds = 0;
  for (;;) {
    let changed = false;
    for (const item of items) {
      if (aircraftVerdicts.get(item.id)) continue;
      if (!item.parentIds.some(parentId => militaryParents.has(parentId))) continue;
      const verdict = aircraftExclusion(item, { airlineNames: civilOperators, militaryParents });
      if (!verdict) continue;
      aircraftVerdicts.set(item.id, verdict);
      if (passesOn(verdict)) militaryParents.set(item.id, item.names.en);
      changed = true;
    }
    if (!changed) break;
    lineageRounds++;
  }

  const listedAircraft = [];
  const excludedAircraft = [];
  for (const item of items) {
    const verdict = aircraftVerdicts.get(item.id);
    if (verdict) {
      excludedAircraft.push({
        id: item.id,
        name: item.names.en,
        kind: verdict.kind,
        via: verdict.via,
        reason: verdict.reason,
      });
      continue;
    }
    listedAircraft.push({
      id: item.id,
      names: item.names,
      aliases: item.aliases,
      makers: item.makers,
      description: item.description,
      designators: designatorCandidates(item),
      designator: null,
      designatorState: 'none',
    });
  }
  const withDesignators = assignDesignators(listedAircraft, designatorAuthority)
    .map(({ designators, ...entry }) => ({ ...entry, designators }))
    .sort((a, b) => compareText(a.id, b.id));

  const designatorStates = { registry: 0, ambiguous: 0, unverified: 0, none: 0 };
  for (const entry of withDesignators) designatorStates[entry.designatorState]++;

  const pack = {
    format: LIBRARY_FORMAT,
    version: meta.version,
    source: meta.source,
    sourceUrl: meta.sourceUrl,
    licence: meta.licence,
    licenceUrl: meta.licenceUrl,
    attribution: meta.attribution,
    retrievedAt: meta.retrievedAt,
    rule: {
      version: PASSENGER_RULE_VERSION,
      module: 'scripts/lib/passenger.mjs',
      aircraftKinds: [...AIRCRAFT_EXCLUSION_KINDS],
      airlineKinds: [...AIRLINE_EXCLUSION_KINDS],
      aircraftSoftOrder: [...AIRCRAFT_SOFT_ORDER],
      airlineSoftOrder: [...AIRLINE_SOFT_ORDER],
    },
    scope: {
      aircraft: 'Every Wikidata item that is a type of airliner (a subclass of airliner) with an English label, or with a language-independent label when the mirror carries no English one. Classes of airliner are in the scope and are left out by the rule as "not a type".',
      airlines: 'Every Wikidata item that is an airline with an IATA designator and an English label, or a language-independent label when the mirror carries no English one; a missing Chinese label does not remove a carrier.',
    },
    totals: { rows: withDesignators.length + listedAirlines.length + excludedAircraft.length + excludedAirlines.length },
    counts: {
      aircraft: withDesignators.length,
      airlines: listedAirlines.length,
      excludedAircraft: excludedAircraft.length,
      excludedAirlines: excludedAirlines.length,
      outOfScopeAirlines: outOfScopeAirlines.length,
      designators: designatorStates,
    },
    aircraft: withDesignators,
    airlines: listedAirlines,
    // The mirror image of the exclusions: an airline the rule lists although
    // something would have left it out. A wrong line in the curated list — a
    // carrier that carries passengers — is otherwise invisible, because the
    // listing looks exactly like any other.
    listed: {
      curatedOverridden,
      registryEvidence: byEvidence,
    },
    excluded: { aircraft: excludedAircraft, airlines: excludedAirlines },
    outOfScope: { airlines: outOfScopeAirlines.map(row => ({ id: row.id, name: row.name, reason: row.reason })) },
  };

  const stats = {
    aircraftExcluded: tally(excludedAircraft),
    airlineExcluded: tally(excludedAirlines),
    designators: designatorStates,
    byEvidence,
    curatedOverridden,
    lineageRounds,
    civilOperators: civilOperators.size,
  };
  return { pack, stats };
}

const normalizeName = value => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * How the product's own registries map onto the library. It is a report, not a
 * mapping the pack publishes: the aircraft registry is keyed by an ICAO
 * designator the mirror often does not carry, and the airline registry by a
 * code the mirror sometimes files under another name.
 *
 * `aircraftTypes` is `[{ code, name }]` and `airlineCodes` is `[{ code, name }]`.
 * An aircraft type is named three ways: by the designator the library
 * publishes, by an exact name or alias, or by an item whose name or alias
 * contains the registry name. An airline code is covered when a listed airline
 * carries it.
 */
export function registryCoverage(pack, { aircraftTypes = [], airlineCodes = [] } = {}) {
  const byDesignator = new Map();
  const byName = new Map();
  const texts = new Map();
  for (const entry of pack.aircraft) {
    if (entry.designator) byDesignator.set(entry.designator, entry);
    const values = [entry.names.en, ...entry.aliases.en, ...entry.aliases.zh].map(normalizeName).filter(Boolean);
    texts.set(entry.id, values);
    for (const value of values) {
      if (!byName.has(value)) byName.set(value, new Set());
      byName.get(value).add(entry.id);
    }
  }
  const byId = new Map(pack.aircraft.map(entry => [entry.id, entry]));
  const aircraft = aircraftTypes.map(type => {
    const hit = byDesignator.get(type.code);
    if (hit) return { code: type.code, name: type.name, via: 'designator', items: [{ id: hit.id, name: hit.names.en }] };
    const key = normalizeName(type.name);
    const exact = byName.get(key);
    if (exact && exact.size === 1) {
      const entry = byId.get([...exact][0]);
      return { code: type.code, name: type.name, via: 'name', items: [{ id: entry.id, name: entry.names.en }] };
    }
    const loose = pack.aircraft
      .filter(entry => texts.get(entry.id).some(value => ` ${value} `.includes(` ${key} `)))
      .map(entry => ({ id: entry.id, name: entry.names.en }));
    // "not-named" is not "absent": it says that no listed item carries this
    // designator or this name, and the type may still be listed under another.
    return { code: type.code, name: type.name, via: loose.length ? 'loose' : 'not-named', items: loose };
  });

  const listedByCode = new Map();
  for (const entry of pack.airlines) {
    for (const code of entry.iata) {
      if (!listedByCode.has(code)) listedByCode.set(code, []);
      listedByCode.get(code).push({ id: entry.id, name: entry.names.en });
    }
  }
  const excludedByCode = new Map();
  for (const row of pack.excluded.airlines) {
    for (const code of row.iata) {
      if (!excludedByCode.has(code)) excludedByCode.set(code, []);
      excludedByCode.get(code).push({ id: row.id, name: row.name, kind: row.kind, via: row.via, reason: row.reason });
    }
  }
  const airlines = airlineCodes.map(row => ({
    code: row.code,
    name: row.name,
    listed: listedByCode.get(row.code) || [],
    excluded: excludedByCode.get(row.code) || [],
  }));

  return { aircraft, airlines };
}

/** Listed aircraft whose English name another listed item carries as well. */
export function sharedNames(pack) {
  const groups = new Map();
  for (const entry of pack.aircraft) {
    const key = normalizeName(entry.names.en);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ id: entry.id, name: entry.names.en });
  }
  return [...groups.values()].filter(items => items.length > 1);
}
