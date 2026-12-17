import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  AIRCRAFT_FACTS_FORMAT,
  AIRLINE_CURATION_FORMAT,
  MIN_AVERAGE_SEATS,
  SERVICE_CLASS,
  buildAircraftPack,
  buildAirlinePack,
  resolveEntity,
  sha256,
} from '../scripts/lib/registry.mjs';
import { buildRegistry } from '../scripts/build-registry.mjs';
import { aircraftRegistry, airlineRegistry, validatePack } from '../src/domain/registry.mjs';

// ---------------------------------------------------------------- fixtures
const row = (carrier, typeCode, departures, seats, serviceClass = SERVICE_CLASS) =>
  [carrier, 'AAA', 'US', 'BBB', 'CA', typeCode, '1', serviceClass, departures, departures, seats, seats, 1000, null];
const part = (month, rows, carriers = {}, types = {}) => ({ month, rows, carriers, types });

const core = {
  version: 'test.1',
  exclusions: ['测试排除项'],
  variants: [
    { code: 'A320', manufacturer: 'Airbus', family: 'A320', name: 'A320', iata: '320' },
    { code: 'B772', manufacturer: 'Boeing', family: '777', name: '777-200', iata: '772' },
  ],
  airlines: [{ iata: 'CA', icao: 'CCA', name: 'Air China', country: 'China' }],
};
const crosswalk = {
  rows: [
    { code: '622', description: 'Boeing 757-200', status: 'mapped', icao8643: 'B752', candidates: [] },
    { code: '623', description: 'Boeing 757-300', status: 'mapped', icao8643: 'B753', candidates: [] },
    { code: '638', description: 'Canadair CRJ 900', status: 'mapped', icao8643: 'CRJ9', candidates: [] },
    { code: '530', description: 'Bombardier CRJ550', status: 'mapped', icao8643: 'CRJ7', candidates: [], note: 'The CRJ-550 is a CRJ-700 variant on the same type certificate.' },
    { code: '631', description: 'Canadair RJ-700', status: 'mapped', icao8643: 'CRJ7', candidates: [] },
    { code: '657', description: 'Bombardier CRJ 705', status: 'ambiguous', candidates: ['CRJ7', 'CRJ9'] },
    { code: '627', description: 'Boeing 777-200ER/200LR/233LR', status: 'ambiguous', candidates: ['B772', 'B77L'] },
    { code: '110', description: 'Beechcraft Beech 18 C-185', status: 'unclassified', candidates: [] },
    { code: '040', description: 'De Havilland DHC2 Beaver', status: 'mapped', icao8643: 'DHC2', candidates: [] },
  ],
};
const fact = (over = {}) => ({
  manufacturer: 'Boeing',
  family: '757',
  name: '757-200',
  engines: 2,
  widebody: false,
  maxSeats: 239,
  maxSeatsSource: 'https://example.test/acap',
  ...over,
});
const facts = (designators = { B752: fact() }) => ({ format: AIRCRAFT_FACTS_FORMAT, version: 'test.1', designators });
const aircraft = (parts, designators, extra = {}) =>
  buildAircraftPack({ core, crosswalk, parts, facts: facts(designators), datasetId: 'test-dataset', datasetVersion: 'test.1', ...extra });

const porter = {
  id: 'Q1811473',
  kind: 'airline',
  iata: 'PD',
  icao: 'POE',
  names: { en: 'Porter Airlines' },
  aliases: { en: ['Porter Airlines'] },
  countries: [{ id: 'Q16', label: 'Canada' }],
};
const paradise = {
  id: 'Q407722',
  kind: 'airline',
  iata: 'AD',
  icao: 'PRZ',
  names: { en: 'Air Paradise International' },
  aliases: { en: ['Air Paradise International'] },
  countries: [{ id: 'Q252', label: 'Indonesia' }],
};
const curation = (carriers = {}) => ({ format: AIRLINE_CURATION_FORMAT, version: 'test.1', wikidataVersion: 'test.1', carriers });
const airlines = (parts, entities = [porter, paradise], carriers = {}) =>
  buildAirlinePack({ core, parts, entities, curation: curation(carriers), datasetId: 'test-dataset', datasetVersion: 'test.1' });

