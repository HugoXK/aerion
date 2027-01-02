// Import adapters and dry-run planning. The UI must preview first; applying
// files a proposal, never a leg: an import becomes a change set the traveller
// approves, so a file can never write the ledger behind their back.
import { isConfirmed } from './core.mjs';
import { changeSetKey, planChanges, proposeChangeSet } from './changes.mjs';
import { sha256Hex } from './profile-schema.mjs';

const FIELDS = [
  'date',
  'from',
  'to',
  'marketingCarrier',
  'operatingCarrier',
  'flightNumber',
  'aircraftActual',
  'aircraftPlanned',
  'cabin',
  'seat',
  'registration',
  'note',
  'status',
  'departureTime',
  'arrivalTime',
  'arrivalDate',
  'departureZone',
  'arrivalZone',
  'id',
];
export const IMPORT_FIELDS = FIELDS;
export const REQUIRED_FIELDS = ['date', 'from', 'to'];

const ALIASES = {
  date: ['date', 'day', 'flightdate', 'departuredate', 'departure_date', '日期'],
  from: ['from', 'origin', 'fromairport', 'originairport', 'departure', '出发', '出发机场'],
  to: ['to', 'destination', 'toairport', 'destinationairport', 'arrival', '到达', '到达机场'],
  marketingCarrier: ['marketingcarrier', 'marketingairline', 'airline', 'carrier', 'carriercode', '航司', '航空公司'],
  operatingCarrier: ['operatingcarrier', 'operatingairline', 'operator', '实际承运', '承运'],
  flightNumber: ['flightnumber', 'flightno', 'flight', 'number', '航班', '航班号'],
  aircraftActual: ['aircraftactual', 'aircraft', 'aircrafttype', 'equipment', 'actual', '机型'],
  aircraftPlanned: ['aircraftplanned', 'plannedaircraft', 'plannedequipment', '计划机型'],
  cabin: ['cabin', 'cabinclass', 'class', '舱位'],
  seat: ['seat', 'seatnumber', '座位'],
  registration: ['registration', 'reg', 'tail', 'tailnumber', '注册号'],
  note: ['note', 'notes', 'remark', 'remarks', '备注'],
  status: ['status', '状态'],
  // Times and zones are leg facts like a seat: a column that is absent maps to
  // nothing, and a column that is present is validated by the schema, never
  // guessed here.
  departureTime: ['departuretime', 'deptime', 'departurelocal', '出发时间', '起飞时间'],
  arrivalTime: ['arrivaltime', 'arrtime', 'arrivallocal', '到达时间', '落地时间'],
  arrivalDate: ['arrivaldate', 'arrdate', '到达日期'],
  departureZone: ['departurezone', 'depzone', 'deptimezone', '出发时区'],
  arrivalZone: ['arrivalzone', 'arrzone', 'arrtimezone', '到达时区'],
  id: ['id', 'uuid'],
};

const normalize = value => String(value ?? '').replace(/^\uFEFF/, '').trim().toLowerCase().replace(/[\s_.-]+/g, '');

const flightyKey = header => normalize(header).replace(/[()]/g, '');
const flightyColumns = {
  date: ['Date'], from: ['From'], to: ['To'], marketingCarrier: ['Airline'],
  flightNumber: ['Flight'], cabin: ['Cabin Class'], registration: ['Tail Number'],
  seat: ['Seat'], note: ['Notes'], status: ['Canceled'],
  departureTime: ['Gate Departure (Scheduled)', 'Gate Departure (Actual)'],
  arrivalTime: ['Gate Arrival (Scheduled)', 'Gate Arrival (Actual)'],
};

function validateFlighty(headers) {
  const names = headers.map(flightyKey);
  for (const field of REQUIRED_FIELDS) {
    const [column] = flightyColumns[field];
    if (!names.includes(flightyKey(column))) {
      throw Object.assign(new Error('Flighty CSV — ' + column), { code: 'flightyColumn', column });
    }
  }
}

