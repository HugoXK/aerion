// Pure T-100 observation logic: CSV parsing, deterministic pack construction and
// verification. No network, no hidden state. The only semantic claim this module
// makes is "the publisher reported these departures performed in this month".
import { createHash } from 'node:crypto';
import { inflateRawSync, crc32 } from 'node:zlib';

export const DATASET_ID = 'bts-t100-intl';
export const PACK_FORMAT = 'aerion-observations-v1';
export const CROSSWALK_FORMAT = 'aerion-bts-aircraft-crosswalk-v1';
export const LOOKUP_FORMAT = 'aerion-bts-lookup-v1';
export const SOURCE_URL =
  'https://transtats.bts.gov/DL_SelectFields.aspx?QO_fu146_anzr=Nv4+Pn44vr45&gnoyr_VQ=FJE';
export const SOURCE_NAME = 'U.S. Bureau of Transportation Statistics, T-100 International Segment';
export const LICENCE = 'Public domain (U.S. Government work)';
export const LICENCE_URL = 'https://www.bts.gov/';
export const ATTRIBUTION = 'U.S. Department of Transportation, Bureau of Transportation Statistics, T-100 International Segment (public domain)';

// The observation is a route-month segment. The month and the equipment status
// are derived, not stored: each part is named after its month, and a non-null
// `variantId` is the only way a row can claim a mapped aircraft type.
export const COLUMNS = [
  'carrier',
  'origin',
  'originCountry',
  'destination',
  'destinationCountry',
  'typeCode',
  'config',
  'serviceClass',
  'departuresScheduled',
  'departuresPerformed',
  'seats',
  'passengers',
  'distanceMiles',
  'variantId',
];

export const REQUIRED_FIELDS = [
  'DEPARTURES_SCHEDULED',
  'DEPARTURES_PERFORMED',
  'SEATS',
  'PASSENGERS',
  'DISTANCE',
  'CARRIER',
  'CARRIER_NAME',
  'ORIGIN',
  'ORIGIN_COUNTRY',
  'DEST',
  'DEST_COUNTRY',
  'AIRCRAFT_TYPE',
  'AIRCRAFT_CONFIG',
  'YEAR',
  'MONTH',
  'CLASS',
];

// BTS service classes that describe scheduled service. The rest are charter,
// military or other non-scheduled operations and stay visible as such.
export const SCHEDULED_CLASSES = new Set(['A', 'C', 'E', 'F', 'G', 'K', 'Z']);

// Pinned lookup domains. A value outside them means the publisher changed the
// schema and the pack must be reviewed, not silently widened.
export const SERVICE_CLASSES = new Set(['A', 'C', 'E', 'F', 'G', 'H', 'K', 'L', 'N', 'P', 'Q', 'R', 'V', 'Z']);
export const CONFIGURATIONS = new Set(['1', '2', '3', '4']);

export const EQUIPMENT_MAPPED = 'mapped';
export const EQUIPMENT_UNKNOWN = 'unknown_equipment';

// A month with no matching rows, rows from another month, or more than 0.5%
// malformed rows is a schema or form regression, not a publishable observation.
export const MAX_PARSE_FAILURE_RATE = 0.005;

// Months are immutable once built. A different upstream CSV hash is a revision
// that must be reviewed, not a silent overwrite.
export function assertUpstreamRevision({ month, previous, next, accept = false }) {
  if (previous && previous !== next && !accept) {
    throw new Error(
      `${month} was revised upstream (${previous.slice(0, 12)}… -> ${next.slice(0, 12)}…); ` +
        'review the diff, then re-run with --accept-revision'
    );
  }
}

export const sha256 = value => createHash('sha256').update(value).digest('hex');
export const canonicalJson = value => JSON.stringify(value, null, 2) + '\n';
export const milesToKm = miles => Math.round(miles * 1.609344);

const MONTH_PATTERN = /^(\d{4})-(0[1-9]|1[0-2])$/;

export function parseMonth(value) {
  const match = MONTH_PATTERN.exec(String(value ?? ''));
  if (!match) throw new Error(`invalid month ${JSON.stringify(value)}; expected YYYY-MM`);
  return { year: Number(match[1]), month: Number(match[2]), label: `${match[1]}-${match[2]}` };
}

export function monthLabel(year, month) {
  return parseMonth(`${year}-${String(month).padStart(2, '0')}`).label;
}