// ------------------------------------------------------------ aircraft rules
test('aircraft: a mapped designator with curated facts enters the denominator with its evidence', () => {
  const { pack, decisions } = aircraft([part('2026-01', [row('AA', '622', 100, 18000)])]);
  const observed = pack.types.find(type => type.code === 'B752');
  assert.deepEqual(observed, {
    id: 'aircraft:B752',
    code: 'B752',
    manufacturer: 'Boeing',
    family: '757',
    name: '757-200',
    engines: 2,
    widebody: false,
    maxSeats: 239,
    maxSeatsSource: 'https://example.test/acap',
    inService: true,
    included: true,
    tier: 'observed',
    evidence: {
      datasetId: 'test-dataset',
      datasetVersion: 'test.1',
      serviceClass: 'F',
      departures: 100,
      seats: 18000,
      averageSeats: 180,
      months: 1,
      firstMonth: '2026-01',
      lastMonth: '2026-01',
    },
  });
  assert.equal(pack.types.find(type => type.code === 'A320').tier, 'core');
  assert.deepEqual(pack.reference, []);
  assert.deepEqual(decisions, [{ code: 'B752', decision: 'observed', departures: 100, averageSeats: 180 }]);
});

test('aircraft: an observed designator without curated facts fails the build instead of being guessed', () => {
  assert.throws(() => aircraft([part('2026-01', [row('AA', '623', 10, 2000)])], {}), /B753 is observed with 10 departures and 200 seats per departure but has no curated facts entry/);
});

test('aircraft: curated facts for a designator the evidence never admits fail the build', () => {
  assert.throws(() => aircraft([part('2026-01', [row('AA', '622', 10, 2000)])], { B752: fact(), B753: fact({ name: '757-300' }) }), /curated facts exist for designators the evidence does not admit: B753/);
});

test('aircraft: a fact whose model digits contradict the BTS description fails the build', () => {
  assert.throws(() => aircraft([part('2026-01', [row('AA', '622', 10, 2000)])], { B752: fact({ name: '737-200' }) }), /the model digits in "737-200" do not occur in the BTS description "Boeing 757-200"/);
});

test('aircraft: a fact without a sourced capacity fails the build', () => {
  assert.throws(() => aircraft([part('2026-01', [row('AA', '622', 10, 2000)])], { B752: fact({ maxSeatsSource: undefined }) }), /maxSeatsSource is required/);
});

test('aircraft: an observation above the certified capacity becomes a named reference entry', () => {
  const { pack, decisions } = aircraft([part('2026-01', [row('AI', '622', 10, 2880)])], { B752: fact({ note: '选装出口说明' }) });
  assert.equal(pack.types.some(type => type.code === 'B752'), false);
  assert.deepEqual(pack.reference, [{
    code: 'B752',
    name: '757-200',
    reason: '固定窗口内观测平均每班 288 座，超过该型号标准出口布置下的最大取证座位数 239，无法据此确认该型号在窗口内运营，未计入分母',
    btsCodes: ['622'],
    note: '选装出口说明',
  }]);
  assert.deepEqual(decisions, [{ code: 'B752', decision: 'implausible-seats', departures: 10, averageSeats: 288, maxSeats: 239 }]);
});

test('aircraft: an observation below the seat threshold stays out of the denominator', () => {
  const { pack, decisions } = aircraft([part('2026-01', [row('KS', '040', 20, 160)])], {});
  assert.equal(pack.types.some(type => type.code === 'DHC2'), false);
  assert.equal(pack.reference.length, 1);
  assert.equal(pack.reference[0].code, 'DHC2');
  assert.equal(pack.reference[0].name, 'De Havilland DHC2 Beaver');
  assert.match(pack.reference[0].reason, new RegExp(`低于 ${MIN_AVERAGE_SEATS} 座的客运分母门槛`));
  assert.equal(decisions[0].decision, 'below-seat-threshold');
});

