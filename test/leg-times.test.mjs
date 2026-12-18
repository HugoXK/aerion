// Schema v7: the clock of a leg. A time is a local clock reading someone
// stated, never an instant this build derived. Every assertion here is an
// acceptance line of issue #108, so a regression in the gate is a failed test
// rather than a silently invented departure.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { applyUserEdit, blank, flight, parseCSV, toCSV } from '../src/core.mjs';
import { SchemaError, downgradeArchive, flightKey, normalizeArchive } from '../src/schema.mjs';
import { collection, stats as ledgerStats } from '../src/domain/collection.mjs';
import { aircraftRegistry, airlineRegistry } from '../src/domain/registry.mjs';
import { approveAndCommit, editChange } from '../src/changes.mjs';
import { fileIngest, parseItinerary, planIngest } from '../src/ingest.mjs';
import { previewImport } from '../src/import.mjs';

const root = new URL('..', import.meta.url);
const airports = new Map(JSON.parse(readFileSync(new URL('data/airports.json', root))).map(row => [row[0], row]));
const index = JSON.parse(readFileSync(new URL('data/search-index.json', root), 'utf8')).airports;
const aircraft = JSON.parse(readFileSync(new URL('data/registry/aircraft.json', root), 'utf8')).types;
const carriers = JSON.parse(readFileSync(new URL('data/catalogue/airlines.json', root), 'utf8')).rows;
const NOW = '2026-12-18T00:00:00.000Z';
const python = process.env.PYTHON || 'python3';
const parse = text => parseItinerary(text, { index, airports, carriers, aircraft, now: NOW });
const plan = (state, parsed) => planIngest(state, parsed, { airports, now: NOW });
const LEG = { id: 'f1', date: '2025-03-01', from: 'PVG', to: 'SFO', marketingCarrier: 'MU', flightNumber: '5101', status: 'flown' };
const CLOCK = { departureTime: '08:30', arrivalTime: '11:05', arrivalDate: '2025-03-02', departureZone: 'Asia/Shanghai', arrivalZone: 'America/Los_Angeles' };

test('a clock time is stored as HH:MM, and nothing else is a clock time', () => {
  assert.equal(flight({ ...LEG, departureTime: '8:30' }, airports).departureTime, '08:30');
  assert.equal(flight({ ...LEG, arrivalTime: '23:59' }, airports).arrivalTime, '23:59');
  assert.equal(flight({ ...LEG, departureTime: ' 8:30 ' }, airports).departureTime, '08:30', 'the value is trimmed before it is read');
  assert.equal(flight({ ...LEG, departureTime: '' }, airports).departureTime, undefined, 'an empty input is absent, not an error');
  for (const bad of ['08:30:00', '24:00', '8:30 AM', '08:30+08:00', '0830', '08:60', 'T08:30']) {
    assert.throws(() => flight({ ...LEG, departureTime: bad }, airports), error => error instanceof SchemaError && error.code === 'invalid_field' && error.details.path === 'departureTime' && error.details.reason === 'time', `accepts ${JSON.stringify(bad)}`);
  }
});

test('a zone is a name someone stated; an offset is not a zone', () => {
  for (const zone of ['Asia/Shanghai', 'America/New_York', 'America/Argentina/Buenos_Aires', 'UTC', 'EST5EDT', 'Etc/GMT+8', 'NZ-CHAT']) {
    assert.equal(flight({ ...LEG, departureZone: zone }, airports).departureZone, zone);
  }
  assert.equal(flight({ ...LEG, departureZone: ' Asia/Shanghai ' }, airports).departureZone, 'Asia/Shanghai');
  for (const zone of ['UTC+8', '+08:00', '08:00', 'Asia/ Shanghai', 'Asia//Shanghai', 'Asia/Shanghai/Extra/Deep', 'Asia/上海']) {
    assert.throws(() => flight({ ...LEG, departureZone: zone }, airports), error => error.code === 'invalid_field' && error.details.reason === 'zone', `accepts ${JSON.stringify(zone)}`);
  }
});

