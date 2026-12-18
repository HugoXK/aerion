// Schema v4: a draft, a flight occurrence and a passenger experience are
// three facts. Every assertion here is an acceptance line of issue #63, so a
// regression in the gate is a failed test rather than a silently lit tile.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { applyUserEdit, blank, draft, flight, mergeFlights, restore, stats } from '../src/core.mjs';
import { SchemaError, downgradeArchive, normalizeArchive } from '../src/schema.mjs';
import { isConfirmed } from '../src/domain/semantics.mjs';
import { collection } from '../src/domain/collection.mjs';
import { experienceIndex } from '../src/domain/experience.mjs';
import { PACK_FORMAT, aircraftRegistry, airlineRegistry, airportRegistry } from '../src/domain/registry.mjs';

const airports = new Map(JSON.parse(readFileSync('data/airports.json')).map(row => [row[0], row]));
const digest = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';

const aircraftPack = {
  format: PACK_FORMAT,
  kind: 'aircraft',
  version: '2026.12.1-test.1',
  scope: '测试分母',
  sources: [{ id: 'fixture', version: '1', role: 'test' }],
  types: [
    { code: 'A359', name: 'A350-900', manufacturer: 'Airbus', family: 'A350', included: true },
    { code: 'B738', name: '737-800', manufacturer: 'Boeing', family: '737', included: true },
    { code: 'CONC', name: 'Concorde', manufacturer: 'Aérospatiale', family: 'Concorde', included: false, excludedReason: '已退出民用客运服务' },
  ],
  reference: [{ code: 'ZZZZ', name: 'Unknown Type', reason: '测试参考条目' }],
};
const airlinePack = {
  format: PACK_FORMAT,
  kind: 'airlines',
  version: '2026.12.1-test.1',
  scope: '测试分母',
  sources: [{ id: 'fixture', version: '1', role: 'test' }],
  airlines: [
    { code: 'MU', name: 'China Eastern', icao: 'CES', country: 'China', included: true },
    { code: 'FM', name: 'Shanghai Airlines', icao: 'CSH', country: 'China', included: true },
  ],
};

// A v3 archive that covers all five statuses and names a code the registry
// does not count (`ZZZZ`, kept as a reference entry and never added to the
// denominator).
const v3 = {
  version: 3,
  flights: [
    { id: 'flown', date: '2025-01-01', status: 'flown', from: 'PVG', to: 'SFO', marketingCarrier: 'MU', operatingCarrier: 'MU', flightNumber: 'MU1', aircraftActual: 'A359' },
    { id: 'diverted', date: '2025-02-01', status: 'diverted', from: 'PVG', to: 'HKG', marketingCarrier: 'MU', flightNumber: 'MU2', aircraftActual: 'B738' },
    { id: 'scheduled', date: '2030-01-01', status: 'scheduled', from: 'PVG', to: 'HND', marketingCarrier: 'MU', flightNumber: 'MU3', aircraftActual: 'A359' },
    { id: 'cancelled', date: '2025-03-01', status: 'cancelled', from: 'PVG', to: 'SIN', marketingCarrier: 'FM', flightNumber: 'FM1', aircraftActual: 'B738' },
    { id: 'unknown', date: '2025-04-01', status: 'unknown', from: 'PVG', to: 'LHR', marketingCarrier: 'MU', flightNumber: 'MU4', aircraftActual: 'ZZZZ' },
  ],
  missions: [],
  wishes: [],
};

// What every surface that lights something reads: the four halls, both airline
// dimensions, the wall index and the headline totals.
const surfaces = flights => ({
  aircraft: collection(flights, aircraftRegistry(aircraftPack)),
  airline: collection(flights, airlineRegistry(airlinePack)),
  marketing: collection(flights, airlineRegistry(airlinePack, { dimension: 'marketing' })),
  airport: collection(flights, airportRegistry(airports)),
  wall: experienceIndex(flights),
  totals: stats(flights, airports),
});

