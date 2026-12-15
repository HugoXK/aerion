// The passenger rule. A traveller collects the aircraft and the airlines they
// have flown, so the library lists civil airliners and civil passenger
// airlines — and nothing else. Every entry the rule leaves out carries the
// reason it was left out, and those reasons are published with the library, so
// a reader can see what was decided and why.
//
// What the rule reads on an aircraft type, and how much each statement weighs:
//
//   1. A canonical name and its designator are hard. A freighter variant, a
//      military derivative and a firefighting conversion keep their own items
//      in Wikidata, and a name that says so is not overruled by a stray use
//      statement. The only exceptions are the civil types in
//      CIVIL_DESIGNATOR_EXCEPTIONS.
//   2. A type nobody built is hard. Nobody has flown it, so no statement about
//      what it was used for can bring it back.
//   3. A statement that a type carries passengers — a passenger use, or a
//      description whose first role word is airliner, passenger or commuter —
//      overrides every soft signal. A description that names an armed force as
//      the type's user is not such a statement: it says whose aircraft the
//      item is.
//   4. Everything else is soft, in a fixed order: what the item is an instance
//      of, what it is used for, who operates it, what Wikidata's description
//      says it is, what an alias calls it, and finally whether its direct
//      parent is a type the rule excluded as military.
//   5. A description is the one soft signal a commercial use or a passenger
//      airline cannot overturn. "Commercial aviation" is true of a freighter
//      too, and a civil operator says who flies an airframe, not what the type
//      is: a military transport can be chartered, and a mail plane can be flown
//      by an airline. Both still overturn a class, a use, an operator, an
//      alias and a parent.
//   6. Nothing is inferred from a vague word. An airline called "Express" may
//      well carry passengers, so it is never excluded for its name.
//   7. A class of airliner is not a type. The scope query returns the whole
//      subclass tree of "airliner", which holds "airliner with 2 engines" and
//      "regional turboprop" next to the types; those are left out as "not a
//      type", and a library entry is always something a traveller could have
//      flown.
//
// What the rule reads on an airline:
//
//   1. A description that says the carrier carries passengers settles it. The
//      library is for flights already flown, so a carrier that has carried
//      passengers stays listed whatever it is called today and whatever the
//      curated list says about its code.
//   2. A canonical name that says cargo, helicopter or private is hard.
//   3. The curated list in scripts/lib/cargo.mjs comes next, and a code the
//      active registry lists as an observed passenger carrier overrides it.
//   4. Then what the item is an instance of, and what Wikidata's description
//      says it is. An alias is read only when the item has no description.
//
// The rule never decides whether an operator is trading, and it never decides
// what a traveller has collected: it decides what the library lists. A
// dissolved carrier stays listed, with its date, so an old leg still resolves.
//
// Ancestor lineage is read one step at a time and only against the rule's own
// verdict. Wikidata files civil types under military ancestors (the Dash 8,
// the EMB 110, the Twin Otter, the Nomad and the Beech 18 all inherit an
// airlifter or a cargo ancestor), so a label test on the parent would empty
// the library of types a traveller has actually flown. A parent the rule
// itself excluded as military on the parent's own statements is a different
// statement, and passenger evidence still overrides it.

export const PASSENGER_RULE_VERSION = '2026.12.15';

/** The kinds an aircraft exclusion can carry, in the order the first hit wins. */
export const AIRCRAFT_EXCLUSION_KINDS = Object.freeze(['not-a-type', 'not-built', 'private', 'freighter', 'military', 'special-purpose']);
/** The kinds an airline exclusion can carry, in the order the first hit wins. */
export const AIRLINE_EXCLUSION_KINDS = Object.freeze(['cargo', 'non-airline', 'helicopter', 'private']);

/** Soft aircraft signals, strongest first. */
export const AIRCRAFT_SOFT_ORDER = Object.freeze(['class', 'use', 'operator', 'description', 'alias', 'lineage']);
/** Soft airline signals, strongest first. */
export const AIRLINE_SOFT_ORDER = Object.freeze(['class', 'description', 'alias']);

/**
 * The signals that speak for the type itself. A type excluded as military on
 * one of these is what the lineage signal reads; an operator is left out,
 * because who flies an airframe says nothing about what its derivatives are.
 */
