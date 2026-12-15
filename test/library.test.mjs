import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import * as curated from '../scripts/lib/cargo.mjs';
import { cadenceDays } from '../scripts/lib/coverage.mjs';
import { canonicalJson, sha256 } from '../scripts/lib/entities.mjs';
import {
  LIBRARY_FORMAT,
  assignDesignators,
  buildAircraftItems,
  buildAirlineItems,
  designatorCandidates,
  registryCoverage,
  sharedNames,
} from '../scripts/lib/library.mjs';
import {
  AIRCRAFT_EXCLUSION_KINDS,
  AIRLINE_EXCLUSION_KINDS,
  PASSENGER_RULE_VERSION,
  aircraftExclusion,
  airlineExclusion,
} from '../scripts/lib/passenger.mjs';
import { build, verify } from '../scripts/library.mjs';

const manifest = JSON.parse(await readFile('data/sources/library.json', 'utf8'));
const packText = await readFile('data/library/passenger-library.json', 'utf8');
const pack = JSON.parse(packText);
const raw = {};
for (const result of manifest.results) raw[result.name] = JSON.parse(await readFile(result.path, 'utf8'));
const aircraftItems = buildAircraftItems(raw);
const { items: airlineItems, dropped } = buildAirlineItems(raw);
const aircraftRegistry = JSON.parse(await readFile('data/registry/aircraft.json', 'utf8'));

const literal = (value, lang) => (lang ? { type: 'literal', value, 'xml:lang': lang } : { type: 'literal', value });
const uri = qid => ({ type: 'uri', value: `http://www.wikidata.org/entity/${qid}` });
const result = (...bindings) => ({ results: { bindings } });
const type = (name, extra = {}) => ({ id: 'Q1', names: { en: name }, ...extra });
const qidOf = row => row.item.value.slice(row.item.value.lastIndexOf('/') + 1);

// ---------------------------------------------------------------- the rule

test('an aircraft type is left out with the signal that says what it is', () => {
  assert.deepEqual(aircraftExclusion(type('Boeing 747-8F')), { kind: 'freighter', via: 'designator', reason: '-8F' });
  assert.deepEqual(aircraftExclusion(type('Lockheed C-130 Hercules')), { kind: 'military', via: 'designator', reason: 'C-130' });
  assert.deepEqual(aircraftExclusion(type('Gulfstream G650', { classes: ['business jet'] })), { kind: 'private', via: 'class', reason: 'business jet' });
  assert.deepEqual(aircraftExclusion(type('Zero Emission Hyper Sonic Transport', { classes: ['proposed aircraft'] })), { kind: 'not-built', via: 'class', reason: 'proposed aircraft' });
  assert.deepEqual(aircraftExclusion(type('regional turboprop', { classes: ['aircraft functional class'] })), { kind: 'not-a-type', via: 'class', reason: 'aircraft functional class' });
  assert.deepEqual(aircraftExclusion(type('Airbus A321 MPA', { uses: ['air ambulance'] })), { kind: 'special-purpose', via: 'use', reason: 'air ambulance' });
  assert.deepEqual(aircraftExclusion(type('L-100', { uses: ['air cargo'] })), { kind: 'freighter', via: 'use', reason: 'air cargo' });
  assert.equal(aircraftExclusion(type('Tupolev Tu-104', { uses: ['airliner'] })), null);
});

test('a canonical name, a designator and a type nobody built are hard: passenger evidence cannot overturn them', () => {
  assert.deepEqual(
    aircraftExclusion(type('Boeing 737-800BCF', { uses: ['airliner'], description: 'passenger airliner' })),
    { kind: 'freighter', via: 'name', reason: 'BCF' },
  );
  assert.deepEqual(
    aircraftExclusion(type('X', { description: 'proposed supersonic airliner', uses: ['airliner'] })),
    { kind: 'not-built', via: 'description', reason: 'proposed' },
  );
  // A soft signal is overturned by a statement that the type carries passengers.
  assert.equal(aircraftExclusion(type('Dash 8', { classes: ['military transport aircraft'], uses: ['airliner'] })), null);
  // A commercial use or a civil operator does not overturn what the description says the type is.
  assert.deepEqual(
    aircraftExclusion(type('L-100', { description: 'cargo transport aircraft', uses: ['commercial aviation'], operators: ['Lufthansa'] }), { airlineNames: new Set(['lufthansa']) }),
    { kind: 'freighter', via: 'description', reason: 'cargo' },
  );
});