export function previousMonths(latest, count) {
  const { year, month } = parseMonth(latest);
  const labels = [];
  let y = year;
  let m = month;
  for (let index = 0; index < count; index++) {
    labels.push(monthLabel(y, m));
    m -= 1;
    if (m === 0) {
      m = 12;
      y -= 1;
    }
  }
  return labels.reverse();
}

// RFC 4180 parser: quoted fields, escaped quotes, CRLF, and an optional BOM.
export function parseDelimited(text) {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (quoted) {
      if (char === '"') {
        if (source[index + 1] === '"') {
          field += '"';
          index++;
        } else quoted = false;
      } else field += char;
      continue;
    }
    if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\n') {
      row.push(field);
      field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else if (char !== '\r') {
      field += char;
    }
  }
  if (field !== '' || row.length) {
    row.push(field);
    if (row.length > 1 || row[0] !== '') rows.push(row);
  }
  return rows;
}

export function parseCsvRecords(text) {
  const [header, ...body] = parseDelimited(text);
  if (!header) throw new Error('CSV is empty');
  const names = header.map(name => name.trim().replace(/^"|"$/g, ''));
  const missing = REQUIRED_FIELDS.filter(field => !names.includes(field));
  if (missing.length) throw new Error(`CSV is missing required field(s): ${missing.join(', ')}`);
  return body.map((values, line) => {
    const record = { __line: line + 2 };
    for (const [index, name] of names.entries()) record[name] = values[index] ?? '';
    return record;
  });
}

function number(value, field, line) {
  const text = String(value ?? '').trim();
  if (text === '') return 0;
  const parsed = Number(text);
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`line ${line}: ${field} is not a non-negative number (${JSON.stringify(value)})`);
  return parsed;
}

function code(value) {
  return String(value ?? '').trim().toUpperCase();
}

export function normalizeRecord(record, { month }) {
  const expected = parseMonth(month);
  const year = number(record.YEAR, 'YEAR', record.__line);
  const publishedMonth = number(record.MONTH, 'MONTH', record.__line);
  const actual = monthLabel(year, publishedMonth);
  const normalized = {
    month: actual,
    carrier: code(record.CARRIER),
    carrierName: String(record.CARRIER_NAME ?? '').trim(),
    origin: code(record.ORIGIN),
    originCountry: code(record.ORIGIN_COUNTRY),
    destination: code(record.DEST),
    destinationCountry: code(record.DEST_COUNTRY),
    typeCode: String(record.AIRCRAFT_TYPE ?? '').trim(),
    config: String(record.AIRCRAFT_CONFIG ?? '').trim(),
    serviceClass: code(record.CLASS),
    departuresScheduled: number(record.DEPARTURES_SCHEDULED, 'DEPARTURES_SCHEDULED', record.__line),
    departuresPerformed: number(record.DEPARTURES_PERFORMED, 'DEPARTURES_PERFORMED', record.__line),
    seats: number(record.SEATS, 'SEATS', record.__line),
    passengers: number(record.PASSENGERS, 'PASSENGERS', record.__line),
    distanceMiles: number(record.DISTANCE, 'DISTANCE', record.__line),
  };
  normalized.scheduled = SCHEDULED_CLASSES.has(normalized.serviceClass);
  normalized.publishedMonth = actual === expected.label;
  return normalized;
}

const RECORD_ORDER = ['carrier', 'origin', 'destination', 'typeCode', 'config', 'serviceClass'];

function compareRecords(left, right) {
  for (const field of RECORD_ORDER) {
    const order = String(left[field]).localeCompare(String(right[field]), 'en');
    if (order) return order;
  }
  return 0;
}