test('aircraft: an ambiguous bundle lists only the candidates nothing else counts', () => {
  const { pack } = aircraft([part('2026-01', [row('AA', '627', 50, 14000)])], {});
  assert.deepEqual(pack.reference.map(entry => entry.code), ['B77L']);
  assert.equal(pack.reference[0].candidates.length, 2);
  assert.match(pack.reference[0].reason, /B77L 未计入分母/);
});

test('aircraft: an ambiguous bundle whose candidates are all counted elsewhere is one bundle entry', () => {
  const { pack, decisions } = aircraft(
    [part('2026-01', [row('AA', '638', 10, 700), row('AA', '530', 10, 600), row('AA', '631', 5, 300), row('AA', '657', 40, 2800)])],
    { CRJ9: fact({ manufacturer: 'Bombardier', family: 'CRJ', name: 'CRJ900', maxSeats: 90 }), CRJ7: fact({ manufacturer: 'Bombardier', family: 'CRJ', name: 'CRJ700', maxSeats: 78, aliases: ['CRJ-550'] }) },
  );
  assert.deepEqual(pack.types.filter(type => type.tier === 'observed').map(type => type.code).sort(), ['CRJ7', 'CRJ9']);
  assert.deepEqual(pack.reference.map(entry => entry.code), ['CRJ7/CRJ9']);
  assert.match(pack.reference[0].reason, /CRJ7 与 CRJ9 均已由各自代码单独报告并计入分母/);
  assert.deepEqual(pack.types.find(type => type.code === 'CRJ7').notes, ['The CRJ-550 is a CRJ-700 variant on the same type certificate.']);
  assert.deepEqual(decisions.find(decision => decision.code === 'CRJ7/CRJ9').counted, ['CRJ7', 'CRJ9']);
});

test('aircraft: a generic BTS label becomes a reference entry and an unmapped type code fails the build', () => {
  const { pack } = aircraft([part('2026-01', [row('AA', '110', 5, 40)])], {});
  assert.deepEqual(pack.reference.map(entry => entry.code), ['110']);
  assert.match(pack.reference[0].reason, /BTS 通用机型标签「Beechcraft Beech 18 C-185」/);
  assert.throws(() => aircraft([part('2026-01', [row('AA', '999', 5, 400)])], {}), /BTS type 999 has no crosswalk row/);
});

test('aircraft: an alternative code may never address another type', () => {
  assert.throws(
    () => aircraft([part('2026-01', [row('AA', '622', 10, 2000)])], { B752: fact({ iata: '320' }) }),
    /aircraft type B752 and A320 can both be addressed as 320/,
  );
});

// ------------------------------------------------------------- airline rules
test('airlines: a reported name that matches the pinned entity publishes that entity', () => {
  const { pack, decisions } = airlines([part('2026-01', [row('PD', '622', 10, 1200)], { PD: 'Porter Airlines Limited (PACL)' })]);
  assert.deepEqual(pack.airlines.find(airline => airline.code === 'PD'), {
    id: 'airline:PD',
    code: 'PD',
    codeType: 'iata',
    name: 'Porter Airlines',
    nameSource: 'wikidata',
    identity: { join: 'iata', match: 'compatible', entity: 'Q1811473' },
    icao: 'POE',
    country: 'Canada',
    countrySource: 'wikidata',
    active: true,
    included: true,
    tier: 'observed',
    evidence: {
      datasetId: 'test-dataset',
      datasetVersion: 'test.1',
      serviceClass: 'F',
      departures: 10,
      seats: 1200,
      averageSeats: 120,
      months: 1,
      firstMonth: '2026-01',
      lastMonth: '2026-01',
    },
  });
  assert.equal(pack.airlines.find(airline => airline.code === 'CA').tier, 'core');
  assert.equal(decisions.find(decision => decision.code === 'PD').nameSource, 'wikidata');
});