test('a civil designator, a military alias and a listed airline as operator are not military signals', () => {
  assert.equal(aircraftExclusion({ id: 'Q929769', names: { en: 'Irkut MC-21' } }), null);
  assert.equal(aircraftExclusion(type('DHC-6 Twin Otter', { aliases: { en: ['CC-138'] } })), null);
  assert.equal(aircraftExclusion(type('Fairchild F-27')), null);
  assert.equal(aircraftExclusion(type('X', { operators: ['Germanwings'] }), { airlineNames: new Set(['germanwings']) }), null);
  assert.deepEqual(aircraftExclusion(type('X', { operators: ['Royal Air Force'] })), { kind: 'military', via: 'operator', reason: 'Royal Air Force' });
  // A description that names an armed force as the user says whose aircraft the item is.
  assert.deepEqual(
    aircraftExclusion(type('TriStar', { description: 'three-engined jet airliner used by the RAF' })),
    { kind: 'military', via: 'description', reason: 'used by the RAF' },
  );
});

test('a parent the rule excluded as military passes its verdict on, and passenger evidence still wins', () => {
  const militaryParents = new Map([['Q9', 'Parent']]);
  assert.deepEqual(aircraftExclusion(type('X', { parentIds: ['Q9'] }), { militaryParents }), { kind: 'military', via: 'lineage', reason: 'Parent' });
  assert.equal(aircraftExclusion(type('X', { parentIds: ['Q9'], uses: ['airliner'] }), { militaryParents }), null);
});

test('an airline is left out for cargo, helicopter or private aviation, with the signal', () => {
  assert.deepEqual(airlineExclusion({ iata: ['XX'], names: { en: 'Foo Cargo' } }), { kind: 'cargo', via: 'name', reason: 'Cargo' });
  assert.deepEqual(airlineExclusion({ iata: ['XX'], names: { en: 'Foo', zh: '测试货运航空' } }), { kind: 'cargo', via: 'name', reason: '货运' });
  assert.deepEqual(airlineExclusion({ iata: ['UH'], names: { en: 'Bristow Helicopters' } }), { kind: 'helicopter', via: 'name', reason: 'Helicopter' });
  assert.deepEqual(airlineExclusion({ iata: ['1I'], names: { en: 'NetJets' } }, { curated }), { kind: 'private', via: 'name', reason: 'NetJets' });
  assert.deepEqual(airlineExclusion({ iata: ['5X'], names: { en: 'UPS Airlines' } }, { curated }), { kind: 'cargo', via: 'curated', reason: 'integrator cargo fleet' });
  assert.deepEqual(airlineExclusion({ iata: ['XX'], names: { en: 'Foo' }, classes: ['cargo airline'] }), { kind: 'cargo', via: 'class', reason: 'cargo airline' });
  assert.deepEqual(airlineExclusion({ iata: ['XX'], names: { en: 'Foo' }, description: 'operator of business jets' }), { kind: 'private', via: 'description', reason: 'business jets' });
  // Nothing is inferred from a vague word: an air taxi and an express carrier carry passengers.
  assert.equal(airlineExclusion({ iata: ['MV'], names: { en: 'Maldivian Air Taxi' } }), null);
});