// A row is only an observation of operations when at least one departure was
// performed. Zero-departure rows are reported segments with no operations;
// keeping them would let the UI claim a route was flown.
export function parseT100Csv(text, { month }) {
  const expected = parseMonth(month);
  const records = [];
  const excluded = { foreignToForeign: 0, zeroDepartures: 0, otherMonth: 0, invalid: 0 };
  const samples = [];
  let total = 0;
  for (const record of parseCsvRecords(text)) {
    total++;
    let row;
    try {
      row = normalizeRecord(record, { month: expected.label });
    } catch (error) {
      excluded.invalid++;
      if (samples.length < 5) samples.push(error.message);
      continue;
    }
    if (!row.publishedMonth) {
      excluded.otherMonth++;
      continue;
    }
    if (!row.carrier || !row.origin || !row.destination) {
      excluded.invalid++;
      if (samples.length < 5) samples.push(`line ${record.__line}: missing carrier or airport code`);
      continue;
    }
    if (row.originCountry !== 'US' && row.destinationCountry !== 'US') {
      excluded.foreignToForeign++;
      continue;
    }
    if (row.departuresPerformed <= 0) {
      excluded.zeroDepartures++;
      continue;
    }
    records.push(row);
  }
  records.sort(compareRecords);
  return {
    month: expected.label,
    records,
    excluded,
    total,
    parseFailureRate: total ? excluded.invalid / total : 0,
    samples,
  };
}

// The crosswalk is the only place an equipment identity is decided. A row that
// is not `mapped` stays unknown; the raw BTS code and description always travel
// with the observation.
export function equipmentFor(typeCode, crosswalk) {
  const entry = crosswalk?.byCode?.get?.(typeCode);
  if (entry?.status === 'mapped' && entry.icao8643) {
    return { variantId: entry.icao8643, equipmentStatus: EQUIPMENT_MAPPED };
  }
  return { variantId: null, equipmentStatus: EQUIPMENT_UNKNOWN };
}

export function equipmentReport(records, crosswalk) {
  const seen = new Map();
  let mapped = 0;
  let unknown = 0;
  for (const record of records) {
    const equipment = equipmentFor(record.typeCode, crosswalk);
    if (equipment.variantId) mapped++;
    else unknown++;
    seen.set(record.typeCode, (seen.get(record.typeCode) || 0) + 1);
  }
  return { mapped, unknown, distinctTypes: seen.size };
}

export function buildPart({ parsed, crosswalk, types, upstream }) {
  const { month } = parsed;
  const carriers = new Map();
  const typeCodes = new Map();
  const rows = [];
  let departuresScheduled = 0;
  let departuresPerformed = 0;
  let seats = 0;
  let passengers = 0;
  let mapped = 0;
  let scheduled = 0;
  const routes = new Set();
  const airports = new Set();
  for (const record of parsed.records) {
    const equipment = equipmentFor(record.typeCode, crosswalk);
    if (equipment.variantId) mapped++;
    if (record.scheduled) scheduled++;
    carriers.set(record.carrier, record.carrierName || carriers.get(record.carrier) || '');
    typeCodes.set(record.typeCode, types.get(record.typeCode) || typeCodes.get(record.typeCode) || '');
    routes.add(`${record.origin}-${record.destination}`);
    airports.add(record.origin);
    airports.add(record.destination);
    departuresScheduled += record.departuresScheduled;
    departuresPerformed += record.departuresPerformed;
    seats += record.seats;
    passengers += record.passengers;
    rows.push([
      record.carrier,
      record.origin,
      record.originCountry,
      record.destination,
      record.destinationCountry,
      record.typeCode,
      record.config,
      record.serviceClass,
      record.departuresScheduled,
      record.departuresPerformed,
      record.seats,
      record.passengers,
      record.distanceMiles,
      equipment.variantId,
    ]);
  }
  const sortKeys = map => [...map.keys()].sort((left, right) => left.localeCompare(right, 'en'));
  const carrierTable = {};
  for (const key of sortKeys(carriers)) carrierTable[key] = carriers.get(key);
  const typeTable = {};
  for (const key of sortKeys(typeCodes)) typeTable[key] = typeCodes.get(key);
  return {
    format: PACK_FORMAT,
    datasetId: DATASET_ID,
    datasetVersion: month,
    month,
    semantics: 'observed',
    columns: [...COLUMNS],
    source: {
      name: SOURCE_NAME,
      url: SOURCE_URL,
      licence: LICENCE,
      licenceUrl: LICENCE_URL,
      attribution: ATTRIBUTION,
    },
    upstream: {
      csvSha256: upstream.csvSha256,
      rows: upstream.rows,
      fetchedAt: upstream.fetchedAt,
    },
    carriers: carrierTable,
    types: typeTable,
    excluded: { ...parsed.excluded },
    counts: {
      rows: rows.length,
      carriers: carriers.size,
      routes: routes.size,
      airports: airports.size,
      types: typeCodes.size,
      departuresScheduled,
      departuresPerformed,
      seats,
      passengers,
      scheduled,
      nonScheduled: rows.length - scheduled,
      mapped,
      unknown: rows.length - mapped,
      parseFailureRate: parsed.parseFailureRate,
    },
    rows,
  };
}