test('airlines: a unique code whose entity shares nothing with the reported name stays unresolved', () => {
  const { pack } = airlines([part('2026-01', [row('AD', '622', 10, 1200)], { AD: 'Azul Linhas Aereas Brazileiras S A' })]);
  const entity = pack.airlines.find(airline => airline.code === 'AD');
  assert.equal(entity.name, 'Azul Linhas Aereas Brazileiras S A');
  assert.equal(entity.nameSource, 'bts');
  assert.equal(entity.identity, undefined);
  assert.equal(entity.country, undefined);
});

test('airlines: one code reported under two names fails the build', () => {
  assert.throws(
    () => airlines([
      part('2026-01', [row('PD', '622', 10, 1200)], { PD: 'Porter Airlines Limited' }),
      part('2026-02', [row('PD', '622', 10, 1200)], { PD: 'Porter Airlines Inc.' }),
    ]),
    /BTS carrier PD is reported as "Porter Airlines Limited" and "Porter Airlines Inc\." in the pinned window/,
  );
});

test('airlines: a curated name must share something with the reported name unless the entry says otherwise', () => {
  const parts = [part('2026-01', [row('AD', '622', 10, 1200)], { AD: 'Azul Linhas Aereas Brazileiras S A' })];
  assert.throws(() => airlines(parts, [porter, paradise], { AD: { name: 'Volaris', basis: 'x' } }), /curated name "Volaris" for BTS AD shares nothing with the reported name/);
  const { pack } = airlines(parts, [porter, paradise], { AD: { name: 'Azul Linhas Aereas Brasileiras', basis: 'x' } });
  assert.equal(pack.airlines.find(airline => airline.code === 'AD').nameSource, 'curated');
});

test('airlines: a curated pointer must exist in the pinned pack and must be corroborated', () => {
  const parts = [part('2026-01', [row('PT', '622', 10, 1200)], { PT: 'Piedmont Airlines' })];
  assert.throws(() => airlines(parts, [porter], { PT: { entity: 'Q1', basis: 'x' } }), /curated entity Q1 for BTS PT is not in the pinned entity pack/);
  assert.throws(() => airlines(parts, [porter], { PT: { icao: 'POE', basis: 'x' } }), /curated POE for BTS PT points at "Porter Airlines", which shares nothing with the reported name "Piedmont Airlines"/);
  const { pack } = airlines(parts, [porter], { PT: { entity: 'Q1811473', name: 'Porter Airlines', allowMismatch: true, basis: 'x' } });
  assert.equal(pack.airlines.find(airline => airline.code === 'PT').identity.entity, 'Q1811473');
});

test('airlines: a reporting code folds into its carrier and both codes stay addressable', () => {
  const parts = [part('2026-01', [
    row('PD', '622', 10, 1200),
    row('P3', '622', 40, 4400),
  ], { PD: 'Porter Airlines Limited (PACL)', P3: 'Porter Airlines Inc. (PAI)' })];
  const { pack, decisions } = airlines(parts, [porter], { P3: { sameAs: 'PD', basis: 'x' } });
  assert.deepEqual(pack.airlines.map(airline => airline.code), ['CA', 'PD']);
  const porterEntity = pack.airlines.find(airline => airline.code === 'PD');
  assert.deepEqual(porterEntity.reportingCodes, ['P3', 'PD']);
  assert.deepEqual(porterEntity.mergedFrom, [{ code: 'P3', reportedName: 'Porter Airlines Inc. (PAI)' }]);
  assert.equal(porterEntity.evidence.departures, 50);
  assert.equal(porterEntity.evidence.averageSeats, 112);
  assert.equal(decisions.find(decision => decision.decision === 'merged').btsCode, 'P3');
  assert.equal(decisions.find(decision => decision.btsCode === 'P3').mergedInto, 'PD');
});