test('an arrival date is stated only when the leg lands on another day', () => {
  assert.equal(flight({ ...LEG, arrivalDate: '2025-03-02' }, airports).arrivalDate, '2025-03-02');
  assert.equal(flight({ ...LEG, arrivalDate: '2025-03-01' }, airports).arrivalDate, undefined, 'a date that repeats the departure says nothing');
  assert.throws(
    () => flight({ ...LEG, arrivalDate: '2025-02-28' }, airports),
    error => error.code === 'invalid_field' && error.details.path === 'arrivalDate' && error.details.reason === 'before_departure',
  );
});

test('a v6 archive migrates to v7 with the same identity key, and the clock is optional', () => {
  const migrated = normalizeArchive({ version: 6, flights: [LEG], missions: [] }, airports);
  assert.equal(migrated.version, 7);
  assert.equal(flightKey(migrated.flights[0]), '2025-03-01|PVG|SFO|MU|5101');
  for (const key of Object.keys(CLOCK)) assert.equal(key in migrated.flights[0], false, `a v6 leg has no ${key}`);
  const timed = flight({ ...LEG, ...CLOCK }, airports);
  assert.equal(flightKey(timed), flightKey(migrated.flights[0]), 'a clock never enters the identity key');
  const down = downgradeArchive(normalizeArchive({ version: 7, flights: [{ ...LEG, ...CLOCK }], missions: [] }, airports), { to: 6 });
  assert.equal(down.version, 6);
  for (const key of Object.keys(CLOCK)) assert.equal(key in down.flights[0], false, `the v6 export drops ${key}`);
  assert.equal(down.flights[0].marketingCarrier, 'MU');
  assert.equal(flightKey(normalizeArchive(down, airports).flights[0]), flightKey(migrated.flights[0]));
});