export function buildIndex({ months, columns = COLUMNS, version, retrievedAt, lastSuccessAt, lookups, crosswalk }) {
  const ordered = [...months].sort((left, right) => left.month.localeCompare(right.month));
  const totals = indexTotals(ordered);
  return {
    format: PACK_FORMAT,
    datasetId: DATASET_ID,
    version,
    semantics: 'observed',
    source: {
      name: SOURCE_NAME,
      url: SOURCE_URL,
      licence: LICENCE,
      licenceUrl: LICENCE_URL,
      attribution: ATTRIBUTION,
    },
    columns: [...columns],
    retrievedAt,
    lastSuccessAt,
    lookups,
    crosswalk,
    months: ordered.map(entry => ({
      month: entry.month,
      path: entry.path,
      rows: entry.rows,
      sha256: entry.sha256,
      upstream: entry.upstream,
      counts: entry.counts,
      excluded: entry.excluded,
    })),
    totals: {
      months: totals.months,
      rows: totals.rows,
      departuresPerformed: totals.departuresPerformed,
      seats: totals.seats,
      passengers: totals.passengers,
      mapped: totals.mapped,
      unknown: totals.unknown,
    },
  };
}

export function indexTotals(months) {
  const totals = { months: months.length, rows: 0, departuresPerformed: 0, seats: 0, passengers: 0, mapped: 0, unknown: 0 };
  for (const entry of months) {
    totals.rows += entry.rows;
    totals.departuresPerformed += entry.counts.departuresPerformed;
    totals.seats += entry.counts.seats;
    totals.passengers += entry.counts.passengers;
    totals.mapped += entry.counts.mapped;
    totals.unknown += entry.counts.unknown;
  }
  return totals;
}

const ROW_INDEX = Object.fromEntries(COLUMNS.map((name, index) => [name, index]));

export function unpackRow(row, month) {
  const value = name => row[ROW_INDEX[name]];
  return {
    month,
    carrier: value('carrier'),
    origin: value('origin'),
    originCountry: value('originCountry'),
    destination: value('destination'),
    destinationCountry: value('destinationCountry'),
    typeCode: value('typeCode'),
    config: value('config'),
    serviceClass: value('serviceClass'),
    departuresScheduled: value('departuresScheduled'),
    departuresPerformed: value('departuresPerformed'),
    seats: value('seats'),
    passengers: value('passengers'),
    distanceMiles: value('distanceMiles'),
    distanceKm: milesToKm(value('distanceMiles')),
    variantId: value('variantId'),
    equipmentStatus: value('variantId') ? EQUIPMENT_MAPPED : EQUIPMENT_UNKNOWN,
  };
}

const HEX64 = /^[0-9a-f]{64}$/;

const IATA_OR_BTS_AIRPORT = /^[A-Z0-9]{3}$/;
const CARRIER_CODE = /^[A-Z0-9]{2,3}$/;
const COUNTRY_CODE = /^[A-Z]{2}$/;
const BTS_TYPE_CODE = /^\d{3}$/;
const ICAO_DESIGNATOR = /^[A-Z0-9]{3,4}$/;