const cabins = new Map([
  ['first', 'F'], ['firstclass', 'F'], ['business', 'J'], ['premium', 'W'],
  ['premiumeconomy', 'W'], ['economy+', 'W'], ['economy', 'Y'],
]);

function mapFlighty(mapped, mapping) {
  if (mapped.cabin) mapped.cabin = cabins.get(normalize(mapped.cabin)) || mapped.cabin;
  if (flightyKey(mapping.status) === 'canceled') {
    const flag = normalize(mapped.status);
    if (flag === 'true') mapped.status = 'cancelled';
    if (flag === 'false') mapped.status = 'unknown';
  }
  if (/^[a-z0-9]{2,3}$/i.test(mapped.marketingCarrier || '') && /^\d+$/.test(mapped.flightNumber)) {
    mapped.flightNumber = mapped.marketingCarrier + mapped.flightNumber;
  }
  // Local wall clocks only. Leave malformed timestamps intact for schema errors.
  for (const field of ['departureTime', 'arrivalTime']) {
    const parts = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::00)?$/.exec(mapped[field]);
    if (!parts) continue;
    if (field === 'departureTime' && parts[1] !== mapped.date) continue;
    if (field === 'arrivalTime' && !mapping.arrivalDate) mapped.arrivalDate = parts[1];
    mapped[field] = parts[2];
  }
  return mapped;
}

const ADAPTERS = [
  {
    id: 'flighty',
    version: 1,
    detect(headers) {
      const keys = new Set(headers.map(flightyKey));
      return ['gatedeparturescheduled', 'gatearrivalscheduled', 'gatedepartureactual', 'gatearrivalactual']
        .some(key => keys.has(key)) && ['cabinclass', 'tailnumber', 'flightreason', 'aircrafttypename'].some(key => keys.has(key));
    },
  },
  {
    id: 'aerion-v2',
    version: 2,
    detect(headers) {
      const set = new Set(headers.map(normalize));
      return ['marketingcarrier', 'operatingcarrier', 'aircraftactual', 'flightnumber', 'aircraftplanned'].some(key => set.has(key));
    },
  },
  {
    id: 'aerion-v1',
    version: 1,
    detect(headers) {
      const set = new Set(headers.map(normalize));
      return set.has('airline') && (set.has('aircraft') || set.has('number'));
    },
  },
  {
    id: 'openflights',
    version: 1,
    detect(headers) {
      const set = new Set(headers.map(normalize));
      return set.has('flight') && set.has('from') && set.has('to');
    },
  },
  {
    id: 'generic-profile',
    version: 1,
    detect(headers) {
      const set = new Set(headers.map(normalize));
      return set.has('date') && set.has('from') && set.has('to');
    },
  },
];

export function detectAdapter(headers) {
  return ADAPTERS.find(adapter => adapter.detect(headers)) || null;
}

export function resolveMapping(headers, override = {}) {
  const flighty = detectAdapter(headers)?.id === 'flighty';
  if (flighty) validateFlighty(headers);
  const aliases = flighty ? flightyColumns : ALIASES;
  const key = flighty ? flightyKey : normalize;
  const byNormalized = new Map(headers.map(header => [key(header), header]));
  const mapping = {};
  for (const field of FIELDS) {
    const chosen = override[field];
    if (chosen) {
      const header = byNormalized.get(key(chosen));
      if (header !== undefined) {
        mapping[field] = header;
        continue;
      }
    }
    for (const alias of aliases[field] || []) {
      const header = byNormalized.get(key(alias));
      if (header !== undefined) {
        mapping[field] = header;
        break;
      }
    }
  }
  return mapping;
}

// A status column is translated, never guessed: a label that is not listed here
// is passed through so the schema rejects the row with an explicit error
// instead of the import deciding what an unknown word means.
const STATUS_ALIASES = {
  flown: 'flown',
  '已飞': 'flown',
  '已执飞': 'flown',
  scheduled: 'scheduled',
  '计划': 'scheduled',
  '已计划': 'scheduled',
  cancelled: 'cancelled',
  canceled: 'cancelled',
  '取消': 'cancelled',
  '已取消': 'cancelled',
  diverted: 'diverted',
  '备降': 'diverted',
  unknown: 'unknown',
  '待确认': 'unknown',
  '未知': 'unknown',
};

