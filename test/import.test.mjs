import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { blank, flight, parseTable } from '../src/core.mjs';
import { applyImport, detectAdapter, importReport, previewImport, resolveMapping } from '../src/import.mjs';
import { approveAndCommit } from '../src/changes.mjs';

const airports = new Map(JSON.parse(readFileSync('data/airports.json')).map(row => [row[0], row]));
const existingRow = { id: 'existing', date: '2025-01-01', from: 'PVG', to: 'SFO', airline: 'MU', aircraft: 'B789', number: 'MU1', status: 'flown' };
const csv = lines => lines.join('\r\n');

test('parseTable handles BOM, CRLF and quoted commas', () => {
  const table = parseTable('\uFEFFDate,From,To,Note\r\n2025-01-01,PVG,SFO,"a,b"\r\n');
  assert.deepEqual(table.headers, ['Date', 'From', 'To', 'Note']);
  assert.deepEqual(table.rows, [{ Date: '2025-01-01', From: 'PVG', To: 'SFO', Note: 'a,b' }]);
});

test('adapter detection covers v2, v1, OpenFlights and generic profiles', () => {
  assert.equal(detectAdapter(['date', 'from', 'to', 'marketingCarrier', 'flightNumber']).id, 'aerion-v2');
  assert.equal(detectAdapter(['date', 'from', 'to', 'airline', 'aircraft', 'number']).id, 'aerion-v1');
  assert.equal(detectAdapter(['Date', 'Flight', 'From', 'To', 'Airline']).id, 'openflights');
  assert.equal(detectAdapter(['date', 'from', 'to', 'carrier']).id, 'generic-profile');
  assert.equal(detectAdapter(['whatever', 'else']), null);
});

test('Chinese and aliased headers resolve without code changes', () => {
  const mapping = resolveMapping(['日期', '出发', '到达', '航司', '航班号', '机型', '舱位', '座位', '备注']);
  assert.deepEqual(mapping, {
    date: '日期',
    from: '出发',
    to: '到达',
    marketingCarrier: '航司',
    flightNumber: '航班号',
    aircraftActual: '机型',
    cabin: '舱位',
    seat: '座位',
    note: '备注',
  });
});

test('explicit mapping imports arbitrary headers', () => {
  const table = parseTable(csv(['Day,Departure,Arrival,AirlineCode,FlightNo,Equipment', '2025-02-02,PVG,SFO,MU,MU2,A359']));
  const override = { date: 'Day', from: 'Departure', to: 'Arrival', marketingCarrier: 'AirlineCode', flightNumber: 'FlightNo', aircraftActual: 'Equipment' };
  const preview = previewImport([], table, airports, { mapping: resolveMapping(table.headers, override), source: 'custom.csv' });
  assert.equal(preview.added, 1);
  assert.equal(preview.invalid.length, 0);
  assert.equal(preview.missing.length, 0);
  assert.equal(preview.flights[0].marketingCarrier, 'MU');
  assert.equal(preview.flights[0].aircraftActual, 'A359');
});

test('the preview states what would be proposed, and filing it writes no leg', () => {
  const existing = [flight(existingRow, airports)];
  const before = JSON.stringify(existing);
  const table = parseTable(csv([
    'date,from,to,airline,aircraft,number,status',
    '2025-03-03,PVG,HKG,CX,A359,CX1,flown',
    '2025-01-01,PVG,SFO,MU,B789,MU1,flown',
    '2025-04-04,PVG,ZZZZ,MU,A320,MU3,flown',
    '2025-05-05,PVG,SIN,SQ,A359,SQ1,teleported',
  ]));
  const preview = previewImport(existing, table, airports, { source: 'mixed.csv' });
  assert.equal(preview.total, 4);
  assert.equal(preview.added, 1);
  assert.equal(preview.duplicates, 1);
  assert.equal(preview.invalid.length, 2);
  assert.equal(preview.accepted, preview.added + preview.updated + preview.duplicates);
  assert.equal(preview.invalid[0].row, 3);
  assert.equal(preview.invalid[0].column, 'to');
  assert.equal(preview.invalid[1].column, 'status');
  assert.equal(preview.items.length, preview.added + preview.updated);
  assert.equal(JSON.stringify(existing), before, 'a preview writes nothing');
  // Filing the proposal writes no leg; approving it writes exactly what the
  // preview said it would.
  const filed = applyImport({ ...blank(), flights: existing }, preview, { sha256: 'a'.repeat(64), now: '2026-01-01T00:00:00.000Z' });
  assert.equal(filed.outcome, 'proposed');
  assert.equal(filed.state.flights, existing);
  const applied = approveAndCommit(filed.state, filed.changeSet.id, { airports, now: '2026-01-02T00:00:00.000Z' });
  assert.equal(applied.outcome, 'applied');
  assert.equal(applied.state.flights.length, existing.length + preview.added);
  assert.equal(JSON.stringify(existing), before);
});