test('airlines: a merge of two carriers with nothing in common fails the build', () => {
  const parts = [part('2026-01', [
    row('PD', '622', 10, 1200),
    row('P3', '622', 40, 4400),
  ], { PD: 'Porter Airlines Limited (PACL)', P3: 'Totally Different Air' })];
  assert.throws(() => airlines(parts, [porter], { P3: { sameAs: 'PD', basis: 'x' } }), /curated sameAs for BTS P3 folds "Totally Different Air" into PD/);
  assert.throws(() => airlines(parts, [porter], { P3: { sameAs: 'ZZ', basis: 'x' } }), /points at ZZ, which this pack does not publish/);
  assert.throws(() => airlines(parts, [porter], { P3: { sameAs: 'PD', name: 'Porter', basis: 'x' } }), /sameAs only folds a reporting code into a carrier/);
});

test('airlines: an alternative code may never address another carrier', () => {
  const parts = [part('2026-01', [
    row('PD', '622', 10, 1200),
    row('POE', '622', 10, 1200),
  ], { PD: 'Porter Airlines Limited (PACL)', POE: 'Something Else' })];
  assert.throws(() => airlines(parts, [porter]), /airline PD can also be addressed as POE, which is the code of another airline/);
});

test('airlines: curated data the evidence never uses fails the build', () => {
  assert.throws(() => airlines([part('2026-01', [row('PD', '622', 10, 1200)], { PD: 'Porter Airlines' })], [porter], { ZZ: { name: 'Nobody', basis: 'x' } }), /curated airline data is not used by the evidence: ZZ/);
});

// -------------------------------------------------------- carrier lifecycle
const lifecycle = (over = {}) => ({ status: 'ceased', date: '2026-12-16', into: 'PD', basis: '测试依据', sources: ['https://example.test/news'], ...over });
const ceasedParts = () => [part('2026-01', [
  row('PD', '622', 10, 1200),
  row('AD', '622', 20, 2400),
], { PD: 'Porter Airlines Limited (PACL)', AD: 'Air Paradise International' })];

test('airlines: a carrier that ceased operating keeps its place in the denominator and carries the fact', () => {
  const plain = airlines(ceasedParts(), [porter, paradise]).pack;
  const { pack } = airlines(ceasedParts(), [porter, paradise], { AD: { lifecycle: lifecycle(), basis: 'x' } });
  const ceased = pack.airlines.find(airline => airline.code === 'AD');
  assert.equal(ceased.included, true);
  assert.equal(ceased.active, false);
  assert.deepEqual(ceased.lifecycle, { status: 'ceased', date: '2026-12-16', into: 'PD', intoName: 'Porter Airlines', basis: '测试依据', sources: ['https://example.test/news'] });
  assert.equal(pack.airlines.find(airline => airline.code === 'PD').active, true);
  assert.equal(pack.airlines.find(airline => airline.code === 'PD').lifecycle, undefined);
  // The fact never changes what is counted: same carriers, same denominator.
  assert.deepEqual(pack.airlines.map(airline => airline.code), plain.airlines.map(airline => airline.code));
  assert.deepEqual(pack.airlines.map(airline => airline.included), plain.airlines.map(airline => airline.included));
  assert.deepEqual(ceased.evidence, plain.airlines.find(airline => airline.code === 'AD').evidence);
  assert.match(pack.scope, /lifecycle/);
});