function mapStatus(value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  return STATUS_ALIASES[text.toLowerCase()] || text;
}

// Spreadsheet display formatting is variable. Accept explicit year-first
// dates and local clocks only. Calendar validity stays with the schema.
function sheetValue(field, value) {
  if (typeof value !== 'string') return value;
  if (field === 'date' || field === 'arrivalDate') {
    const text = value.normalize('NFKC').trim();
    const date = /^(\d{4})([-./])(\d{1,2})\2(\d{1,2})$/.exec(text);
    const cn = /^(\d{4})年(\d{1,2})月(\d{1,2})日$/.exec(text);
    const parts = date ? [date[1], date[3], date[4]] : cn?.slice(1);
    if (parts) return parts.map(part => part.padStart(2, '0')).join('-');
  }
  if (field === 'departureTime' || field === 'arrivalTime') {
    const clock = /^(\d{1,2}):(\d{2})(?::00)?$/.exec(value.normalize('NFKC').trim());
    if (clock) return clock[1].padStart(2, '0') + ':' + clock[2];
  }
  return value;
}

export function mapImportRow(row, mapping, adapterId) {
  const mapped = {};
  for (const field of FIELDS) {
    const header = mapping[field];
    if (header === undefined || row[header] === undefined) continue;
    mapped[field] = field === 'status' ? mapStatus(row[header]) : row[header];
  }
  if (adapterId === 'flighty') return mapFlighty(mapped, mapping);
  for (const field of ['date', 'arrivalDate', 'departureTime', 'arrivalTime']) {
    if (Object.hasOwn(mapped, field)) mapped[field] = sheetValue(field, mapped[field]);
  }
  return mapped;
}

export function previewImport(existing, table, airports, options = {}) {
  const headers = table.headers || [];
  const detected = detectAdapter(headers);
  const adapter = options.adapter !== undefined ? options.adapter : detected;
  const mapping = options.mapping || resolveMapping(headers);
  const missing = REQUIRED_FIELDS.filter(field => !mapping[field]);
  if (detected?.id === 'flighty' && options.mapping) validateFlighty(headers);
  const mapped = (table.rows || []).map(row => mapImportRow(row, mapping, detected?.id));
  const source = options.source || 'import.csv';
  const planOptions = {
    source: { kind: 'import', ref: source },
    now: options.now,
  };
  let plan = planChanges(existing, mapped, airports, planOptions);
  // An enrichment later in this file must address the same new leg after
  // reload and approval. Keep ordinary additions on the original ID path.
  const targets = new Set(plan.items.map(item => item.legId).filter(Boolean));
  const linked = plan.results.filter(r => r.outcome === 'added' && targets.has(r.id) && !mapped[r.row - 1].id);
  if (linked.length) {
    const rows = mapped.slice();
    for (const { row, key } of linked) {
      const id = 'import-leg-' + sha256Hex(JSON.stringify([source, key, row])).slice(0, 32);
      rows[row - 1] = { ...rows[row - 1], id };
    }
    plan = planChanges(existing, rows, airports, planOptions);
  }
  const warnings = [];
  if (missing.length) warnings.push('需要映射必填列：' + missing.join(', '));
  if (!mapping.status) warnings.push('未映射“状态”列：导入记录会标记为待确认，不会自动算作已完成经历');
  for (const header of headers) {
    if (!Object.values(mapping).includes(header)) warnings.push('未映射列：' + header);
  }
  // Rows that would be written but would not count until the user confirms them.
  // The gate is the passenger experience, not the status: a row whose status is
  // unknown but whose experience is already evidenced is not pending.
  const byId = new Map(plan.flights.map(flight => [flight.id, flight]));
  const pendingUnknown = plan.results
    .filter(entry => entry.outcome === 'added' || entry.outcome === 'updated')
    .map(entry => byId.get(entry.id))
    .filter(flight => flight && flight.status === 'unknown' && !isConfirmed(flight)).length;
  if (pendingUnknown) {
    warnings.push(`有 ${pendingUnknown} 条导入记录状态为待确认：批准后会写入档案，但不会计入收藏、统计与护照，直到你在飞行档案中确认`);
  }
  const outcomes = plan.results || [];
  return {
    adapter: adapter?.id || 'custom',
    adapterVersion: adapter?.version || 0,
    mapping,
    missing,
    warnings,
    total: mapped.length,
    accepted: plan.added + plan.updated + plan.duplicates,
    added: plan.added,
    updated: plan.updated,
    conflicts: plan.conflicts,
    duplicates: plan.duplicates,
    pendingUnknown,
    invalid: plan.errors,
    outcomes,
    samples: mapped.slice(0, 5),
    // The proposal the import would file, and what the archive would become if
    // every item of it were approved. Nothing here has been written.
    items: plan.items,
    flights: plan.flights,
    source,
  };
}