export const TYPE_LEVEL_SIGNALS = Object.freeze(['name', 'designator', 'class', 'use', 'description', 'lineage']);

// ---------------------------------------------------------------- aircraft

// "prototype aircraft model" is deliberately absent: Wikidata files real
// airliners under it, and a type that had a prototype is not a type nobody
// flew.
const NOT_BUILT = /proposed aircraft|proposed entity|abandoned project|never built|unbuilt|\bproject\b|\bprogram\b|\bconcept\b/i;

const PRIVATE_NAME = /\bbusiness jet\b|\bBBJ\b|\bVIP\b|executive jet|corporate jet/i;
const PRIVATE_CLASS = /business jet|executive jet|private jet|corporate jet|vip aircraft/i;
const PRIVATE_USE = /executive transport|business aviation|private aviation|business jet/i;

// No leading word boundary before the conversion suffixes: "737-800BCF" and
// "747-8BDSF" are freighter variants of a passenger airframe.
const FREIGHT_WORD = /freighter|cargo|freight|BCF|BDSF|LWF/i;
const FREIGHT_DESIGNATOR = /(?:-\d{1,3}|\b\d{3})F\b/i;
const FREIGHT_CLASS = /cargo aircraft|mail plane|freighter|freight transport/i;
const CARGO_USE = /air cargo|cargo aircraft|freight transport|cargo transport|mail plane/i;

const MILITARY_WORDS = /\bAEW\b|\bAWACS\b|\bMRTT\b|stratotanker|stratolifter|skytrooper|skytrain|flying classroom|maritime patrol|reconnaissance|early warning|constant phoenix|looking glass|sentinel|sentry|joint stars|rivet|cobra ball|silk purse|nightwatch|scope light|cover all|electric goon|missionmaster|searchmaster|navigator|kansan|voyager/i;
// Only the designator families that are military in every use. The bare
// letters A, B, P and F are left out on purpose: Fairchild F-27 and Avia B-156
// are civil airliners whose designators look military.
const MILITARY_DESIGNATOR = /(?:^|[\s(])((?:KC|RC|EC|WC|OC|TC|VC|AC|HC|JC|MC|LC|SC|XC|YC|NC|UV|CC|CP|VP|WP|UP|TP|NP|RP|YP|C|E)-\d{1,3}[A-Z]?)(?=[\s)]|$)/;
const MILITARY_CLASS = /military|tanker|trainer|reconnaissance|early warning|airlifter|patrol|bomber|fighter|maritime|navy|air force|army|coast guard|warplane|combat|electronic warfare|search and rescue/i;
const MILITARY_USE = /airlift|maritime patrol|military aviation|electronic intelligence|aerial refuelling|aerial reconnaissance|airborne early warning|night bomber|flight training|air navigation training|search and rescue|command post|anti-submarine|communications intelligence|torpedo bomber|clandestine|military transport|electronic warfare|trainer|airstrike|air gunnery|navigation aid calibration|photographic reconnaissance|command, control|signals intelligence|tactical airlift|medium bomber|anti-surface|surveillance aircraft|fisheries management/i;
// "Air service" counts only when an armed force is named before it: Air
// Service Nantes and Ryan Air Services are airlines. The German and the
// Spanish armed forces are named in their own language.
const MILITARY_OPERATOR = /air (?:and space )?force|airforce|navy|army|marines|marine corps|coast guard|military|defen[cs]e|air corps|air national guard|squadron|wing|command|armed forces|(?:army|navy|royal|united states|u\.s\.)\s+air service|imperial german air service|naval|luftwaffe/i;

// A use statement that says the type carries passengers.
const PASSENGER_USE = /\bairliners?\b|passenger airline service|passenger transport|scheduled air transport|commercial air service|regional commercial aviation|civil aviation|passenger flight/i;
// A use statement that says the type is flown commercially. A freighter is
// flown commercially too, so this is the weaker of the two.
const COMMERCIAL_USE = /commercial aviation|air transport|public transport|transport aircraft/i;