test('a description that says the carrier carried passengers overrides its name and the curated list', () => {
  assert.equal(airlineExclusion({ iata: ['M4'], names: { en: 'Poste Air Cargo' }, description: 'Italian cargo and former passenger airline' }, { curated }), null);
  // Registry evidence overrides the curated list as well.
  assert.equal(airlineExclusion({ iata: ['5X'], names: { en: 'UPS Airlines' } }, { curated, evidence: new Set(['5X']) }), null);
  // A curated line names its operator, so another airline under the same code is not left out by it.
  assert.equal(airlineExclusion({ iata: ['D5'], names: { en: 'Dauair' } }, { curated }), null);
  assert.deepEqual(
    airlineExclusion({ iata: ['D5'], names: { en: 'DHL Aero Expreso' } }, { curated }),
    { kind: 'cargo', via: 'curated', reason: 'DHL cargo subsidiary the mirror files as a plain airline' },
  );
});

test('an alias is read only when the item carries no description', () => {
  const entry = { iata: ['AF'], names: { en: 'Air France' }, aliases: { en: ['Air France Cargo'] } };
  assert.deepEqual(airlineExclusion(entry), { kind: 'cargo', via: 'alias', reason: 'Cargo' });
  assert.equal(airlineExclusion({ ...entry, description: 'flag carrier of France' }), null);
});

// --------------------------------------------------------------- the build

test('an airline with only a language-independent label keeps its name, and one with no IATA designator is out of scope', () => {
  const { items, dropped } = buildAirlineItems({
    airlines: result(
      { item: uri('Q1'), iata: literal('KE'), en: literal('Korean Air', 'mul') },
      { item: uri('Q1'), iata: literal('KE'), en: literal('Korean Air', 'mul'), zh: literal('大韩航空', 'zh-hans') },
      { item: uri('Q2'), iata: literal('KE'), en: literal('Korean Air Lines', 'en') },
      { item: uri('Q3'), iata: literal('XX-1'), en: literal('No Designator', 'en') },
      { item: uri('Q4'), iata: literal('AB'), en: literal('Foo', 'en') },
      { item: uri('Q4'), iata: literal('AB'), en: literal('Foo mul', 'mul') },
    ),
    'airline-aliases': result({ item: uri('Q1'), alias: literal('KAL'), lang: literal('en') }),
    'airline-classes': result({ item: uri('Q1'), classLabel: literal('airline') }),
    'airline-status': result({ item: uri('Q1'), dissolved: literal('2020-01-01T00:00:00Z') }),
    'airline-descriptions': result({ item: uri('Q1'), desc: literal('flag-carrier airline of South Korea') }),
  });
  assert.deepEqual([...items.keys()], ['Q1', 'Q2', 'Q4']);
  assert.deepEqual(items.get('Q1'), {
    id: 'Q1',
    iata: ['KE'],
    icao: [],
    names: { en: 'Korean Air', zh: '大韩航空' },
    aliases: { en: ['KAL'], zh: [] },
    countries: [],
    classes: ['airline'],
    dissolved: '2020-01-01',
    description: 'flag-carrier airline of South Korea',
  });
  // The English label wins over the language-independent one.
  assert.equal(items.get('Q4').names.en, 'Foo');
  assert.deepEqual(dropped, [{ id: 'Q3', name: 'No Designator', reason: 'no valid IATA designator' }]);
});