/**
 * File an import as a change set. The file itself is recorded as an evidence
 * artefact — its bytes are never stored, only what identifies it — and every
 * item cites it, so no proposal ever rests on nothing. The same file filed
 * twice files nothing the second time.
 */
export function applyImport(state, preview, options = {}) {
  const now = options.now || new Date().toISOString();
  const items = preview.items || [];
  if (!items.length) {
    return { state, changeSet: null, artifactId: null, outcome: 'nothing_to_propose', duplicate: false };
  }
  const hash = /^[0-9a-f]{64}$/.test(String(options.sha256 || '')) ? options.sha256 : null;
  const seed = hash || sha256Hex(String(preview.source || '') + '\n' + JSON.stringify(items));
  const artifactId = 'import-' + seed.slice(0, 32);
  const artifacts = state.artifacts || [];
  const known = artifacts.some(artifact => artifact.id === artifactId);
  const artifact = {
    id: artifactId,
    kind: 'file',
    origin: String(preview.source || 'import').slice(0, 500),
    receivedAt: now,
    ...(hash ? { contentSha256: hash } : {}),
    ...(Number.isInteger(options.bytes) ? { bytes: options.bytes } : {}),
    retention: 'device',
  };
  const withEvidence = items.map(item => ({ ...item, evidenceIds: [artifactId] }));
  const filed = proposeChangeSet(
    { ...state, artifacts: known ? artifacts : [...artifacts, artifact] },
    {
      author: 'import',
      source: { kind: 'import', ref: preview.source },
      idempotencyKey: changeSetKey('import', { kind: 'import', ref: preview.source }, withEvidence),
      items: withEvidence,
      createdAt: now,
      updatedAt: now,
    },
    { now },
  );
  return {
    state: filed.state,
    changeSet: filed.changeSet,
    artifactId,
    outcome: filed.duplicate ? 'duplicate' : 'proposed',
    duplicate: filed.duplicate,
  };
}

export function importReport(preview, meta = {}) {
  return {
    kind: 'aerion-import-report',
    version: 2,
    at: meta.at || new Date().toISOString(),
    source: meta.source || preview.source,
    sha256: meta.sha256 || null,
    adapter: preview.adapter,
    adapterVersion: preview.adapterVersion,
    mapping: preview.mapping,
    counts: {
      total: preview.total,
      accepted: preview.accepted,
      proposed: (preview.items || []).length,
      added: preview.added,
      updated: preview.updated,
      conflicts: preview.conflicts.length,
      duplicates: preview.duplicates,
      pendingUnknown: preview.pendingUnknown,
      invalid: preview.invalid.length,
    },
    warnings: preview.warnings,
    invalid: preview.invalid,
    conflicts: preview.conflicts.slice(0, 200),
    conflictsTruncated: preview.conflicts.length > 200,
    sample: preview.samples || preview.outcomes.slice(0, 5),
  };
}