test('v3 migrates to the current archive with identical collection states, denominators and wall tiles', () => {
  const before = surfaces(v3.flights);
  const migrated = normalizeArchive(v3, airports);
  // v4 added the facts and their three collections; v5 added the change-set
  // queue; v6 made a draft structured; v7 added the clock of a leg. A v3 file
  // migrates straight through to the current version.
  assert.equal(migrated.version, 7);
  assert.deepEqual(surfaces(migrated.flights), before);
  // The five statuses become five pairs of facts, and the pairs are exactly
  // what the old gate counted.
  const facts = Object.fromEntries(migrated.flights.map(row => [row.id, [row.occurrence, row.experience]]));
  assert.deepEqual(facts, {
    flown: ['operated', 'confirmed_by_traveller'],
    diverted: ['diverted', 'confirmed_by_traveller'],
    scheduled: ['unknown', 'unconfirmed'],
    cancelled: ['cancelled', 'unconfirmed'],
    unknown: ['unknown', 'unconfirmed'],
  });
  // A code outside the registry stays outside the denominator, before and after.
  assert.equal(before.aircraft.denominator, 2);
  assert.equal(migrated.flights.length, 5);
  assert.deepEqual(before.aircraft.unknown.map(row => row.code), ['ZZZZ']);
  // The migration is idempotent and adds four empty collections.
  assert.deepEqual(normalizeArchive(migrated, airports), migrated);
  assert.deepEqual([migrated.drafts, migrated.assertions, migrated.artifacts, migrated.changeSets], [[], [], [], []]);
});

test('a draft with no date, no airports and only a carrier name is stored, listed, edited and deleted, and lights nothing', () => {
  const memory = draft({ carrierHints: ['东航'] });
  assert.equal('date' in memory, false);
  assert.equal('from' in memory, false);
  assert.equal('to' in memory, false);
  const stored = restore({ ...blank(), drafts: [memory] }, airports);
  assert.equal(stored.drafts.length, 1);
  assert.deepEqual(stored.drafts[0].carrierHints, ['东航']);
  assert.equal(stored.drafts[0].status, 'draft');
  // Listed: the archive hands the draft back as it was written, timestamps and all.
  const listed = restore(stored, airports);
  assert.deepEqual(listed.drafts, stored.drafts);
  // Edited: a new text and an explicit write stamp.
  const edited = draft({ ...stored.drafts[0], text: '从杭州飞福冈，回来好像是东航', updatedAt: '2026-01-02T00:00:00.000Z' });
  const afterEdit = restore({ ...stored, drafts: [edited] }, airports);
  assert.equal(afterEdit.drafts[0].text, '从杭州飞福冈，回来好像是东航');
  assert.equal(afterEdit.drafts[0].updatedAt, '2026-01-02T00:00:00.000Z');
  assert.equal(afterEdit.drafts[0].createdAt, stored.drafts[0].createdAt);
  // Deleted.
  const afterDelete = restore({ ...afterEdit, drafts: [] }, airports);
  assert.deepEqual(afterDelete.drafts, []);
  // Lights nothing: the draft is not a leg, so no hall, no wall tile and no
  // total ever sees it.
  const empty = surfaces([]);
  assert.deepEqual(surfaces(afterEdit.flights), empty);
  assert.deepEqual(experienceIndex(afterEdit.drafts), experienceIndex([]));
  assert.equal(stats(afterEdit.flights, airports).flights, 0);
  assert.equal(collection(afterEdit.flights, aircraftRegistry(aircraftPack)).flown, 0);
});

test('a flight that operated does not unlock a collection while the passenger experience is unconfirmed', () => {
  const operated = flight({
    id: 'operated',
    date: '2025-05-01',
    from: 'PVG',
    to: 'SFO',
    marketingCarrier: 'MU',
    flightNumber: 'MU6',
    aircraftActual: 'A359',
    status: 'scheduled',
    occurrence: 'operated',
    experience: 'unconfirmed',
  }, airports);
  assert.equal(isConfirmed(operated), false);
  const view = collection([operated], aircraftRegistry(aircraftPack));
  assert.equal(view.flown, 0);
  assert.equal(view.legs.confirmed, 0);
  assert.equal(view.states.find(state => state.code === 'A359').state, 'pending');
  assert.equal(experienceIndex([operated]).aircraft.get('A359').experienced, 0);
  // A disputed experience is not a confirmed one either.
  const disputed = { ...operated, experience: 'disputed' };
  assert.equal(isConfirmed(disputed), false);
  // An artefact that names the traveller is evidence of presence.
  const evidenced = { ...operated, experience: 'evidenced' };
  assert.equal(isConfirmed(evidenced), true);
  assert.equal(collection([evidenced], aircraftRegistry(aircraftPack)).flown, 1);
  // And the traveller's own confirmation is the other way in.
  const confirmed = applyUserEdit(operated, { ...operated, status: 'flown', occurrence: undefined, experience: undefined }, airports);
  assert.equal(confirmed.experience, 'confirmed_by_traveller');
  assert.equal(collection([confirmed], aircraftRegistry(aircraftPack)).flown, 1);
});