test('importing the same file twice proposes nothing twice', () => {
  const table = parseTable(csv(['date,from,to,airline,aircraft,number', '2025-03-03,PVG,HKG,CX,A359,CX1']));
  const first = previewImport([], table, airports, { source: 'same.csv' });
  const filed = applyImport(blank(), first, { sha256: 'b'.repeat(64), now: '2026-01-01T00:00:00.000Z' });
  assert.equal(first.added, 1);
  assert.equal(filed.outcome, 'proposed');
  const replay = applyImport(filed.state, previewImport(filed.state.flights, table, airports, { source: 'same.csv' }), { sha256: 'b'.repeat(64), now: '2026-01-02T00:00:00.000Z' });
  assert.equal(replay.outcome, 'duplicate');
  assert.equal(replay.state.changeSets.length, 1);
  assert.equal(replay.state.flights.length, 0, 'a replay writes no leg');
  const applied = approveAndCommit(filed.state, filed.changeSet.id, { airports, now: '2026-01-03T00:00:00.000Z' });
  assert.equal(applied.state.flights.length, 1);
  const second = previewImport(applied.state.flights, table, airports, { source: 'same.csv' });
  assert.equal(second.added, 0);
  assert.equal(second.duplicates, 1);
  assert.equal(applyImport(applied.state, second, { sha256: 'b'.repeat(64) }).outcome, 'nothing_to_propose');
});

test('a row that contradicts a recorded operator is a conflict, never merged', () => {
  const existing = [flight({ ...existingRow, operatingCarrier: 'MU', source: { kind: 'import', ref: 'old.csv' } }, airports)];
  const table = parseTable(csv([
    'date,from,to,airline,operatingCarrier,aircraft,number,status',
    '2025-01-01,PVG,SFO,MU,FM,B789,MU1,flown',
    '2025-01-01,PVG,SFO,MU,,A359,MU1,flown',
  ]));
  const preview = previewImport(existing, table, airports, { source: 'conflict.csv' });
  assert.equal(preview.conflicts.length, 1);
  assert.equal(preview.conflicts[0].row, 1);
  assert.equal(preview.conflicts[0].column, 'operatingCarrier');
  assert.equal(preview.conflicts[0].existingValue, 'MU');
  assert.equal(preview.conflicts[0].incomingValue, 'FM');
  assert.equal(preview.added, 0);
  assert.equal(preview.updated, 1);
  assert.equal(preview.accepted, 1);
  assert.equal(preview.invalid.length, 0);
  assert.equal(preview.flights[0].operatingCarrier, 'MU');
  assert.equal(preview.flights[0].aircraftActual, 'A359');
  const report = importReport(preview, { at: '2026-01-01T00:00:00.000Z' });
  assert.equal(report.counts.conflicts, 1);
  assert.equal(report.conflicts[0].code, 'flight_conflict');
});

test('rows without a status stay pending and the preview says so', () => {
  const table = parseTable(csv(['date,from,to,airline,number', '2025-03-03,PVG,HKG,CX,CX1', '2025-03-04,PVG,HKG,CX,CX2']));
  const preview = previewImport([], table, airports, { source: 'pending.csv' });
  assert.equal(preview.added, 2);
  assert.equal(preview.pendingUnknown, 2);
  assert.ok(preview.warnings.some(w => w.includes('2 条导入记录状态为待确认')));
  assert.ok(preview.flights.every(f => f.status === 'unknown'));
  assert.equal(importReport(preview).counts.pendingUnknown, 2);
});