test('an aircraft type with only a language-independent label is built, and the scope query decides what exists', () => {
  const items = buildAircraftItems({
    'aircraft-airliners': result(
      { item: uri('Q10'), en: literal('Airbus A380', 'en') },
      { item: uri('Q10'), en: literal('Airbus A380f', 'mul') },
      { item: uri('Q11'), en: literal('Avro RJ100', 'mul') },
    ),
    'aircraft-airliner-labels-zh': result({ item: uri('Q10'), zh: literal('空客A380', 'zh-hans') }, { item: uri('Q12'), zh: literal('不在范围内', 'zh') }),
    'aircraft-airliner-makers': result({ item: uri('Q10'), makerLabel: literal('Airbus') }),
    'aircraft-airliner-classes': result(
      { item: uri('Q10'), prop: literal('http://www.wikidata.org/prop/direct/P31'), class: uri('Q15056995'), classLabel: literal('aircraft model') },
      { item: uri('Q10'), prop: literal('http://www.wikidata.org/prop/direct/P279'), class: uri('Q20'), classLabel: literal('wide-body airliner') },
    ),
    'aircraft-airliner-aliases': result(
      { item: uri('Q10'), alias: literal('A380'), lang: literal('zh') },
      { item: uri('Q10'), alias: literal('Airbus A380-800'), lang: literal('en') },
    ),
    'aircraft-airliner-roles': result(
      { item: uri('Q10'), prop: literal('http://www.wikidata.org/prop/direct/P366'), valueLabel: literal('airliner') },
      { item: uri('Q10'), prop: literal('http://www.wikidata.org/prop/direct/P137'), valueLabel: literal('Lufthansa') },
    ),
    'aircraft-airliner-descriptions': result({ item: uri('Q10'), desc: literal('wide-body airliner') }),
  });
  // Q12 is named by a query that is not the scope query, so it is not in the library.
  assert.deepEqual([...items.keys()], ['Q10', 'Q11']);
  assert.deepEqual(items.get('Q10'), {
    id: 'Q10',
    names: { en: 'Airbus A380', zh: '空客A380' },
    aliases: { en: ['Airbus A380-800'], zh: ['A380'] },
    makers: ['Airbus'],
    classes: ['aircraft model'],
    parents: ['wide-body airliner'],
    parentIds: ['Q20'],
    uses: ['airliner'],
    operators: ['Lufthansa'],
    description: 'wide-body airliner',
  });
  assert.equal(items.get('Q11').names.en, 'Avro RJ100');
});

test('a designator is published only when the registry knows it and exactly one listed type claims it', () => {
  const assigned = assignDesignators([
    { id: 'a', designators: ['B738'] },
    { id: 'b', designators: ['A320'] },
    { id: 'c', designators: ['XXXX', 'YYYY'] },
    { id: 'd', designators: ['ZZZZ'] },
    { id: 'e', designators: [] },
    { id: 'f', designators: ['B738'] },
  ], new Set(['B738', 'A320']));
  const state = id => {
    const entry = assigned.find(candidate => candidate.id === id);
    return [entry.designator, entry.designatorState];
  };
  assert.deepEqual(state('a'), [null, 'ambiguous'], 'a designator two listed types claim is not published');
  assert.deepEqual(state('b'), ['A320', 'registry']);
  assert.deepEqual(state('c'), [null, 'ambiguous']);
  assert.deepEqual(state('d'), [null, 'unverified'], 'an alias of the right shape is not a designator');
  assert.deepEqual(state('e'), [null, 'none']);
  assert.deepEqual(state('f'), [null, 'ambiguous']);
  // A designator is read from every alias, whatever language it is tagged with.
  assert.deepEqual(designatorCandidates({ names: { en: 'Airbus A320' }, aliases: { en: ['A320-200'], zh: ['A320'] } }), ['A320']);
});