test('the Python runtime migrates and normalizes a clock exactly as the JavaScript one does', async () => {
  const archive = { version: 6, flights: [{ ...LEG, ...CLOCK }], missions: [] };
  const dir = await mkdtemp(join(tmpdir(), 'aerion-leg-times-'));
  try {
    const file = join(dir, 'v6-with-clock.json');
    await writeFile(file, JSON.stringify(archive));
    const result = spawnSync(python, ['server/validate_cli.py', file], { cwd: new URL('.', root).pathname, encoding: 'utf8', timeout: 60000, maxBuffer: 16 * 1024 * 1024 });
    assert.equal(result.error, undefined, result.error?.message);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.deepEqual(JSON.parse(result.stdout).state, normalizeArchive(archive, airports));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a clock time changes no collection, no denominator and no state', () => {
  const plain = flight(LEG, airports);
  const timed = flight({ ...LEG, ...CLOCK }, airports);
  assert.deepEqual(collection([timed], aircraftRegistry()), collection([plain], aircraftRegistry()));
  assert.deepEqual(collection([timed], airlineRegistry()), collection([plain], airlineRegistry()));
  assert.deepEqual(ledgerStats([timed], airports), ledgerStats([plain], airports));
  for (const key of ['status', 'occurrence', 'experience']) assert.equal(timed[key], plain[key]);
  // The traveller's own edit keeps a stated clock and drops one they cleared.
  const kept = applyUserEdit(timed, { ...timed, departureTime: '09:00', occurrence: undefined, experience: undefined }, airports, { now: NOW });
  assert.equal(kept.departureTime, '09:00');
  const cleared = applyUserEdit(timed, { ...timed, departureTime: '', occurrence: undefined, experience: undefined }, airports, { now: NOW });
  assert.equal('departureTime' in cleared, false);
  assert.equal(cleared.arrivalTime, '11:05');
});

test('a pasted line proposes its clock with the words it came from, and writes nothing until approved', () => {
  const parsed = parse([
    '2025-03-01 08:30 MU5101 PVG → PEK',
    '2025-03-01 MU5102 PVG → HKG 出发时间 09:00 到达时间 12:30',
    '2025-03-01 23:40 MU5103 PEK → PVG 2025-03-02 01:05',
  ].join('\n'));
  assert.equal(parsed.segments.length, 3);
  assert.deepEqual(parsed.segments.map(segment => segment.fields.departureTime), ['08:30', '09:00', '23:40']);
  assert.deepEqual(parsed.segments.map(segment => segment.fields.arrivalTime), [undefined, '12:30', '01:05']);
  assert.equal(parsed.segments[2].fields.arrivalDate, '2025-03-02');
  const spans = parsed.segments[0].spans.filter(span => span.field === 'departureTime');
  assert.deepEqual(spans.map(span => [span.value, span.quote]), [['08:30', '08:30']]);
  const preview = plan(blank(), parsed);
  assert.equal(preview.items.length, 3);
  assert.equal(blank().flights.length, 0);
  const filed = fileIngest(blank(), preview, { now: NOW });
  assert.equal(filed.outcome, 'proposed');
  assert.equal(filed.state.flights.length, 0, 'a proposal is not a leg');
  assert.ok(filed.state.drafts[0].provenance.some(span => span.field === 'departureTime' && span.value === '08:30'));
  assert.doesNotThrow(() => normalizeArchive(filed.state, airports));
  const committed = approveAndCommit(filed.state, filed.changeSet.id, { airports, now: NOW });
  assert.equal(committed.outcome, 'applied');
  assert.equal(committed.state.flights.length, 3);
  const overnight = committed.state.flights.find(row => row.flightNumber === '5103');
  assert.deepEqual([overnight.departureTime, overnight.arrivalTime, overnight.arrivalDate], ['23:40', '01:05', '2025-03-02']);
  assert.equal(overnight.status, 'unknown', 'a time never confirms a leg');
});

test('a time that is not a leg time is reported, never guessed', () => {
  const duration = parse('2025-03-01 MU5101 PVG → PEK 飞行时间 2:30').segments[0];
  assert.equal(duration.fields.departureTime, undefined);
  assert.equal(duration.fields.arrivalTime, undefined);
  assert.ok(duration.warnings.some(warning => warning.includes('时长')));
  const offset = parse('2025-03-01 MU5101 PVG → PEK 08:30+08:00').segments[0];
  assert.equal(offset.fields.departureTime, undefined);
  assert.ok(offset.warnings.some(warning => warning.includes('时区偏移')));
  const meridiem = parse('2025-03-01 MU5101 PVG → PEK 13:30 PM').segments[0];
  assert.equal(meridiem.fields.departureTime, undefined);
  assert.ok(meridiem.warnings.some(warning => warning.includes('读法不明')));
  const seconds = parse('2025-03-01 MU5101 PVG → PEK 08:30:00 11:05:00').segments[0];
  assert.equal(seconds.fields.departureTime, undefined);
  assert.equal(seconds.fields.arrivalTime, undefined);
  assert.equal(seconds.warnings.filter(warning => warning.includes('带秒')).length, 2);
  const secondsWithOffset = parse('2025-03-01 MU5101 PVG → PEK 08:30:00+08:00').segments[0];
  assert.equal(secondsWithOffset.fields.departureTime, undefined, 'the clock inside an offset is never a second time');
  assert.equal(secondsWithOffset.warnings.length, 1);
  const bare = parse('2025-03-01 MU5101 PVG → PEK 08:30 11:05').segments[0];
  assert.deepEqual([bare.fields.departureTime, bare.fields.arrivalTime], ['08:30', '11:05']);
  assert.equal(bare.warnings.filter(warning => warning.includes('请确认它是时刻')).length, 2);
});

test('the CSV keeps the clock columns and an old CSV still imports unchanged', () => {
  const row = { ...LEG, ...CLOCK, note: '' };
  const csv = toCSV([row]);
  const headers = csv.split('\r\n')[0].split(',');
  assert.deepEqual(headers.slice(-5), ['departureTime', 'arrivalTime', 'arrivalDate', 'departureZone', 'arrivalZone']);
  const back = parseCSV(csv);
  assert.deepEqual([back[0].departureTime, back[0].arrivalTime, back[0].arrivalDate, back[0].departureZone, back[0].arrivalZone], ['08:30', '11:05', '2025-03-02', 'Asia/Shanghai', 'America/Los_Angeles']);
  const old = parseCSV('date,from,to,marketingCarrier,flightNumber,status\r\n2025-03-01,PVG,SFO,MU,5101,flown');
  const preview = previewImport(blank().flights, { headers: ['date', 'from', 'to', 'marketingCarrier', 'flightNumber', 'status'], rows: old }, airports, { now: NOW });
  assert.deepEqual(preview.missing, []);
  assert.equal(preview.added, 1);
  assert.equal(preview.invalid.length, 0);
  const proposed = preview.flights[0];
  for (const key of Object.keys(CLOCK)) assert.equal(key in proposed, false, `an old CSV proposes no ${key}`);
  assert.equal(proposed.status, 'flown');
  // A column that is present is validated by the schema, never guessed here.
  const broken = previewImport(blank().flights, { headers: ['date', 'from', 'to', 'departureTime'], rows: [{ date: '2025-03-01', from: 'PVG', to: 'SFO', departureTime: '0830' }] }, airports, { now: NOW });
  assert.equal(broken.invalid.length, 1);
});

test('a proposal can carry a clock field, and an unknown field is still refused', () => {
  const parsed = parse('2025-03-01 08:30 MU5101 PVG → PEK');
  // A leg that is already in the archive: the value is checked against the
  // field's own rule while the traveller is looking at it.
  const state = { ...blank(), flights: [flight({ ...LEG, to: 'PEK' }, airports)] };
  const filed = fileIngest(state, plan(state, parsed), { now: NOW });
  assert.equal(filed.changeSet.items[0].legId, state.flights[0].id);
  const edited = editChange(filed.state, filed.changeSet.id, 0, 'departureTime', '9:05', { airports, now: NOW });
  assert.equal(edited.outcome, 'edited');
  const change = edited.state.changeSets[0].items[0].changes.find(row => row.field === 'departureTime');
  assert.deepEqual([change.to, change.edited], ['09:05', true]);
  assert.throws(() => editChange(filed.state, filed.changeSet.id, 0, 'duration', '2:30', { airports, now: NOW }), error => error.code === 'invalid_field');
  assert.throws(() => editChange(filed.state, filed.changeSet.id, 0, 'departureTime', '24:00', { airports, now: NOW }), error => error.details.reason === 'time');
  assert.throws(() => editChange(filed.state, filed.changeSet.id, 0, 'departureZone', 'UTC+8', { airports, now: NOW }), error => error.details.reason === 'zone');
  // A leg the proposal would create: the queue keeps what was typed and the
  // approval is the gate. This is how every field behaves today, so a clock
  // value that cannot be written is refused there rather than at the edit.
  const fresh = fileIngest(blank(), plan(blank(), parsed), { now: NOW });
  const typed = editChange(fresh.state, fresh.changeSet.id, 0, 'departureTime', '9:05', { airports, now: NOW });
  assert.equal(typed.state.changeSets[0].items[0].changes.find(row => row.field === 'departureTime').to, '9:05');
  const applied = approveAndCommit(typed.state, fresh.changeSet.id, { airports, now: NOW });
  assert.equal(applied.outcome, 'applied');
  assert.equal(applied.state.flights[0].departureTime, '09:05');
  const bad = editChange(fresh.state, fresh.changeSet.id, 0, 'departureTime', '24:00', { airports, now: NOW });
  const refused = approveAndCommit(bad.state, fresh.changeSet.id, { airports, now: NOW });
  assert.equal(refused.outcome, 'conflicted');
  assert.equal(refused.state.flights.length, 0, 'a clock value that cannot be written writes nothing');
});