test('a status column is translated by label and never guessed', () => {
  const table = parseTable(csv([
    '日期,出发,到达,航司,航班号,状态',
    '2025-03-03,PVG,HKG,CX,CX1,已飞',
    '2025-03-04,PVG,HKG,CX,CX2,计划',
    '2025-03-05,PVG,HKG,CX,CX3,completed',
  ]));
  const preview = previewImport([], table, airports, { source: 'labels.csv' });
  assert.equal(preview.added, 2);
  assert.equal(preview.invalid.length, 1);
  assert.equal(preview.invalid[0].column, 'status');
  assert.equal(preview.flights[0].status, 'flown');
  assert.equal(preview.flights[1].status, 'scheduled');
  assert.equal(preview.pendingUnknown, 0);
});

test('a forced save failure leaves the archive untouched', async () => {
  const state = { ...blank(), flights: [flight(existingRow, airports)] };
  const before = JSON.stringify(state);
  const table = parseTable(csv(['date,from,to,airline,aircraft,number', '2025-03-03,PVG,HKG,CX,A359,CX1']));
  const preview = previewImport(state.flights, table, airports, { source: 'transaction.csv' });
  const repository = { async saveLocked() { throw Error('disk full'); } };
  await assert.rejects(() => repository.saveLocked(applyImport(state, preview).state), /disk full/);
  assert.equal(JSON.stringify(state), before);
  assert.equal(state.flights.length, 1);
  assert.equal(state.changeSets.length, 0);
});

test('missing required mapping disables apply and is explained', () => {
  const table = parseTable(csv(['Departure,Arrival', 'PVG,SFO']));
  const preview = previewImport([], table, airports, { mapping: resolveMapping(table.headers) });
  assert.deepEqual(preview.missing, ['date']);
  assert.ok(preview.warnings.some(w => w.includes('date')));
  assert.equal(preview.added, 0);
});

test('report cites the source hash and keeps a bounded sample', () => {
  const table = parseTable(csv(['date,from,to,airline,aircraft,number', '2025-03-03,PVG,HKG,CX,A359,CX1']));
  const preview = previewImport([], table, airports, { source: 'report.csv' });
  const report = importReport(preview, { sha256: 'a'.repeat(64), at: '2026-01-01T00:00:00.000Z' });
  assert.equal(report.kind, 'aerion-import-report');
  assert.equal(report.version, 2);
  assert.equal(report.counts.proposed, 1);
  assert.equal(report.source, 'report.csv');
  assert.equal(report.sha256, 'a'.repeat(64));
  assert.equal(report.counts.added, 1);
  assert.equal(report.sample.length, 1);
});

test('duplicate ids are reported, not silently dropped', () => {
  const table = parseTable(csv(['id,date,from,to,number', 'same,2025-01-01,PVG,SFO,MU1', 'same,2025-01-02,PVG,HKG,MU2']));
  const preview = previewImport([], table, airports, { source: 'ids.csv' });
  assert.equal(preview.added, 1);
  assert.equal(preview.invalid.length, 1);
  assert.equal(preview.invalid[0].row, 2);
  assert.equal(preview.invalid[0].column, 'id');
  assert.match(preview.invalid[0].error, /Duplicate flight id/);
});

test('10k rows parse and preview within the provisional budget', () => {
  const lines = ['date,from,to,airline,aircraft,number'];
  for (let i = 0; i < 10000; i++) lines.push(`2025-06-${String((i % 28) + 1).padStart(2, '0')},PVG,SFO,MU,B789,BU${i}`);
  const start = performance.now();
  const table = parseTable(csv(lines));
  const preview = previewImport([], table, airports, { source: '10k.csv' });
  const elapsed = performance.now() - start;
  assert.equal(preview.added, 10000);
  assert.equal(preview.invalid.length, 0);
  assert.ok(elapsed < 5000, `10k import preview took ${elapsed.toFixed(0)}ms (provisional budget 5000ms)`);
});