test('a registry type no listed item names is reported as not named, not as absent', () => {
  const coverage = registryCoverage({
    aircraft: [
      { id: 'Q1', names: { en: 'Boeing 737-800' }, aliases: { en: [], zh: [] }, designator: 'B738' },
      { id: 'Q2', names: { en: 'Airbus A320' }, aliases: { en: [], zh: [] }, designator: null },
    ],
    airlines: [{ id: 'Q3', names: { en: 'LATAM Colombia' }, iata: ['LA'] }],
    excluded: { airlines: [{ id: 'Q4', name: 'LATAM Airlines Colombia', iata: ['4C'], kind: 'cargo', via: 'curated', reason: 'x' }] },
  }, {
    aircraftTypes: [
      { code: 'B738', name: '737-800' },
      { code: 'A320', name: 'Airbus A320' },
      { code: 'B733', name: '737' },
      { code: 'E190', name: 'Embraer 190' },
    ],
    airlineCodes: [{ code: 'LA', name: 'LATAM Airlines Colombia' }, { code: '4C', name: 'LATAM Airlines Colombia' }],
  });
  const via = code => coverage.aircraft.find(row => row.code === code).via;
  assert.equal(via('B738'), 'designator');
  assert.equal(via('A320'), 'name');
  assert.equal(via('B733'), 'loose');
  assert.equal(via('E190'), 'not-named');
  assert.deepEqual(coverage.aircraft.find(row => row.code === 'E190').items, []);
  assert.deepEqual(coverage.airlines.find(row => row.code === 'LA').listed, [{ id: 'Q3', name: 'LATAM Colombia' }]);
  assert.deepEqual(coverage.airlines.find(row => row.code === '4C').listed, []);
  assert.deepEqual(coverage.airlines.find(row => row.code === '4C').excluded.map(row => row.id), ['Q4']);
});

test('two listed items that carry the same English name are reported together', () => {
  const groups = sharedNames({
    aircraft: [
      { id: 'Q1', names: { en: 'Douglas DC-2' } },
      { id: 'Q2', names: { en: 'douglas  dc-2' } },
      { id: 'Q3', names: { en: 'Boeing 80' } },
    ],
  });
  assert.deepEqual(groups, [[{ id: 'Q1', name: 'Douglas DC-2' }, { id: 'Q2', name: 'douglas  dc-2' }]]);
});

// ----------------------------------------------------------- the pinned pack

test('the committed pack is reproducible from the pinned results and the registries', async () => {
  const { checks, pack: rebuilt } = await build({ write: false });
  assert.deepEqual(checks, [], 'run npm run library:build');
  assert.equal(canonicalJson(rebuilt), packText);
  assert.deepEqual(await verify(), []);
  // The same check through the command line the package scripts run.
  execFileSync(process.execPath, ['scripts/library.mjs', 'check'], { stdio: 'pipe' });
});

test('every pinned query and cached result is bound to the manifest by its hash', async () => {
  assert.equal(manifest.queries.length, 12);
  assert.equal(manifest.results.length, 12);
  for (const query of manifest.queries) {
    assert.equal(sha256(await readFile(query.path, 'utf8')), query.sha256, query.path);
  }
  for (const result of manifest.results) {
    const text = await readFile(result.path, 'utf8');
    assert.equal(sha256(text), result.sha256, result.path);
    const bindings = JSON.parse(text).results.bindings;
    assert.equal(bindings.length, result.rows, result.path);
    const meta = JSON.parse(await readFile(`data/library/raw/${result.name}.meta.json`, 'utf8'));
    assert.equal(meta.endpoint, manifest.sourceUrl, `${result.name} was fetched from another endpoint`);
    assert.equal(meta.querySha256, manifest.queries.find(query => query.name === result.name).sha256, `${result.name} is bound to another query`);
    assert.equal(meta.sha256, result.sha256);
    assert.equal(meta.rows, result.rows);
    // The rows are stored in one canonical order, so a re-fetch can be compared row by row.
    const keys = bindings.map(binding => JSON.stringify(binding, Object.keys(binding).sort()));
    assert.deepEqual(keys, [...keys].sort(), `${result.path} is not in canonical row order`);
  }
  assert.equal(sha256(packText), manifest.contentSha256);
});

test('every aircraft query repeats the scope, so a type filed outside "aircraft family" is not missed', async () => {
  const aircraftQueries = manifest.queries.filter(query => query.name.startsWith('aircraft-'));
  assert.equal(aircraftQueries.length, 7);
  for (const query of aircraftQueries) {
    const text = await readFile(query.path, 'utf8');
    assert.match(text, /\?item wdt:P279\* wd:Q210932 \./, query.path);
    assert.match(text, /FILTER\(lang\(\?en\) = "en" \|\| lang\(\?en\) = "mul"\)/, query.path);
    assert.doesNotMatch(text, /VALUES \?root/, `${query.path} still pins the old two-class scope`);
  }
});