test('airlines: a lifecycle fact that cannot be read fails the build', () => {
  const carriers = over => ({ AD: { lifecycle: lifecycle(over), basis: 'x' } });
  assert.throws(() => airlines(ceasedParts(), [porter, paradise], { AD: { lifecycle: 'ceased', basis: 'x' } }), /AD: lifecycle must be an object/);
  assert.throws(() => airlines(ceasedParts(), [porter, paradise], carriers({ status: 'merged' })), /AD: lifecycle: status must be ceased/);
  assert.throws(() => airlines(ceasedParts(), [porter, paradise], carriers({ date: '2026-02-30' })), /AD: lifecycle: date must be a real YYYY-MM-DD date/);
  assert.throws(() => airlines(ceasedParts(), [porter, paradise], carriers({ date: '16 December 2026' })), /AD: lifecycle: date must be a real YYYY-MM-DD date/);
  assert.throws(() => airlines(ceasedParts(), [porter, paradise], carriers({ basis: ' ' })), /AD: lifecycle: a lifecycle fact needs a basis/);
  assert.throws(() => airlines(ceasedParts(), [porter, paradise], carriers({ sources: ['http://example.test/news'] })), /AD: lifecycle: sources must be a list of https URLs/);
  assert.throws(() => airlines(ceasedParts(), [porter, paradise], carriers({ sources: [] })), /AD: lifecycle: sources must be a list of https URLs/);
  assert.throws(() => airlines(ceasedParts(), [porter, paradise], carriers({ into: 'Porter' })), /AD: lifecycle: into must be a carrier code/);
  assert.throws(() => airlines(ceasedParts(), [porter, paradise], carriers({ note: 'x' })), /AD: lifecycle: unknown field note/);
});

test('airlines: a lifecycle fact names a carrier the pack publishes and cannot ride on a merge', () => {
  assert.throws(() => airlines(ceasedParts(), [porter, paradise], { AD: { lifecycle: lifecycle({ into: 'ZZ' }), basis: 'x' } }), /lifecycle for AD points at ZZ, which this pack does not publish/);
  assert.throws(() => airlines(ceasedParts(), [porter, paradise], { AD: { lifecycle: lifecycle({ into: 'AD' }), basis: 'x' } }), /lifecycle for AD says it ceased into itself/);
  assert.throws(() => airlines(ceasedParts(), [porter, paradise], { AD: { sameAs: 'PD', lifecycle: lifecycle(), basis: 'x' } }), /sameAs only folds a reporting code into a carrier; it cannot also rename, re-point or date it/);
  // A carrier without a successor is a fact too; the sentence then says so.
  const { pack } = airlines(ceasedParts(), [porter, paradise], { AD: { lifecycle: lifecycle({ into: undefined }), basis: 'x' } });
  assert.deepEqual(pack.airlines.find(airline => airline.code === 'AD').lifecycle, { status: 'ceased', date: '2026-12-16', basis: '测试依据', sources: ['https://example.test/news'] });
});

test('resolveEntity: two items that share a name are never collapsed into one', () => {
  const current = { id: 'Q15840489', iata: 'US', icao: 'PDT', names: { en: 'Piedmont Airlines' }, aliases: { en: ['Henson Airlines'] }, countries: [{ id: 'Q30', label: 'United States' }] };
  const historic = { id: 'Q677831', iata: 'PI', icao: 'PDT', names: { en: 'Piedmont Airlines' }, aliases: { en: [] }, countries: [{ id: 'Q30', label: 'United States' }] };
  assert.equal(resolveEntity('Piedmont Airlines', [current, historic]), null);
  assert.deepEqual(resolveEntity('Piedmont Airlines', [current]), { entity: current, how: 'exact' });
});

// --------------------------------------------------------- generated packs
const generated = await buildRegistry();
const aircraftPack = generated.aircraft.pack, airlinePack = generated.airlines.pack;

test('registry: the packs on disk are exactly what the pinned inputs produce', () => {
  for (const [path, text] of Object.entries(generated.files)) assert.equal(readFileSync(path, 'utf8'), text, `${path} is stale; run npm run registry:build`);
  assert.equal(generated.index.packs.aircraft.sha256, sha256(generated.files['data/registry/aircraft.json']));
  assert.equal(generated.index.packs.airlines.sha256, sha256(generated.files['data/registry/airlines.json']));
});