test('planned and actual aircraft can differ, each with its own evidence, and only the actual type counts', () => {
  const leg = flight({
    id: 'swap',
    date: '2025-06-01',
    from: 'PVG',
    to: 'SFO',
    marketingCarrier: 'MU',
    flightNumber: 'MU7',
    aircraftPlanned: 'A359',
    aircraftActual: 'B738',
    status: 'flown',
  }, airports);
  const artifact = { id: 'art1', kind: 'image', origin: 'boarding-pass.jpg', receivedAt: '2026-01-01T00:00:00.000Z', contentSha256: digest };
  const archive = restore({
    ...blank(),
    flights: [leg],
    artifacts: [artifact],
    assertions: [
      { id: 'planned', subject: 'swap', field: 'aircraftPlanned', value: 'A359', verdict: 'user_confirmed', source: { kind: 'user' }, evidenceIds: ['art1'], retrievedAt: '2026-01-01T00:00:00.000Z' },
      { id: 'actual', subject: 'swap', field: 'aircraftActual', value: 'B738', verdict: 'source_verified', source: { kind: 'evidence', ref: 'provider:example' }, evidenceIds: ['art1'], retrievedAt: '2026-01-01T00:00:00.000Z', contentSha256: digest },
    ],
  }, airports);
  assert.equal(archive.assertions.length, 2);
  const view = collection(archive.flights, aircraftRegistry(aircraftPack));
  assert.equal(view.states.find(state => state.code === 'B738').state, 'flown');
  assert.equal(view.states.find(state => state.code === 'A359').state, 'missing');
  assert.equal(view.flown, 1);
  // The same swap with an unconfirmed experience lights nothing at all.
  const unconfirmed = restore({ ...archive, flights: [{ ...leg, experience: 'unconfirmed' }] }, airports);
  const dark = collection(unconfirmed.flights, aircraftRegistry(aircraftPack));
  assert.equal(dark.flown, 0);
  assert.deepEqual(dark.pending.map(state => state.code), ['B738']);
});

test('every assertion links an evidence record, and a verified one needs a digest', () => {
  const artifact = { id: 'art1', kind: 'pdf', receivedAt: '2026-01-01T00:00:00.000Z', contentSha256: digest };
  const base = { id: 'as1', subject: 'f1', field: 'aircraftActual', value: 'B789', verdict: 'user_confirmed', evidenceIds: ['art1'], retrievedAt: '2026-01-01T00:00:00.000Z' };
  const shell = { ...blank(), artifacts: [artifact] };
  const rejects = (archive, code) => assert.throws(() => restore(archive, airports), error => error instanceof SchemaError && error.code === code);
  rejects({ ...shell, assertions: [{ ...base, evidenceIds: [] }] }, 'assertion_without_evidence');
  rejects({ ...shell, assertions: [{ ...base, evidenceIds: undefined }] }, 'assertion_without_evidence');
  rejects({ ...shell, assertions: [{ ...base, evidenceIds: ['art2'] }] }, 'assertion_evidence_unknown');
  rejects({ ...shell, assertions: [{ ...base, verdict: 'source_verified' }] }, 'assertion_digest_required');
  rejects({ ...shell, assertions: [{ ...base, verdict: 'source_verified', contentSha256: 'abc' }] }, 'invalid_field');
  rejects({ ...shell, drafts: [{ id: 'd1', artifactIds: ['art2'] }] }, 'draft_artifact_unknown');
  // A claim that cites the record it rests on is accepted, digest or not: only
  // "verified" has to be checkable later.
  assert.equal(restore({ ...shell, assertions: [base] }, airports).assertions.length, 1);
  assert.equal(restore({ ...shell, assertions: [{ ...base, verdict: 'source_verified', contentSha256: digest }] }, airports).assertions[0].verdict, 'source_verified');
});

test('the facts follow the traveller: a status change re-derives them, an edit that leaves the status alone keeps them', () => {
  const evidenced = flight({
    id: 'e1',
    date: '2025-07-01',
    from: 'PVG',
    to: 'SFO',
    marketingCarrier: 'MU',
    flightNumber: 'MU8',
    aircraftActual: 'A359',
    status: 'scheduled',
    occurrence: 'operated',
    experience: 'evidenced',
  }, airports);
  // The form states no facts, so an edit of the seat keeps what evidence set.
  const seat = applyUserEdit(evidenced, { ...evidenced, seat: '12A', occurrence: undefined, experience: undefined }, airports);
  assert.equal(seat.occurrence, 'operated');
  assert.equal(seat.experience, 'evidenced');
  assert.equal(seat.seat, '12A');
  assert.deepEqual(seat.mergeLog.at(-1).changed, ['seat']);
  // Changing the status is the traveller's own statement, so the facts follow it.
  const cancelled = applyUserEdit(evidenced, { ...evidenced, status: 'cancelled', occurrence: undefined, experience: undefined }, airports);
  assert.equal(cancelled.occurrence, 'cancelled');
  assert.equal(cancelled.experience, 'unconfirmed');
  assert.equal(isConfirmed(cancelled), false);
  // A form that states a fact keeps it: the traveller may contradict the status.
  const stated = applyUserEdit(evidenced, { ...evidenced, status: 'cancelled', experience: 'confirmed_by_traveller' }, airports);
  assert.equal(stated.experience, 'confirmed_by_traveller');
  assert.equal(isConfirmed(stated), true);
});

