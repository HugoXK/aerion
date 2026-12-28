import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalizeArchive } from '../src/schema.mjs';
import {
  TEMPORAL_FACTS,
  TEMPORAL_FORMAT,
  TEMPORAL_VERSION,
  activeTemporalFacts,
  entityAt,
  factsAt,
  legAt,
  temporalFactErrors,
  validateTemporalPack,
} from '../src/domain/temporal.mjs';

const airports = new Map(JSON.parse(readFileSync('data/airports.json')).map(row => [row[0], row]));

const fixture = [
  { id: 'al-old', kind: 'airline', entity: 'QT', field: 'alliance', value: 'SkyTeam', validFrom: '2010-01-01', validTo: '2019-12-31', source: { kind: 'evidence', ref: 'https://example.test/airline-2010' } },
  { id: 'al-new', kind: 'airline', entity: 'QT', field: 'alliance', value: 'Oneworld', validFrom: '2020-01-01', source: { kind: 'evidence', ref: 'https://example.test/airline-2020' } },
  { id: 'ac-old', kind: 'aircraft', entity: 'A359', field: 'reconfiguration', value: '38J', validFrom: '2014-01-01', validTo: '2018-12-31', source: { kind: 'evidence', ref: 'https://example.test/cabin-2014' } },
  { id: 'ac-new', kind: 'aircraft', entity: 'A359', field: 'reconfiguration', value: '40J', validFrom: '2020-01-01', source: { kind: 'evidence', ref: 'https://example.test/cabin-2020' } },
  { id: 'rt-old', kind: 'route', entity: 'PVG-SFO', field: 'operator', value: 'Old Air', validFrom: '2010-01-01', validTo: '2019-12-31', source: { kind: 'evidence', ref: 'https://example.test/route-2010' } },
  { id: 'rt-new', kind: 'route', entity: 'PVG-SFO', field: 'operator', value: 'New Air', validFrom: '2020-01-01', source: { kind: 'evidence', ref: 'https://example.test/route-2020' } },
];

const leg = date => ({ date, from: 'PVG', to: 'SFO', marketingCarrier: 'QT', operatingCarrier: 'QT', aircraftActual: 'A359' });

test('the curated temporal pack is valid, versioned and mirrored by the generated module', () => {
  const pack = JSON.parse(readFileSync('data/curation/temporal.json', 'utf8'));
  assert.equal(pack.format, TEMPORAL_FORMAT);
  assert.equal(pack.version, TEMPORAL_VERSION);
  assert.deepEqual(pack.facts, TEMPORAL_FACTS);
  const checked = validateTemporalPack(pack);
  assert.equal(checked.ok, true, checked.errors.join('; '));
  for (const fact of pack.facts) {
    assert.ok(typeof fact.validFrom === 'string' && fact.validFrom.length === 10);
    assert.ok(fact.source && fact.source.kind && fact.source.ref, `${fact.id} has no source`);
  }
});

test('a fact carries validFrom, validTo and a source, and both bounds are honoured', () => {
  assert.deepEqual(temporalFactErrors(fixture[0]), []);
  assert.deepEqual(temporalFactErrors(fixture[1]), []);
  assert.equal(validateTemporalPack({ format: TEMPORAL_FORMAT, version: 'test', facts: fixture }).ok, true);
  assert.equal(factsAt(fixture, { kind: 'airline', entity: 'QT', field: 'alliance', date: '2015-06-01' }).value, 'SkyTeam');
  assert.equal(factsAt(fixture, { kind: 'airline', entity: 'QT', field: 'alliance', date: '2019-12-31' }).value, 'SkyTeam');
  assert.equal(factsAt(fixture, { kind: 'airline', entity: 'QT', field: 'alliance', date: '2020-01-01' }).value, 'Oneworld');
  assert.equal(factsAt(fixture, { kind: 'airline', entity: 'QT', field: 'alliance', date: '2024-06-01' }).value, 'Oneworld');
  assert.equal(temporalFactErrors({ ...fixture[0], validTo: '2009-12-31' }).includes('validTo must not be before validFrom'), true);
  assert.equal(temporalFactErrors({ ...fixture[0], source: undefined }).some(error => error.includes('source')), true);
  assert.equal(temporalFactErrors({ ...fixture[0], validFrom: '2015-02-30' }).includes('validFrom must be a YYYY-MM-DD date'), true);
});