test('the dataset date and the success stamp come from the newest pinned fetch', () => {
  const latest = manifest.results.map(result => result.fetchedAt).sort().at(-1);
  assert.ok(latest && !Number.isNaN(Date.parse(latest)), 'the manifest pins no fetch time');
  assert.equal(manifest.lastSuccessAt, latest, 'lastSuccessAt must be the newest real fetch');
  assert.equal(manifest.retrievedAt, latest.slice(0, 10));
  // The mirror publishes no dump date, so the retrieval day is the only date the pack may print.
  assert.equal(manifest.latestAvailable, manifest.retrievedAt);
  assert.equal(pack.retrievedAt, manifest.retrievedAt);
  assert.equal(pack.version, manifest.version);
  assert.equal(pack.format, LIBRARY_FORMAT);
  assert.equal(pack.rule.version, PASSENGER_RULE_VERSION);
  assert.equal(manifest.rule, PASSENGER_RULE_VERSION);
  assert.equal(pack.totals.rows, manifest.rowCount);
});

test('the pinned extract is inside the refresh cadence it declares', () => {
  const days = cadenceDays(manifest.refreshCadence);
  assert.ok(days !== null, `unknown refresh cadence ${manifest.refreshCadence}`);
  const ageDays = Math.floor((Date.now() - Date.parse(manifest.lastSuccessAt)) / 86400000);
  assert.ok(ageDays <= days, `passenger-library is ${ageDays} days old (cadence ${manifest.refreshCadence}); run npm run library:fetch && npm run library:build`);
});

test('the library version is not another source version, so a snapshot footer cannot map to the wrong date', async () => {
  const files = (await readdir('data/sources')).filter(name => name.endsWith('.json'));
  const holders = [];
  for (const file of files) {
    const parsed = JSON.parse(await readFile(`data/sources/${file}`, 'utf8'));
    for (const row of Array.isArray(parsed) ? parsed : parsed.sources || [parsed]) {
      if (row.version === manifest.version) holders.push(row.id);
    }
  }
  assert.deepEqual(holders, ['passenger-library']);
});

// ------------------------------------------------------------- the published rows

test('the pack counts what it carries, and no entity is listed twice or both listed and left out', () => {
  const ids = [...pack.aircraft, ...pack.airlines, ...pack.excluded.aircraft, ...pack.excluded.airlines].map(entry => entry.id);
  assert.equal(new Set(ids).size, ids.length, 'an id appears twice');
  assert.equal(ids.length, pack.totals.rows);
  assert.equal(pack.counts.aircraft, pack.aircraft.length);
  assert.equal(pack.counts.airlines, pack.airlines.length);
  assert.equal(pack.counts.excludedAircraft, pack.excluded.aircraft.length);
  assert.equal(pack.counts.excludedAirlines, pack.excluded.airlines.length);
  assert.equal(pack.counts.outOfScopeAirlines, pack.outOfScope.airlines.length);
  // The scope query is the only thing that decides what is in scope.
  assert.equal(pack.aircraft.length + pack.excluded.aircraft.length, aircraftItems.size);
  assert.equal(pack.airlines.length + pack.excluded.airlines.length, airlineItems.size);
  assert.equal(pack.airlines.length + pack.excluded.airlines.length + pack.outOfScope.airlines.length, airlineItems.size + dropped.length);

  const states = { registry: 0, ambiguous: 0, unverified: 0, none: 0 };
  for (const entry of pack.aircraft) states[entry.designatorState]++;
  assert.deepEqual(states, pack.counts.designators);
  assert.deepEqual(pack.rule.aircraftKinds, [...AIRCRAFT_EXCLUSION_KINDS]);
  assert.deepEqual(pack.rule.airlineKinds, [...AIRLINE_EXCLUSION_KINDS]);
});