function checkRow(entry, row, index, errors, mappedCodes) {
  const where = `${entry.month} row ${index}`;
  if (!Array.isArray(row) || row.length !== COLUMNS.length) {
    errors.push(`${where}: expected ${COLUMNS.length} columns`);
    return;
  }
  for (const name of ['departuresScheduled', 'departuresPerformed', 'seats', 'passengers', 'distanceMiles']) {
    const value = row[ROW_INDEX[name]];
    if (!Number.isInteger(value) || value < 0) errors.push(`${where}: ${name} must be a non-negative integer`);
  }
  if (!CARRIER_CODE.test(row[ROW_INDEX.carrier] || '')) errors.push(`${where}: invalid carrier code`);
  if (!IATA_OR_BTS_AIRPORT.test(row[ROW_INDEX.origin] || '')) errors.push(`${where}: invalid origin code`);
  if (!IATA_OR_BTS_AIRPORT.test(row[ROW_INDEX.destination] || '')) errors.push(`${where}: invalid destination code`);
  if (!COUNTRY_CODE.test(row[ROW_INDEX.originCountry] || '')) errors.push(`${where}: invalid origin country`);
  if (!COUNTRY_CODE.test(row[ROW_INDEX.destinationCountry] || '')) errors.push(`${where}: invalid destination country`);
  if (!BTS_TYPE_CODE.test(row[ROW_INDEX.typeCode] || '')) errors.push(`${where}: invalid BTS aircraft type code`);
  if (!CONFIGURATIONS.has(row[ROW_INDEX.config])) errors.push(`${where}: unknown aircraft configuration`);
  if (!SERVICE_CLASSES.has(row[ROW_INDEX.serviceClass])) errors.push(`${where}: unknown service class`);
  if (row[ROW_INDEX.originCountry] !== 'US' && row[ROW_INDEX.destinationCountry] !== 'US') errors.push(`${where}: foreign-to-foreign segment is not allowed`);
  if (!(row[ROW_INDEX.departuresPerformed] > 0)) errors.push(`${where}: zero departures performed is not an observation`);
  const variant = row[ROW_INDEX.variantId];
  if (variant !== null) {
    if (!ICAO_DESIGNATOR.test(variant || '')) errors.push(`${where}: invalid mapped equipment designator`);
    else if (!mappedCodes.has(variant)) errors.push(`${where}: mapped equipment ${variant} is not a mapped crosswalk code`);
  }
}

export function partErrors({ entry, part, crosswalk }) {
  const errors = [];
  const mappedCodes = new Set(crosswalk.rows.filter(row => row.status === 'mapped').map(row => row.icao8643));
  if (part.format !== PACK_FORMAT) errors.push(`${entry.month}: unexpected format ${part.format}`);
  if (part.datasetId !== DATASET_ID) errors.push(`${entry.month}: unexpected dataset id ${part.datasetId}`);
  if (part.month !== entry.month || part.datasetVersion !== entry.month) errors.push(`${entry.month}: part month ${part.month}/${part.datasetVersion} does not match the index`);
  if (JSON.stringify(part.columns) !== JSON.stringify(COLUMNS)) errors.push(`${entry.month}: column set changed; rebuild the pack`);
  if (!Array.isArray(part.rows)) {
    errors.push(`${entry.month}: rows must be an array`);
    return errors;
  }
  if (part.rows.length !== entry.rows) errors.push(`${entry.month}: index says ${entry.rows} rows, file has ${part.rows.length}`);
  if (part.upstream?.csvSha256 !== entry.upstream?.csvSha256) errors.push(`${entry.month}: upstream CSV hash does not match the index`);
  if (!Number.isFinite(Date.parse(part.upstream?.fetchedAt))) errors.push(`${entry.month}: upstream fetchedAt is not a timestamp`);
  if (!HEX64.test(part.upstream?.csvSha256 || '')) errors.push(`${entry.month}: upstream CSV hash is not sha256`);
  for (const [index, row] of part.rows.entries()) checkRow(entry, row, index, errors, mappedCodes);
  const types = new Set(part.rows.map(row => row[ROW_INDEX.typeCode]));
  for (const type of types) {
    if (!part.types?.[type]) errors.push(`${entry.month}: type ${type} has no description in the part`);
  }
  for (const type of Object.keys(part.types || {})) {
    if (!types.has(type)) errors.push(`${entry.month}: type ${type} has a description but no row`);
  }
  const excluded = part.excluded || {};
  for (const key of ['foreignToForeign', 'zeroDepartures', 'otherMonth', 'invalid']) {
    if (!Number.isInteger(excluded[key]) || excluded[key] < 0) errors.push(`${entry.month}: excluded.${key} is not a count`);
  }
  if (JSON.stringify(excluded) !== JSON.stringify(entry.excluded)) errors.push(`${entry.month}: index exclusion counts do not match the part`);
  if (Number.isInteger(part.upstream?.rows) && part.upstream.rows !== part.rows.length + Object.values(excluded).reduce((sum, value) => sum + (Number.isInteger(value) ? value : 0), 0)) {
    errors.push(`${entry.month}: upstream row count does not equal published plus excluded rows`);
  }
  const carriers = new Set();
  const routes = new Set();
  const airports = new Set();
  let scheduled = 0;
  const counted = part.rows.reduce(
    (sum, row) => {
      carriers.add(row[ROW_INDEX.carrier]);
      routes.add(`${row[ROW_INDEX.origin]}-${row[ROW_INDEX.destination]}`);
      airports.add(row[ROW_INDEX.origin]);
      airports.add(row[ROW_INDEX.destination]);
      if (SCHEDULED_CLASSES.has(row[ROW_INDEX.serviceClass])) scheduled++;
      return {
        departuresPerformed: sum.departuresPerformed + row[ROW_INDEX.departuresPerformed],
        seats: sum.seats + row[ROW_INDEX.seats],
        passengers: sum.passengers + row[ROW_INDEX.passengers],
        mapped: sum.mapped + (row[ROW_INDEX.variantId] ? 1 : 0),
      };
    },
    { departuresPerformed: 0, seats: 0, passengers: 0, mapped: 0 }
  );
  const expectedCounts = {
    ...counted,
    rows: part.rows.length,
    carriers: carriers.size,
    routes: routes.size,
    airports: airports.size,
    types: types.size,
    scheduled,
    nonScheduled: part.rows.length - scheduled,
    unknown: part.rows.length - counted.mapped,
  };
  for (const [key, value] of Object.entries(expectedCounts)) {
    if (part.counts?.[key] !== value) errors.push(`${entry.month}: counts.${key} is ${part.counts?.[key]}, rows sum to ${value}`);
  }
  if (Number.isInteger(part.upstream?.rows) && part.upstream.rows > 0) {
    const rate = (Number.isInteger(excluded.invalid) ? excluded.invalid : 0) / part.upstream.rows;
    if (Math.abs((part.counts?.parseFailureRate ?? -1) - rate) > 1e-9) errors.push(`${entry.month}: counts.parseFailureRate does not match the exclusions`);
  }
  if (entry.counts && JSON.stringify(entry.counts) !== JSON.stringify(part.counts)) errors.push(`${entry.month}: index counts do not match the part`);
  return errors;
}