test('today\'s fact never explains an old flight: a 2015 leg resolves against the 2015 view', () => {
  const flight2015 = leg('2015-06-01');
  const view2015 = legAt(flight2015, { facts: fixture });
  assert.equal(view2015.airline.fields.alliance.state, 'known');
  assert.equal(view2015.airline.fields.alliance.value, 'SkyTeam');
  assert.equal(view2015.airline.fields.alliance.validTo, '2019-12-31');
  assert.equal(view2015.airline.fields.alliance.source.ref, 'https://example.test/airline-2010');
  assert.equal(view2015.aircraft.fields.reconfiguration.value, '38J');
  assert.equal(view2015.route.fields.operator.value, 'Old Air');

  const view2024 = legAt(leg('2024-06-01'), { facts: fixture });
  assert.equal(view2024.airline.fields.alliance.value, 'Oneworld');
  assert.equal(view2024.aircraft.fields.reconfiguration.value, '40J');
  assert.equal(view2024.route.fields.operator.value, 'New Air');

  // Before the first stated fact the answer is unknown, not the later value.
  const before = legAt(leg('2009-01-01'), { facts: fixture });
  assert.equal(before.airline.fields.alliance.state, 'unknown');
  assert.equal(before.airline.fields.alliance.value, null);
  assert.equal(before.route.fields.operator.state, 'unknown');
  assert.equal(factsAt(fixture, { kind: 'airline', entity: 'QT', field: 'alliance', date: '2009-06-01' }), null);
});

test('entity views expose known fields with provenance and mark the rest unknown', () => {
  const view = entityAt('airline', 'QT', '2015-06-01', { facts: fixture });
  assert.equal(view.fields.alliance.state, 'known');
  assert.equal(view.fields.alliance.factId, 'al-old');
  assert.equal(view.fields.fleet.state, 'unknown');
  assert.equal(view.fields.fleet.value, null);
  assert.deepEqual(view.known, ['alliance']);
});

test('archive entity facts are additive and resolve on the leg date; schema validates their shape', () => {
  const archive = normalizeArchive({
    version: 7,
    flights: [],
    missions: [],
    entityFacts: [
      { id: 'archive-2015', kind: 'airline', entity: 'QT', field: 'alliance', value: 'Archive Alliance', validFrom: '2010-01-01', validTo: '2019-12-31', source: { kind: 'user', ref: 'settings' } },
    ],
  }, airports);
  assert.equal(archive.version, 8);
  assert.equal(archive.entityFacts.length, 1);
  const facts = activeTemporalFacts(archive);
  assert.equal(factsAt(facts, { kind: 'airline', entity: 'QT', field: 'alliance', date: '2015-06-01' }).value, 'Archive Alliance');
  assert.throws(
    () => normalizeArchive({ version: 8, flights: [], missions: [], entityFacts: [{ id: 'bad', kind: 'airline', entity: 'QT', field: 'alliance', value: 'x', validFrom: '2020-01-01', validTo: '2019-01-01', source: { kind: 'user' } }] }, airports),
    error => error.code === 'invalid_field' && error.details.path === 'validTo',
  );
});

test('a same-day tie resolves to the archive fact over the curated fact', () => {
  const override = {
    id: 'archive-tie', kind: 'airline', entity: 'OZ', field: 'alliance', value: 'Archive Alliance',
    validFrom: '2026-12-17', source: { kind: 'user', ref: 'settings' },
  };
  const facts = activeTemporalFacts({ entityFacts: [override] });
  const resolved = factsAt(facts, { kind: 'airline', entity: 'OZ', field: 'alliance', date: '2026-12-18' });
  assert.equal(resolved.id, 'archive-tie');
  assert.equal(resolved.value, 'Archive Alliance');
  assert.equal(factsAt([{ id: 'curated', kind: 'airline', entity: 'QT', field: 'alliance', value: 'Curated', validFrom: '2020-01-01', source: { kind: 'evidence', ref: 'https://example.test/a' } }, { id: 'archive', kind: 'airline', entity: 'QT', field: 'alliance', value: 'Archive', validFrom: '2020-01-01', source: { kind: 'user' } }], { kind: 'airline', entity: 'QT', field: 'alliance', date: '2020-01-02' }).value, 'Archive');
});