test('every entry the rule left out carries a kind, a signal and a reason', () => {
  for (const row of pack.excluded.aircraft) {
    assert.ok(row.id && row.name, 'an excluded type names itself');
    assert.ok(AIRCRAFT_EXCLUSION_KINDS.includes(row.kind), `${row.id} kind ${row.kind}`);
    assert.ok(row.via && row.reason, `${row.id} has no signal or no reason`);
  }
  for (const row of pack.excluded.airlines) {
    assert.ok(row.id && row.name && row.iata.length, 'an excluded airline names itself');
    assert.ok(AIRLINE_EXCLUSION_KINDS.includes(row.kind), `${row.id} kind ${row.kind}`);
    assert.ok(row.via && row.reason, `${row.id} has no signal or no reason`);
  }
  for (const row of pack.outOfScope.airlines) assert.ok(row.id && row.name && row.reason, 'an out-of-scope airline says why');
});

test('a listed row is one the rule leaves alone, and a listing that overrode the curated list says so', () => {
  const airlineNames = new Set();
  for (const entry of pack.airlines) {
    airlineNames.add(entry.names.en.toLowerCase());
    for (const alias of entry.aliases.en) airlineNames.add(String(alias).toLowerCase());
  }
  for (const entry of pack.airlines) {
    assert.ok(entry.iata.length >= 1 && entry.names.en, `${entry.id} has no designator or no name`);
    // The rule's own verdict on the published row, without the curated list: a
    // name or a description that says cargo, helicopter or private aviation.
    assert.equal(
      airlineExclusion({ iata: entry.iata, names: entry.names, aliases: entry.aliases, description: entry.description }, { curated: null }),
      null,
      `${entry.id} ${entry.names.en} is listed although the rule leaves it out`,
    );
  }
  const overridden = new Set(pack.listed.curatedOverridden.map(row => row.id));
  for (const entry of pack.airlines) {
    for (const code of entry.iata) {
      const hit = curated.exclusionFor(code, entry.names.en, new Set());
      if (!hit) continue;
      assert.ok(overridden.has(entry.id), `${entry.id} ${entry.names.en} is listed although the curated list says ${hit.kind}, and the pack does not say so`);
    }
  }
  for (const row of pack.listed.curatedOverridden) {
    const entry = pack.airlines.find(candidate => candidate.id === row.id);
    assert.ok(entry, `${row.id} is reported as an override but is not listed`);
    assert.deepEqual(curated.exclusionFor(row.iata, entry.names.en, new Set()), { kind: row.kind, reason: row.reason });
  }
  for (const entry of pack.aircraft) {
    assert.ok(entry.names.en, `${entry.id} has no name`);
    // Without the build's lineage fixed point, a listed type can only carry a
    // lineage verdict; any other verdict means the pack lists a type the rule leaves out.
    const verdict = aircraftExclusion(aircraftItems.get(entry.id), { airlineNames });
    assert.ok(!verdict || verdict.via === 'lineage', `${entry.id} ${entry.names.en} is listed although ${verdict?.kind}/${verdict?.via} says otherwise`);
  }
});

test('a published designator is one the product registry knows, and no two listed types share it', () => {
  const authority = new Set(aircraftRegistry.types.map(type => type.code));
  const seen = new Map();
  for (const entry of pack.aircraft) {
    assert.ok(['registry', 'ambiguous', 'unverified', 'none'].includes(entry.designatorState), `${entry.id} state ${entry.designatorState}`);
    assert.ok(Array.isArray(entry.designators), `${entry.id} keeps its candidates`);
    if (entry.designatorState !== 'registry') {
      assert.equal(entry.designator, null, `${entry.id} publishes a designator in state ${entry.designatorState}`);
    }
    if (entry.designator) {
      assert.ok(authority.has(entry.designator), `${entry.id} publishes ${entry.designator}, which the registry does not know`);
      assert.ok(!seen.has(entry.designator), `${entry.designator} is published by ${seen.get(entry.designator)} and by ${entry.id}`);
      seen.set(entry.designator, entry.id);
      assert.equal(entry.designators.filter(candidate => candidate === entry.designator).length, 1);
    }
    if (entry.designatorState === 'unverified') {
      assert.equal(entry.designators.length, 1, `${entry.id} is unverified with ${entry.designators.length} candidates`);
      assert.ok(!authority.has(entry.designators[0]), `${entry.id} is unverified although the registry knows ${entry.designators[0]}`);
    }
    if (entry.designatorState === 'none') assert.equal(entry.designators.length, 0, `${entry.id} has candidates but state none`);
  }
});