// Minimal ZIP reader for the two-entry BTS archive. Node has no portable unzip,
// and the archive is small, so reading the central directory is enough.
export function readZip(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) throw new Error('not a zip archive');
  let eocd = -1;
  for (let offset = buffer.length - 22; offset >= Math.max(0, buffer.length - 22 - 65535); offset--) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) throw new Error('zip end-of-central-directory record not found');
  const count = buffer.readUInt16LE(eocd + 10);
  let pointer = buffer.readUInt32LE(eocd + 16);
  const entries = [];
  for (let index = 0; index < count; index++) {
    if (buffer.readUInt32LE(pointer) !== 0x02014b50) throw new Error('corrupt zip central directory');
    const method = buffer.readUInt16LE(pointer + 10);
    const expectedCrc = buffer.readUInt32LE(pointer + 16);
    const compressedSize = buffer.readUInt32LE(pointer + 20);
    const size = buffer.readUInt32LE(pointer + 24);
    const nameLength = buffer.readUInt16LE(pointer + 28);
    const extraLength = buffer.readUInt16LE(pointer + 30);
    const commentLength = buffer.readUInt16LE(pointer + 32);
    const localOffset = buffer.readUInt32LE(pointer + 42);
    const name = buffer.toString('utf8', pointer + 46, pointer + 46 + nameLength);
    if (buffer.readUInt32LE(localOffset) !== 0x04034b50) throw new Error(`corrupt local header for ${name}`);
    const localName = buffer.readUInt16LE(localOffset + 26);
    const localExtra = buffer.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + localName + localExtra;
    const payload = buffer.subarray(start, start + compressedSize);
    let data;
    if (method === 0) data = Buffer.from(payload);
    else if (method === 8) data = inflateRawSync(payload);
    else throw new Error(`unsupported zip compression method ${method} for ${name}`);
    if (data.length !== size) throw new Error(`zip entry ${name} has the wrong size`);
    if (typeof crc32 === 'function' && crc32(data) !== expectedCrc) throw new Error(`zip entry ${name} failed the CRC check`);
    entries.push({ name, data });
    pointer += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

export function zipText(buffer, name) {
  const entry = readZip(buffer).find(item => item.name === name);
  if (!entry) throw new Error(`zip does not contain ${name}`);
  return entry.data.toString('utf8');
}