test('registry: the generated module carries exactly the pack\'s lifecycle facts', () => {
  const module = generated.files['src/lifecycle-data.mjs'];
  assert.match(module, /^\/\/ Generated by scripts\/build-registry\.mjs from data\/curation\/airlines\.json\. Do not edit by hand\.$/m);
  assert.match(module, /export const LIFECYCLE_VERSION = "2026\.12\.17";/);
  const facts = new Function(`${module.replace(/export const /g, 'const ')}; return LIFECYCLE;`)();
  assert.deepEqual(Object.keys(facts), airlinePack.airlines.filter(airline => airline.lifecycle).map(airline => airline.code));
  assert.deepEqual(facts.OZ, airlinePack.airlines.find(airline => airline.code === 'OZ').lifecycle);
});

test('registry: the index pins the window and every input it was built from', () => {
  assert.deepEqual(
    { ...generated.index.window, datasetId: generated.index.window.datasetId, datasetVersion: generated.index.window.datasetVersion },
    { datasetId: 'bts-t100-intl', datasetVersion: '2026-09', firstMonth: '2025-10', lastMonth: '2026-09', months: 12, serviceClass: 'F', minAverageSeats: MIN_AVERAGE_SEATS },
  );
  const paths = generated.index.inputs.map(input => input.path);
  assert.equal(paths.length, 18);
  for (const path of ['data/taxonomy.json', 'data/crosswalk/bts-aircraft-types.json', 'data/observations/bts-t100-intl/index.json', 'data/entities/airlines.json', 'data/curation/aircraft-facts.json', 'data/curation/airlines.json']) {
    assert.ok(paths.includes(path), `${path} is not pinned`);
  }
  for (const input of generated.index.inputs) assert.match(input.sha256, /^[0-9a-f]{64}$/);
});

test('registry: the aircraft pack admits the designators the evidence supports and explains the rest', () => {
  assert.deepEqual(aircraftPack.types.filter(type => type.tier === 'observed').map(type => type.code).sort(), ['A343', 'A346', 'B712', 'B752', 'B753', 'B764', 'CRJ2', 'CRJ7', 'CRJ9', 'DH8D', 'E145', 'E170', 'E175']);
  assert.equal(aircraftPack.types.filter(type => type.included !== false).length, 43);
  for (const type of aircraftPack.types.filter(entry => entry.tier === 'observed')) {
    assert.ok(type.evidence.departures > 0 && type.evidence.serviceClass === 'F');
    assert.ok(type.evidence.averageSeats >= MIN_AVERAGE_SEATS && type.evidence.averageSeats <= type.maxSeats, `${type.code}: ${type.evidence.averageSeats} seats`);
    assert.ok(type.maxSeatsSource.startsWith('http'), `${type.code} has no capacity source`);
  }
  const counted = new Set(aircraftPack.types.filter(type => type.included !== false).map(type => type.code));
  for (const entry of aircraftPack.reference) {
    assert.ok(!counted.has(entry.code), `${entry.code} is both counted and a reference entry`);
    assert.ok(entry.reason && entry.name && entry.btsCodes.length, `${entry.code} has an incomplete reference entry`);
  }
  const b762 = aircraftPack.reference.find(entry => entry.code === 'B762');
  assert.match(b762.reason, /288 座.*255/);
  assert.match(b762.note, /290/);
  assert.equal(aircraftPack.reference.find(entry => entry.code === 'CRJ7/CRJ9').candidates.length, 2);
});