test('export-with-files zip restores metadata and hashes on a fresh profile', async () => {
  const { normalizeArchive } = await import('../src/schema.mjs');
  const { sha256Hex } = await import('../src/profile-schema.mjs');
  const { buildExportZip, makeLocalMetadata, parseExportZip, withAttachment } = await import('../src/artefacts.mjs');
  const data = new Uint8Array([37, 80, 78, 71, 1, 2, 3, 4]);
  const metadata = makeLocalMetadata({ id: 'art_' + '9'.repeat(32), legId: 'leg-1', contentType: 'image/png', bytes: data.length, sha256: sha256Hex(data), now: '2026-12-19T00:00:00.000Z' });
  const state = { ...withAttachment(blank(), metadata, metadata.receivedAt), flights: [flight(existingRow, airports)] };
  const zip = buildExportZip({ state, files: new Map([[metadata.id, { bytes: data }]]) });
  const parsed = parseExportZip(zip);
  const restored = normalizeArchive(parsed.archive, airports);
  assert.equal(restored.flights.length, 1);
  assert.equal(restored.artifacts.length, 1);
  assert.equal(restored.artifacts[0].contentSha256, metadata.contentSha256);
  assert.equal(sha256Hex(parsed.files.get(metadata.id).bytes), metadata.contentSha256);
  assert.equal(parsed.files.get(metadata.id).fileName, 'artefacts/' + metadata.id + '.png');
});

const flightyCSV = readFileSync('test/fixtures/flighty-synthetic.csv', 'utf8');

test('Flighty maps a dated export by name and approval preserves overnight times without confirming travel', () => {
  const state = blank();
  const before = JSON.stringify(state);
  const preview = previewImport(state.flights, parseTable(flightyCSV), airports);
  assert.equal(preview.adapter, 'flighty');
  assert.equal(preview.added, 1);
  assert.equal(preview.pendingUnknown, 1);
  assert.ok(preview.warnings.includes('未映射列：Extra'));
  assert.ok(preview.warnings.includes('未映射列：Gate Departure (Actual)'));
  assert.ok(!JSON.stringify(preview).includes('PRIVATE'));
  assert.equal(JSON.stringify(state), before);
  const filed = applyImport(state, preview);
  assert.equal(filed.state.flights.length, 0);
  const approved = approveAndCommit(filed.state, filed.changeSet.id, { airports });
  assert.equal(approved.outcome, 'applied');
  const [leg] = approved.state.flights;
  for (const [field, value] of Object.entries({
    flightNumber: 'MU123', cabin: 'W', registration: 'B-TEST', departureTime: '23:00',
    arrivalDate: '2025-01-02', arrivalTime: '01:30', status: 'unknown', note: 'one, two',
  })) {
    assert.equal(preview.samples[0][field], value);
    assert.equal(leg[field], value);
  }
});

test('Flighty rejects renamed required columns even when generic aliases exist', () => {
  for (const [column, alias] of [['Date', 'Day'], ['From', 'Origin'], ['To', 'Destination']]) {
    const table = parseTable(flightyCSV.replace(column, alias));
    assert.throws(() => previewImport([], table, airports), { code: 'flightyColumn', column });
  }
});

test('Flighty respects cancellations, manual time selection and invalid local timestamps', () => {
  const table = parseTable(flightyCSV.replace('false', 'true').replace('PREMIUM_ECONOMY', 'Business'));
  const mapping = resolveMapping(table.headers, { departureTime: 'Gate Departure (Actual)' });
  const preview = previewImport([], table, airports, { mapping });
  assert.equal(preview.flights[0].status, 'cancelled');
  assert.equal(preview.flights[0].departureTime, '23:25');
  assert.equal(preview.flights[0].cabin, 'J');
  table.rows[0][mapping.departureTime] += 'Z';
  assert.equal(previewImport([], table, airports, { mapping }).invalid.length, 1);
});