test('an import that states nothing never erases a fact that evidence recorded', () => {
  const evidenced = flight({
    id: 'e2',
    date: '2025-08-01',
    from: 'PVG',
    to: 'SFO',
    marketingCarrier: 'MU',
    flightNumber: 'MU9',
    aircraftActual: 'A359',
    status: 'flown',
    occurrence: 'operated',
    experience: 'evidenced',
  }, airports);
  const row = { date: '2025-08-01', from: 'PVG', to: 'SFO', marketingCarrier: 'MU', flightNumber: 'MU9', seat: '14C' };
  const merged = mergeFlights([evidenced], [row], airports, { source: { kind: 'import', ref: 'batch' } });
  assert.equal(merged.updated, 1);
  assert.equal(merged.flights[0].occurrence, 'operated');
  assert.equal(merged.flights[0].experience, 'evidenced');
  assert.equal(merged.flights[0].seat, '14C');
  // A row that says the flight was cancelled is a statement about the status,
  // and an import never overwrites the traveller's own status.
  const cancelled = mergeFlights([evidenced], [{ ...row, status: 'cancelled' }], airports, { source: { kind: 'import', ref: 'batch-2' } });
  assert.equal(cancelled.flights[0].status, 'flown');
  assert.equal(cancelled.flights[0].experience, 'evidenced');
  // An evidence row that carries a weaker fact is ignored on that field only.
  const weak = mergeFlights([evidenced], [{ ...row, occurrence: 'unknown', experience: 'unconfirmed' }], airports, { source: { kind: 'evidence', ref: 'provider' } });
  assert.equal(weak.flights[0].occurrence, 'operated');
  assert.equal(weak.flights[0].experience, 'evidenced');
  // A stronger fact is taken from an evidence row over a leg that evidence
  // itself recorded. A leg the traveller wrote is only changed by the traveller.
  const recorded = { ...evidenced, id: 'e3', source: { kind: 'evidence', ref: 'provider' } };
  const stronger = mergeFlights([recorded], [{ ...row, occurrence: 'diverted' }], airports, { source: { kind: 'evidence', ref: 'provider-2' } });
  assert.equal(stronger.flights[0].occurrence, 'diverted');
  const untouched = mergeFlights([evidenced], [{ ...row, occurrence: 'diverted' }], airports, { source: { kind: 'evidence', ref: 'provider-3' } });
  assert.equal(untouched.flights[0].occurrence, 'operated');
});

test('a v4 archive exports a v3 file that an older build can read without losing a v3 field', () => {
  const archive = restore({
    ...blank(),
    flights: [flight({ id: 'f1', date: '2025-01-01', from: 'PVG', to: 'SFO', marketingCarrier: 'MU', flightNumber: 'MU1', aircraftActual: 'A359', status: 'flown', note: 'window' }, airports)],
    drafts: [draft({ carrierHints: ['MU'] })],
  }, airports);
  const v3file = downgradeArchive(archive, { to: 3 });
  assert.equal(v3file.version, 3);
  assert.deepEqual(Object.keys(v3file).sort(), ['audit', 'flights', 'missions', 'version', 'wishes']);
  assert.equal('occurrence' in v3file.flights[0], false);
  assert.equal('experience' in v3file.flights[0], false);
  assert.equal(v3file.flights[0].note, 'window');
  // Every v3 field survives; the v4-only collections are empty in the file, so
  // a build that has never heard of them reads the same legs.
  const back = normalizeArchive(v3file, airports);
  assert.deepEqual(back.flights, archive.flights);
  assert.deepEqual(back.missions, archive.missions);
  assert.deepEqual(back.wishes, archive.wishes);
  assert.deepEqual(back.audit, archive.audit);
  assert.deepEqual([back.drafts, back.assertions, back.artifacts], [[], [], []]);
});