test('every listed name is a label the pinned extract carries for that item', () => {
  const labels = new Map();
  const add = (row, cell) => {
    const id = qidOf(row);
    if (!labels.has(id)) labels.set(id, new Set());
    labels.get(id).add(row[cell].value);
  };
  const english = new Set();
  for (const row of raw['aircraft-airliners'].results.bindings) add(row, 'en');
  for (const row of raw.airlines.results.bindings) {
    add(row, 'en');
    if (row.en['xml:lang'] === 'en') english.add(qidOf(row));
  }
  for (const entry of pack.aircraft) assert.ok(labels.get(entry.id).has(entry.names.en), `${entry.id} ${entry.names.en}`);
  for (const entry of pack.airlines) assert.ok(labels.get(entry.id).has(entry.names.en), `${entry.id} ${entry.names.en}`);
  // The mirror carries no English label for some carriers. A missing translation
  // must not remove a carrier a traveller has flown, so the language-independent
  // label is read as the name.
  const listed = new Set(pack.airlines.map(entry => entry.id));
  const withoutEnglish = [...labels.keys()].filter(id => !english.has(id) && listed.has(id));
  assert.ok(withoutEnglish.length > 0, 'the pinned extract has no carrier with only a language-independent label');
  for (const id of withoutEnglish) assert.ok(pack.airlines.find(entry => entry.id === id).names.en, `${id} is listed without a name`);
});

test('known types and carriers land on the expected side of the rule', () => {
  const aircraft = new Map(pack.aircraft.map(entry => [entry.id, entry]));
  const excludedAircraft = new Map(pack.excluded.aircraft.map(row => [row.id, row]));
  const airlines = new Map(pack.airlines.map(entry => [entry.id, entry]));
  const excludedAirlines = new Map(pack.excluded.airlines.map(row => [row.id, row]));

  assert.deepEqual(
    [aircraft.get('Q12476717').names.en, aircraft.get('Q12476717').designator, aircraft.get('Q12476717').designatorState],
    ['Boeing 737-800', 'B738', 'registry'],
  );
  assert.equal(aircraft.get('Q506090').names.en, 'Tupolev Tu-104');
  assert.equal(aircraft.get('Q486066').names.en, 'Sukhoi Superjet 100');
  assert.deepEqual(excludedAircraft.get('Q57810792'), { id: 'Q57810792', name: 'Boeing 747-8F', kind: 'freighter', via: 'designator', reason: '-8F' });

  assert.deepEqual(airlines.get('Q213147').iata, ['KE']);
  assert.equal(airlines.get('Q65272521').names.en, 'Aero K');
  assert.equal(airlines.get('Q1423590').names.en, 'Maldivian Air Taxi');
  assert.deepEqual(excludedAirlines.get('Q1504132'), { id: 'Q1504132', iata: ['1I'], name: 'NetJets', kind: 'private', via: 'name', reason: 'NetJets' });
  assert.equal(excludedAirlines.get('Q4969137').kind, 'helicopter');
  assert.equal(excludedAirlines.get('Q1810388').via, 'curated');
  assert.deepEqual(pack.listed.curatedOverridden.map(row => row.id), ['Q1939338']);
});