test('registry: the airline pack names every carrier and keeps the reporting codes addressable', () => {
  const codes = new Set();
  for (const airline of airlinePack.airlines) {
    assert.ok(!codes.has(airline.code), `${airline.code} is published twice`);
    codes.add(airline.code);
    assert.ok(['curated', 'wikidata', 'bts'].includes(airline.nameSource));
    assert.ok(airline.name && !/\bd\/?b\/?a\b/i.test(airline.name), `${airline.code} still shows a d/b/a name: ${airline.name}`);
    if (airline.tier === 'observed') {
      assert.ok(airline.evidence.departures > 0 && airline.evidence.serviceClass === 'F');
      assert.ok(airline.codeType === (airline.code.length === 2 ? 'iata' : 'bts'));
    }
  }
  assert.equal(airlinePack.airlines.filter(airline => airline.included !== false).length, 135);
  assert.equal(codes.has('P3'), false);
  const porterEntity = airlinePack.airlines.find(airline => airline.code === 'PD');
  assert.deepEqual(porterEntity.reportingCodes, ['P3', 'PD']);
  assert.equal(porterEntity.evidence.departures, 23839);
  assert.equal(airlinePack.airlines.find(airline => airline.code === 'F8').btsCode, '07Q');
  assert.equal(airlinePack.airlines.find(airline => airline.code === 'NO').btsCode, 'NOS');
  assert.equal(airlinePack.airlines.find(airline => airline.code === '2OQ').codeType, 'bts');
  const known = new Set(JSON.parse(readFileSync('data/entities/airlines.json', 'utf8')).entities.map(entity => entity.id));
  for (const airline of airlinePack.airlines) {
    if (airline.identity) assert.ok(known.has(airline.identity.entity), `${airline.code} points at an entity outside the pinned pack`);
  }
});

test('registry: the published pack records the carrier that ceased after the window without changing the denominator', () => {
  const asiana = airlinePack.airlines.find(airline => airline.code === 'OZ');
  assert.equal(asiana.included, true);
  assert.equal(asiana.active, false);
  assert.equal(asiana.lifecycle.status, 'ceased');
  assert.equal(asiana.lifecycle.date, '2026-12-16');
  assert.equal(asiana.lifecycle.into, 'KE');
  assert.equal(asiana.lifecycle.intoName, 'Korean Air');
  assert.deepEqual(asiana.lifecycle.sources, ['https://m.koreaherald.com/article/10971566', 'https://news.rthk.hk/rthk/ch/component/k2/1881799-20261216.htm']);
  assert.ok(asiana.lifecycle.basis.includes('OZ1073'));
  // A lifecycle fact is a fact, not a filter: the denominator is unchanged.
  assert.equal(airlinePack.airlines.filter(airline => airline.included !== false).length, 135);
  assert.equal(airlinePack.airlines.filter(airline => airline.lifecycle).length, 1);
  assert.equal(validatePack(airlinePack, 'airlines'), true);
});

test('registry: the runtime accepts the generated packs and resolves every alternative code', () => {
  assert.equal(validatePack(aircraftPack, 'aircraft'), true);
  assert.equal(validatePack(airlinePack, 'airlines'), true);
  const types = aircraftRegistry(aircraftPack), carriers = airlineRegistry(airlinePack);
  assert.equal(types.type('B738').tier, 'core');
  assert.equal(types.type('CRJ-550').code, 'CRJ7');
  assert.equal(types.type('DH4').code, 'DH8D');
  assert.equal(types.type('B762'), null);
  assert.match(types.reference('B762').reason, /255/);
  assert.equal(carriers.airline('P3').code, 'PD');
  assert.equal(carriers.airline('NOS').code, 'NO');
  assert.equal(carriers.airline('07Q').code, 'F8');
  assert.equal(carriers.airline('FLE').code, 'F8');
  assert.equal(carriers.airline('ZZ'), null);
});

test('registry: the runtime refuses a pack whose alternative code addresses another entity', () => {
  const broken = { ...airlinePack, airlines: airlinePack.airlines.map(airline => (airline.code === 'F8' ? { ...airline, reportingCodes: ['PD'] } : airline)) };
  assert.equal(validatePack(broken, 'airlines'), false);
});
