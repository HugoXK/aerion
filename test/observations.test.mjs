import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { crc32 } from 'node:zlib';
import {
  COLUMNS,
  EQUIPMENT_MAPPED,
  EQUIPMENT_UNKNOWN,
  assertUpstreamRevision,
  buildPart,
  equipmentFor,
  indexTotals,
  milesToKm,
  monthLabel,
  parseDelimited,
  parseMonth,
  parseT100Csv,
  partErrors,
  previousMonths,
  readZip,
  unpackRow,
  zipText,
} from '../scripts/lib/observations.mjs';

const ROOT = new URL('..', import.meta.url);
const sha256 = value => createHash('sha256').update(value).digest('hex');
const read = async path => readFile(new URL(path, ROOT), 'utf8');

const HEADER = [
  'DEPARTURES_SCHEDULED', 'DEPARTURES_PERFORMED', 'SEATS', 'PASSENGERS', 'DISTANCE',
  'CARRIER', 'CARRIER_NAME', 'ORIGIN', 'ORIGIN_COUNTRY', 'DEST', 'DEST_COUNTRY',
  'AIRCRAFT_TYPE', 'AIRCRAFT_CONFIG', 'YEAR', 'MONTH', 'CLASS',
];

function csv(rows) {
  const quote = value => (/[",\n]/.test(String(value)) ? `"${String(value).replace(/"/g, '""')}"` : String(value));
  return [HEADER, ...rows.map(row => HEADER.map(field => row[field]))]
    .map(values => values.map(quote).join(','))
    .join('\r\n') + '\r\n';
}

function record(overrides = {}) {
  return {
    DEPARTURES_SCHEDULED: '12',
    DEPARTURES_PERFORMED: '11',
    SEATS: '2200',
    PASSENGERS: '1800',
    DISTANCE: '3400',
    CARRIER: 'AA',
    CARRIER_NAME: 'American Airlines, Inc.',
    ORIGIN: 'JFK',
    ORIGIN_COUNTRY: 'US',
    DEST: 'LHR',
    DEST_COUNTRY: 'GB',
    AIRCRAFT_TYPE: '614',
    AIRCRAFT_CONFIG: '1',
    YEAR: '2026',
    MONTH: '9',
    CLASS: 'F',
    ...overrides,
  };
}

const crosswalk = {
  rows: [
    { code: '614', status: 'mapped', icao8643: 'B738' },
    { code: '721', status: 'mapped', icao8643: 'A21N' },
    { code: '999', status: 'unclassified', icao8643: null, candidates: [], reason: 'no_confident_designator' },
  ],
};
crosswalk.byCode = new Map(crosswalk.rows.map(row => [row.code, row]));
const types = new Map([
  ['614', 'Boeing 737-800'],
  ['721', 'Airbus Industrie A321-200n'],
  ['999', 'Unreported type'],
]);

test('month helpers reject ambiguous labels and walk backwards across years', () => {
  assert.deepEqual(parseMonth('2026-09'), { year: 2026, month: 9, label: '2026-09' });
  assert.equal(monthLabel(2026, 2), '2026-02');
  assert.throws(() => parseMonth('2026-13'), /invalid month/);
  assert.throws(() => parseMonth('2026-9'), /invalid month/);
  assert.deepEqual(previousMonths('2026-02', 4), ['2025-11', '2025-12', '2026-01', '2026-02']);
});

test('RFC 4180 parsing keeps quoted commas, escaped quotes and a BOM', () => {
  const text = '\uFEFFa,b\r\n"x, y","he said ""hi"""\r\n';
  assert.deepEqual(parseDelimited(text), [['a', 'b'], ['x, y', 'he said "hi"']]);
});

test('observations exclude foreign-to-foreign, zero departures, other months and invalid rows', () => {
  const text = csv([
    record(),
    record({ CARRIER: 'BA', ORIGIN: 'LHR', ORIGIN_COUNTRY: 'GB', DEST: 'SIN', DEST_COUNTRY: 'SG' }),
    record({ CARRIER: 'ZZ', DEPARTURES_PERFORMED: '0' }),
    record({ CARRIER: 'YY', MONTH: '8' }),
    record({ CARRIER: 'XX', SEATS: 'n/a' }),
    record({ CARRIER: '02Q', ORIGIN: 'ANC', DEST: 'NRT', DEST_COUNTRY: 'JP', AIRCRAFT_TYPE: '721' }),
  ]);
  const parsed = parseT100Csv(text, { month: '2026-09' });
  assert.equal(parsed.total, 6);
  assert.equal(parsed.records.length, 2);
  assert.deepEqual(parsed.excluded, { foreignToForeign: 1, zeroDepartures: 1, otherMonth: 1, invalid: 1 });
  assert.ok(parsed.parseFailureRate > 0);
  assert.equal(parsed.records[0].originCountry, 'US');
  assert.equal(parsed.records.every(row => row.departuresPerformed > 0), true);
  assert.equal(milesToKm(3400), 5472);
});

test('an upstream revision is refused unless it is explicitly accepted', () => {
  assert.doesNotThrow(() => assertUpstreamRevision({ month: '2026-09', previous: null, next: 'a'.repeat(64) }));
  assert.doesNotThrow(() => assertUpstreamRevision({ month: '2026-09', previous: 'a'.repeat(64), next: 'a'.repeat(64) }));
  assert.throws(
    () => assertUpstreamRevision({ month: '2026-09', previous: 'a'.repeat(64), next: 'b'.repeat(64) }),
    /revised upstream.*--accept-revision/
  );
  assert.doesNotThrow(() => assertUpstreamRevision({ month: '2026-09', previous: 'a'.repeat(64), next: 'b'.repeat(64), accept: true }));
});

test('the part keeps the month out of each row and derives unknown equipment', () => {
  const parsed = parseT100Csv(csv([
    record(),
    record({ CARRIER: '02Q', AIRCRAFT_TYPE: '999', SEATS: '0', PASSENGERS: '0', DISTANCE: '100' }),
  ]), { month: '2026-09' });
  const part = buildPart({
    parsed,
    crosswalk,
    types,
    upstream: { csvSha256: 'a'.repeat(64), rows: 2, fetchedAt: '2026-12-12T00:00:00.000Z' },
  });
  assert.equal(part.month, '2026-09');
  assert.deepEqual(part.columns, COLUMNS);
  assert.equal(part.rows.length, 2);
  assert.equal(part.rows[0].length, COLUMNS.length);
  assert.equal(part.counts.rows, 2);
  assert.equal(part.counts.mapped, 1);
  assert.equal(part.counts.unknown, 1);
  assert.equal(part.counts.departuresPerformed, 22);
  assert.equal(part.counts.seats, 2200);
  assert.equal(part.carriers.AA, 'American Airlines, Inc.');
  assert.equal(part.types['999'], 'Unreported type');
  const unknown = part.rows.find(row => row[COLUMNS.indexOf('typeCode')] === '999');
  assert.equal(unknown[COLUMNS.indexOf('variantId')], null);
  const unpacked = unpackRow(unknown, '2026-09');
  assert.equal(unpacked.month, '2026-09');
  assert.equal(unpacked.equipmentStatus, EQUIPMENT_UNKNOWN);
  assert.equal(unpacked.distanceKm, 161);
  assert.equal(equipmentFor('614', crosswalk).equipmentStatus, EQUIPMENT_MAPPED);
  assert.equal(equipmentFor('999', crosswalk).variantId, null);
});

test('part verification rejects tampered counts, geography and equipment', () => {
  const parsed = parseT100Csv(csv([record()]), { month: '2026-09' });
  const part = buildPart({
    parsed,
    crosswalk,
    types,
    upstream: { csvSha256: 'b'.repeat(64), rows: 1, fetchedAt: '2026-12-12T00:00:00.000Z' },
  });
  const entry = { month: '2026-09', rows: 1, counts: part.counts, excluded: part.excluded, upstream: part.upstream };
  assert.deepEqual(partErrors({ entry, part, crosswalk }), []);
  const counted = structuredClone(part);
  counted.counts.departuresPerformed += 1;
  assert.ok(partErrors({ entry, part: counted, crosswalk }).some(error => error.includes('departuresPerformed')));
  const foreign = structuredClone(part);
  foreign.rows[0][COLUMNS.indexOf('originCountry')] = 'DE';
  foreign.rows[0][COLUMNS.indexOf('destinationCountry')] = 'FR';
  assert.ok(partErrors({ entry, part: foreign, crosswalk }).some(error => error.includes('foreign-to-foreign')));
  const zero = structuredClone(part);
  zero.rows[0][COLUMNS.indexOf('departuresPerformed')] = 0;
  assert.ok(partErrors({ entry, part: zero, crosswalk }).some(error => error.includes('zero departures')));
  const equipment = structuredClone(part);
  equipment.rows[0][COLUMNS.indexOf('variantId')] = 'B739';
  assert.ok(partErrors({ entry, part: equipment, crosswalk }).some(error => error.includes('not a mapped crosswalk code')));
  const carrierCount = structuredClone(part);
  carrierCount.counts.carriers += 1;
  assert.ok(partErrors({ entry, part: carrierCount, crosswalk }).some(error => error.includes('counts.carriers')));
  const exclusions = structuredClone(part);
  exclusions.excluded.zeroDepartures = 1;
  assert.ok(partErrors({ entry, part: exclusions, crosswalk }).some(error => error.includes('exclusion counts')));
  const code = structuredClone(part);
  code.rows[0][COLUMNS.indexOf('carrier')] = 'a';
  assert.ok(partErrors({ entry, part: code, crosswalk }).some(error => error.includes('invalid carrier code')));
  const shape = structuredClone(part);
  shape.rows[0].pop();
  assert.ok(partErrors({ entry, part: shape, crosswalk }).some(error => error.includes('expected 14 columns')));
});

test('index totals are the sum of month counts', () => {
  const months = [
    { rows: 2, counts: { departuresPerformed: 10, seats: 100, passengers: 90, mapped: 1, unknown: 1 } },
    { rows: 3, counts: { departuresPerformed: 20, seats: 200, passengers: 180, mapped: 2, unknown: 1 } },
  ];
  assert.deepEqual(indexTotals(months), {
    months: 2, rows: 5, departuresPerformed: 30, seats: 300, passengers: 270, mapped: 3, unknown: 2,
  });
});

function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const data = Buffer.from(entry.data);
    const checksum = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

test('the zip reader extracts the BTS archive shape and rejects missing entries', () => {
  const buffer = makeZip([
    { name: 'Documentation.csv', data: 'Code,Description\n' },
    { name: 'T_T100I_SEGMENT_ALL_CARRIER.csv', data: 'A,B\n1,2\n' },
  ]);
  assert.equal(zipText(buffer, 'T_T100I_SEGMENT_ALL_CARRIER.csv'), 'A,B\n1,2\n');
  assert.throws(() => zipText(buffer, 'missing.csv'), /does not contain/);
  assert.throws(() => readZip(Buffer.from('not a zip')), /not a zip/);
});

test('the committed pack is internally consistent and safe to publish', async () => {
  const manifest = JSON.parse(await read('data/sources/bts-t100-intl.json'));
  const indexText = await read('data/observations/bts-t100-intl/index.json');
  const index = JSON.parse(indexText);
  const crosswalkText = await read('data/crosswalk/bts-aircraft-types.json');
  const curated = JSON.parse(crosswalkText);
  assert.equal(sha256(indexText), manifest.contentSha256);
  assert.equal(index.totals.rows, manifest.rowCount);
  assert.equal(index.totals.mapped + index.totals.unknown, index.totals.rows);
  assert.ok(index.months.length >= 12);
  assert.equal(index.datasetId, 'bts-t100-intl');
  assert.equal(index.semantics, 'observed');
  const decisions = { total: curated.rows.length, mapped: 0, ambiguous: 0, unclassified: 0, catalogue: 0 };
  for (const row of curated.rows) {
    assert.ok(['mapped', 'ambiguous', 'unclassified'].includes(row.status), row.code);
    decisions[row.status]++;
    if (row.catalogue === true) decisions.catalogue++;
  }
  assert.deepEqual(curated.counts, decisions);
  let previous = '';
  let rows = 0;
  const observed = new Set();
  for (const entry of index.months) {
    assert.ok(entry.month > previous);
    previous = entry.month;
    const text = await read(entry.path);
    assert.equal(sha256(text), entry.sha256);
    const part = JSON.parse(text);
    assert.equal(part.month, entry.month);
    assert.equal(part.rows.length, entry.rows);
    assert.deepEqual(part.columns, COLUMNS);
    assert.equal(part.counts.rows, part.rows.length);
    assert.equal(
      Object.values(entry.excluded).reduce((sum, value) => sum + value, 0),
      entry.upstream.rows - entry.rows
    );
    for (const row of part.rows) {
      assert.equal(row.length, COLUMNS.length);
      assert.ok(row[COLUMNS.indexOf('departuresPerformed')] > 0);
      assert.ok(row[COLUMNS.indexOf('originCountry')] === 'US' || row[COLUMNS.indexOf('destinationCountry')] === 'US');
      observed.add(row[COLUMNS.indexOf('typeCode')]);
    }
    rows += entry.rows;
  }
  assert.equal(rows, index.totals.rows);
  assert.equal(rows, manifest.rowCount);
  assert.equal(rows, index.months.reduce((sum, entry) => sum + entry.rows, 0));
  for (const code of observed) {
    const decision = curated.rows.find(row => row.code === code);
    assert.ok(decision, `observed type ${code} has no crosswalk decision`);
    assert.ok(['mapped', 'ambiguous', 'unclassified'].includes(decision.status));
  }
  assert.equal(curated.counts.total, curated.rows.length);
});