// A variant built for a task no traveller is carried on: an air ambulance, a
// calibration or test aircraft, a firefighting conversion. These are types of
// airliner in Wikidata's filing and are not passenger aircraft.
const SPECIAL_USE = /air medical services|medical evacuation|air ambulance|calibration|aerial survey|remote sensing|fire-?fighting|surveillance/i;
// A name that says the type fights fires. "Tanker" alone is left out: it is
// also a fuel bowser, and the DC-10 Air Tanker is the one airliner type
// Wikidata files under that name.
const SPECIAL_NAME = /\bair tanker\b/i;

// The clause of a description that says who uses the type, and an armed force
// named in it. "three-engined jet airliner used by the RAF" is the RAF's
// TriStar, whatever else the sentence calls it; "oversized cargo plane used by
// Airbus" names a manufacturer and is left alone.
const NAMED_USER = /\b(?:used by|in service (?:with|of)|operated by|flown by)\b[^.;]*/i;
const ARMED_FORCE = /\b(?:[A-Z][\w.'’-]*\s+){0,3}(?:Air Forces?|Navy|Army|Marines|Air Corps|Armed Forces|Defen[cs]e Forces?|Special Operations Command)\b|\bRAF\b/;

// A Wikidata description is one human-written sentence, and it is read from
// the left: the first role word is what the sentence says the type is.
// "freighter version of the A300-600R airliner" is a freighter, and "airliner
// and executive transport aircraft" is an airliner. "commercial" is not a
// passenger word — the L-100 Hercules is a commercial transport and carries
// freight — and "prototype" is not a not-built word: Wikidata writes it on
// production variants such as the Britannia Mk.1 and the ATR 42-200.
// "Twin-engine freighter and airliner" says the type is both, and a type that
// is also an airliner is one a traveller can have flown. "Wide-body cargo
// airliner" does not: there the airliner is the noun the cargo describes.
const CIVIL_CONJUNCTION = /\band\s+(?:an?\s+)?(?:airliners?|passenger|commuter)\b/i;
const NOT_BUILT_DESCRIPTION = /\bproposed\b|\bplanned\b|never (?:built|produced|flown)|unbuilt|abandoned|cancelled|canceled|\bproject\b|\bdesign study\b|\bconcept\b/i;
const DESCRIPTION_ROLE = /\b(?:(?<civil>airliners?|passenger|commuter)\b|(?<private>executive|business jets?|corporate jets?|private jets?|vip)\b|(?<freighter>freighters?|cargo|mail ?planes?)\b|(?<military>airlifters?|maritime patrol|reconnaissance|tankers?|trainers?|bombers?|military|airborne early warning|early warning|electronic warfare|electronic reconnaissance|command post|search and rescue|fighters?|warplanes?|patrol)\b|(?<special>air ambulances?|medical|experimental|calibration|special test|test ?beds?|fire-?fight(?:ing|ers?)|aerial survey|survey|remote sensing|research aircraft)\b)/i;

/**
 * Civil types whose designator looks military. Each line is a Wikidata item
 * that the designator test would otherwise drop, with what it actually is.
 * A civil type that also has a military item of its own is not listed here:
 * the military item is the one that is left out.
 */
export const CIVIL_DESIGNATOR_EXCEPTIONS = Object.freeze({
  Q6666560: ['C-2 Air Yacht', 'Loening Air Yacht, a civil amphibious airliner'],
  Q125940178: ['C-2C Air Yacht', 'Loening Air Yacht, a civil amphibious airliner'],
  Q125940225: ['C-2H Air Yacht', 'Loening Air Yacht, a civil amphibious airliner'],
  Q106340269: ['C-4 Argonaut', 'Canadair Argonaut, a civil airliner; Wikidata has no separate civil item'],
  Q51077647: ['Aero C-3', 'a civil airliner by Aero Vodochody; C-3 is the maker\'s own cabin designation'],
  Q929769: ['Irkut MC-21', 'a twin-engine short- to mid-range Russian jet airliner'],
});

// A class of aircraft, as Wikidata files one: an item that is an instance of
// "aircraft functional class", "aircraft function-power class" and the like.
const ABSTRACT_CLASS = /^aircraft [\w -]*class$/i;

/**
 * Classes of airliner that Wikidata carries in the type tree without an
 * instance-of statement. They are named here so the library does not publish a
 * class as a type. The list is short because it is the exception, and every
 * entry is published with the library as a "not a type" exclusion.
 */
export const UNTYPED_CLASSES = Object.freeze({
  Q18379889: 'narrow-body quadjet airliner',
  Q18379985: 'narrow-body trijet airliner',
  Q18380517: 'mainline turboprop airliner',
  Q18380528: 'mainline airliner',
  Q18380558: 'regional turboprop',
  Q1940431: 'medium-range airliner',
});

/**
 * Types whose Wikidata description the rule does not read. Each line is a
 * Wikidata item, and why it is listed anyway.
 */
export const CIVIL_DESCRIPTION_EXCEPTIONS = Object.freeze({
  Q662591: ['Lisunov Li-2', 'the Soviet licence-built DC-3: its civil designation PS-84 is an alias of this item, and Aeroflot, LOT Polish Airlines and Malév Hungarian Airlines are filed as its operators, while the description calls the whole item an airlifter'],
});

/**
 * What a Wikidata description says a type is: `{ kind, phrase, civil }`.
 * `kind` is an exclusion kind or null, `phrase` is the words that decided it,
 * and `civil` is true when the sentence's first role word says the type
 * carries passengers. A sentence that says the type was proposed or is a
 * project is read as not built wherever that word stands, and that verdict is
 * final: nobody has flown a type that was never built. A sentence that names
 * an armed force as the type's user is read as military.
 */
export function aircraftDescription(description) {
  const text = String(description || '');
  const notBuilt = NOT_BUILT_DESCRIPTION.exec(text);
  if (notBuilt) return { kind: 'not-built', phrase: notBuilt[0], civil: false, hard: true };
  const user = NAMED_USER.exec(text);
  if (user && ARMED_FORCE.test(user[0])) return { kind: 'military', phrase: user[0].trim(), civil: false, hard: false };
  const role = DESCRIPTION_ROLE.exec(text);
  if (role?.groups.civil) return { kind: null, phrase: role[0], civil: true, hard: false };
  const conjunction = CIVIL_CONJUNCTION.exec(text);
  if (conjunction) return { kind: null, phrase: conjunction[0], civil: true, hard: false };
  if (!role) return { kind: null, phrase: null, civil: false, hard: false };
  for (const kind of [['private', 'private'], ['freighter', 'freighter'], ['military', 'military'], ['special', 'special-purpose']]) {
    if (role.groups[kind[0]]) return { kind: kind[1], phrase: role[0], civil: false, hard: false };
  }
  return { kind: null, phrase: null, civil: false, hard: false };
}

/**
 * Every signal the rule can read on an aircraft type, with whether it is hard
 * (a canonical name, a designator or a type nobody built: nothing overrides
 * it) or soft (a class, a use, an operator, a description, an alias or a
 * parent: passenger evidence overrides it).
 *
 * An alias carries no military signal. Wikidata lists the military
 * designation of a civil type among its aliases — CC-138 for the Twin Otter,
 * EC-95 for the Bandeirante, SC-7 for the Skyvan — and that says a military
 * also flies the type, not that the type is military.
 */
export function aircraftSignals(entry, { airlineNames = new Set() } = {}) {
  const name = String(entry.names?.en || entry.name || '');
  const aliasText = [...(entry.aliases?.en || []), ...(entry.aliases?.zh || [])].join(' ');
  const classes = entry.classes || [];
  const uses = entry.uses || [];
  const operators = entry.operators || [];
  const signals = [];
  const add = (kind, via, reason, hard) => {
    if (reason) signals.push({ kind, via, reason, hard: Boolean(hard) });
  };

  // A class of airliner is not a type, whatever else is said about it.
  if (classes.length && classes.every(label => ABSTRACT_CLASS.test(label))) {
    add('not-a-type', 'class', classes.join(', '), true);
  } else if (UNTYPED_CLASSES[entry.id]) {
    add('not-a-type', 'class', `untyped class of airliner: ${UNTYPED_CLASSES[entry.id]}`, true);
  }

  // The canonical name, and nothing else, carries a hard signal.
  const privateName = PRIVATE_NAME.exec(name);
  add('private', 'name', privateName?.[0], true);
  const freightWord = FREIGHT_WORD.exec(name);
  add('freighter', 'name', freightWord?.[0], true);
  const freightDesignator = FREIGHT_DESIGNATOR.exec(name);
  add('freighter', 'designator', freightDesignator?.[0], true);
  const militaryWord = MILITARY_WORDS.exec(name);
  add('military', 'name', militaryWord?.[0], true);
  const specialName = SPECIAL_NAME.exec(name);
  add('special-purpose', 'name', specialName?.[0], true);
  if (!CIVIL_DESIGNATOR_EXCEPTIONS[entry.id]) {
    const designator = MILITARY_DESIGNATOR.exec(name);
    add('military', 'designator', designator?.[1], true);
  }

  add('not-built', 'class', classes.find(label => NOT_BUILT.test(label)), true);
  add('private', 'class', classes.find(label => PRIVATE_CLASS.test(label)), false);
  add('freighter', 'class', classes.find(label => FREIGHT_CLASS.test(label)), false);
  add('military', 'class', classes.find(label => MILITARY_CLASS.test(label)), false);

  add('private', 'use', uses.find(label => PRIVATE_USE.test(label)), false);
  add('freighter', 'use', uses.find(label => CARGO_USE.test(label)), false);
  add('military', 'use', uses.find(label => MILITARY_USE.test(label)), false);
  add('special-purpose', 'use', uses.find(label => SPECIAL_USE.test(label)), false);

  // An operator the library lists as a passenger airline is not a military
  // operator, whatever its name contains: Germanwings, ANA Wings and Aurigny
  // Air Services are airlines.
  const isCivil = label => airlineNames.has(String(label).toLowerCase());
  add('military', 'operator', operators.find(label => !isCivil(label) && MILITARY_OPERATOR.test(label)), false);

  const described = CIVIL_DESCRIPTION_EXCEPTIONS[entry.id]
    ? { kind: null, phrase: null, civil: false, hard: false }
    : aircraftDescription(entry.description);
  add(described.kind, 'description', described.phrase, described.hard);

  // An alias is a second name, never a first statement about what a type is.
  const aliasPrivate = PRIVATE_NAME.exec(aliasText);
  add('private', 'alias', aliasPrivate?.[0], false);
  const aliasFreight = FREIGHT_WORD.exec(aliasText);
  add('freighter', 'alias', aliasFreight?.[0], false);
  const aliasFreightDesignator = FREIGHT_DESIGNATOR.exec(aliasText);
  add('freighter', 'alias', aliasFreightDesignator?.[0], false);

  return signals;
}

/**
 * The lineage signal: the type's direct parent is an item the rule excluded
 * as military on the parent's own statements. `militaryParents` maps a parent
 * QID to the parent's name.
 */
export function aircraftLineageSignal(entry, militaryParents) {
  if (!militaryParents || !militaryParents.size) return null;
  for (const parentId of entry.parentIds || []) {
    const parent = militaryParents.get(parentId);
    if (parent) return { kind: 'military', via: 'lineage', reason: parent, hard: false };
  }
  return null;
}

/**
 * What Wikidata states about the role of a type: a passenger use, a commercial
 * use, an airline that operates it, a description that calls it an airliner, a
 * private use, a cargo use, a military use or operator. `airlineNames` is the
 * set of lower-cased names and aliases of the airlines the library lists.
 */
export function aircraftRole(entry, airlineNames = new Set()) {
  const uses = entry.uses || [];
  const operators = entry.operators || [];
  const civilOperators = operators.filter(label => airlineNames.has(String(label).toLowerCase()));
  return {
    passengerUse: uses.find(label => PASSENGER_USE.test(label)) || null,
    commercialUse: uses.find(label => COMMERCIAL_USE.test(label)) || null,
    civilOperators,
    civilDescription: aircraftDescription(entry.description).civil,
    militaryOperators: operators.filter(label => !airlineNames.has(String(label).toLowerCase()) && MILITARY_OPERATOR.test(label)),
    privateUse: uses.find(label => PRIVATE_USE.test(label)) || null,
    cargoUse: uses.find(label => CARGO_USE.test(label)) || null,
    militaryUse: uses.filter(label => MILITARY_USE.test(label)),
  };
}

function rank(signals, kinds, softOrder) {
  const order = kind => kinds.indexOf(kind);
  const soft = via => {
    const index = softOrder.indexOf(via);
    return index === -1 ? softOrder.length : index;
  };
  return [...signals].sort((a, b) => order(a.kind) - order(b.kind) || Number(b.hard) - Number(a.hard) || soft(a.via) - soft(b.via));
}

/**
 * Why a type is not part of the passenger library, or null when it is.
 * `entry` is `{ id, names, aliases, classes, parentIds, uses, operators,
 * description }`. `context` is `{ airlineNames, militaryParents }`: the
 * lower-cased names of the airlines the library lists, and the parent QIDs
 * the rule excluded as military.
 */
export function aircraftExclusion(entry, context = {}) {
  const signals = aircraftSignals(entry, { airlineNames: context.airlineNames });
  const lineage = aircraftLineageSignal(entry, context.militaryParents);
  if (lineage) signals.push(lineage);
  if (!signals.length) return null;
  const ranked = rank(signals, AIRCRAFT_EXCLUSION_KINDS, AIRCRAFT_SOFT_ORDER);
  const hard = ranked.find(signal => signal.hard);
  if (hard) return { kind: hard.kind, via: hard.via, reason: hard.reason };
  const role = aircraftRole(entry, context.airlineNames);
  if (role.passengerUse || role.civilDescription) return null;
  const described = ranked.some(signal => signal.via === 'description');
  if (!described && (role.commercialUse || role.civilOperators.length)) return null;
  const soft = ranked[0];
  return { kind: soft.kind, via: soft.via, reason: soft.reason };
}

// ----------------------------------------------------------------- airlines

/** Operators that fly private or business jets and no airline service. */
export const PRIVATE_AVIATION = Object.freeze({
  '1I': ['NetJets', 'fractional-ownership private jet programme'],
  '7Z': ['Ameristar Jet Charter', 'on-demand jet charter'],
  KH: ['Trans Executive Airlines', 'on-demand air taxi'],
  LX: ['Swiss Private Aviation', 'private aviation'],
  Y0: ['Yellow Air Taxi', 'air taxi'],
});

// The English patterns stop short of "express" and the Chinese ones short of
// 快运: 联合航空快运 and 维珍快运 both carry passengers. "Air taxi" is left out
// of the name test: Maldivian Air Taxi carries passengers on seaplanes.
const CARGO_NAME = /cargo|freight|logistic|courier|parcel|air freight/i;
const CARGO_NAME_ZH = /货运|貨運|物流|邮政|郵政/;
const HELICOPTER_NAME = /helicopter|helikopter|heli ?jet|heli air|直升机|直升機/i;
const PRIVATE_NAME_AIRLINE = /private aviation|private jets?|net ?jets|fractional ownership|business jets?/i;
const CARGO_CLASS = /cargo airline|freight airline/i;
const HELICOPTER_CLASS = /helicopter airline/i;

// A description that says the carrier carries passengers. "Italian cargo and
// former passenger airline" and "Canadian passenger and cargo charter airline"
// both say it; "airfreight flag carrier" does not.
const PASSENGER_WORD = /\bpassengers?\b/i;

// An airline description is read from the left, like an aircraft description:
// the first role word is what the sentence says the carrier is. "private"
// alone is not a role word: "privately owned airline" is an airline.
const AIRLINE_DESCRIPTION_ROLE = /\b(?:(?<cargo>cargo|freight|airfreight|logistics?|courier|parcel|mail|postal)\b|(?<helicopter>helicopters?)\b|(?<private>business jets?|air taxis?|private jets?|fractional ownership|net ?jets))\b/i;

/** What a Wikidata description says an airline is: `{ kind, phrase }`. */
export function airlineDescription(description) {
  const text = String(description || '');
  const role = AIRLINE_DESCRIPTION_ROLE.exec(text);
  if (!role) return { kind: null, phrase: null };
  for (const kind of ['cargo', 'helicopter', 'private']) {
    if (role.groups[kind]) return { kind, phrase: role[0] };
  }
  return { kind: null, phrase: null };
}

/** Whether a Wikidata description says the carrier carries passengers. */
export function airlineCarriesPassengers(description) {
  return PASSENGER_WORD.test(String(description || ''));
}

/** The IATA designators of an airline entry, however the caller spelled them. */
export function airlineCodes(entry) {
  const values = Array.isArray(entry.iata) ? entry.iata : [entry.code ?? entry.iata];
  return [...new Set(values.map(value => String(value || '').toUpperCase()).filter(Boolean))];
}

/**
 * Every signal the rule can read on an airline, with whether it is hard (a
 * canonical name: nothing overrides it) or soft (a class or a description).
 *
 * An alias is read only when the item carries no description at all. An
 * airline's aliases routinely name its cargo division — Air France Cargo,
 * Asiana Cargo, ATA Cargo, Martinair Cargo — and an alias that says cargo
 * cannot be told apart from a former name, so when Wikidata says what the
 * airline is, the alias is not consulted.
 */
export function airlineSignals(entry) {
  const name = String(entry.names?.en || entry.name || '');
  const zh = String(entry.names?.zh || '');
  const classes = entry.classes || [];
  const signals = [];
  const add = (kind, via, reason, hard) => {
    if (reason) signals.push({ kind, via, reason, hard: Boolean(hard) });
  };

  const cargoName = CARGO_NAME.exec(name) || CARGO_NAME_ZH.exec(zh);
  add('cargo', 'name', cargoName?.[0], true);
  const helicopterName = HELICOPTER_NAME.exec(name) || HELICOPTER_NAME.exec(zh);
  add('helicopter', 'name', helicopterName?.[0], true);
  const privateName = PRIVATE_NAME_AIRLINE.exec(name) || PRIVATE_NAME_AIRLINE.exec(zh);
  add('private', 'name', privateName?.[0], true);

  add('cargo', 'class', classes.find(label => CARGO_CLASS.test(label)), false);
  add('helicopter', 'class', classes.find(label => HELICOPTER_CLASS.test(label)), false);

  if (entry.description) {
    const described = airlineDescription(entry.description);
    add(described.kind, 'description', described.phrase, false);
    return signals;
  }

  const aliasText = [...(entry.aliases?.en || []), ...(entry.aliases?.zh || [])].join(' ');
  const aliasCargo = CARGO_NAME.exec(aliasText) || CARGO_NAME_ZH.exec(aliasText);
  add('cargo', 'alias', aliasCargo?.[0], false);
  const aliasHelicopter = HELICOPTER_NAME.exec(aliasText);
  add('helicopter', 'alias', aliasHelicopter?.[0], false);
  const aliasPrivate = PRIVATE_NAME_AIRLINE.exec(aliasText);
  add('private', 'alias', aliasPrivate?.[0], false);

  return signals;
}

/**
 * Why an airline is not part of the passenger library, or null when it is.
 * `entry` is `{ iata, names, aliases, classes, description }`; `curated` is
 * the existing cargo and non-airline table (`scripts/lib/cargo.mjs`), passed
 * in so this module stays free of I/O. `evidence` is the set of codes the
 * active registry lists as observed passenger carriers: a code in it is never
 * excluded by the curated list, and the build decides when a code applies to
 * an item.
 */
export function airlineExclusion(entry, { curated = null, evidence = new Set() } = {}) {
  const codes = airlineCodes(entry);
  const name = String(entry.names?.en || entry.name || '');
  const lower = name.toLowerCase();

  if (airlineCarriesPassengers(entry.description)) return null;

  const signals = airlineSignals(entry);
  const ranked = rank(signals, AIRLINE_EXCLUSION_KINDS, AIRLINE_SOFT_ORDER);
  const hard = ranked.find(signal => signal.hard);
  if (hard) return { kind: hard.kind, via: hard.via, reason: hard.reason };

  if (curated) {
    for (const code of codes) {
      const hit = curated.exclusionFor(code, name, evidence);
      if (!hit) continue;
      return { kind: hit.kind, via: 'curated', reason: hit.reason };
    }
  }

  for (const code of codes) {
    if (evidence.has(code)) continue;
    const line = PRIVATE_AVIATION[code];
    if (line && line[0].toLowerCase() === lower) {
      return { kind: 'private', via: 'curated', reason: line[1] };
    }
  }

  if (!signals.length) return null;
  const soft = ranked[0];
  return { kind: soft.kind, via: soft.via, reason: soft.reason };
}
