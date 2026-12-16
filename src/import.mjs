// Import adapters and dry-run planning. The UI must preview first; applying is
// a single call to the existing locked save, so a failed save leaves the
// previous archive untouched.
import { isConfirmed, mergeFlights } from './core.mjs';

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
  id: ['id', 'uuid'],
};

const normalize = value => String(value ?? '').replace(/^\uFEFF/, '').trim().toLowerCase().replace(/[\s_.-]+/g, '');

const ADAPTERS = [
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
  const byNormalized = new Map(headers.map(header => [normalize(header), header]));
  const mapping = {};
  for (const field of FIELDS) {
    const chosen = override[field];
    if (chosen) {
      const header = byNormalized.get(normalize(chosen));
      if (header !== undefined) {
        mapping[field] = header;
        continue;
      }
    }
    for (const alias of ALIASES[field] || []) {
      const header = byNormalized.get(normalize(alias));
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

function mapRow(row, mapping) {
  const mapped = {};
  for (const field of FIELDS) {
    const header = mapping[field];
    if (header === undefined || row[header] === undefined) continue;
    mapped[field] = field === 'status' ? mapStatus(row[header]) : row[header];
  }
  return mapped;
}

export function previewImport(existing, table, airports, options = {}) {
  const headers = table.headers || [];
  const adapter = options.adapter !== undefined ? options.adapter : detectAdapter(headers);
  const mapping = options.mapping || resolveMapping(headers);
  const missing = REQUIRED_FIELDS.filter(field => !mapping[field]);
  const mapped = (table.rows || []).map(row => mapRow(row, mapping));
  const source = options.source || 'import.csv';
  const result = mergeFlights(existing, mapped, airports, {
    source: { kind: 'import', ref: source },
    now: options.now,
  });
  const warnings = [];
  if (missing.length) warnings.push('需要映射必填列：' + missing.join(', '));
  if (!mapping.status) warnings.push('未映射“状态”列：导入记录会标记为待确认，不会自动算作已完成经历');
  for (const header of headers) {
    if (!Object.values(mapping).includes(header)) warnings.push('未映射列：' + header);
  }
  // Rows that will be written but will not count until the user confirms them.
  // The gate is the passenger experience, not the status: a row whose status is
  // unknown but whose experience is already evidenced is not pending.
  const byId = new Map(result.flights.map(flight => [flight.id, flight]));
  const pendingUnknown = result.results
    .filter(entry => entry.outcome === 'added' || entry.outcome === 'updated')
    .map(entry => byId.get(entry.id))
    .filter(flight => flight && flight.status === 'unknown' && !isConfirmed(flight)).length;
  if (pendingUnknown) {
    warnings.push(`有 ${pendingUnknown} 条导入记录状态为待确认：会写入档案，但不会计入收藏、统计与护照，直到你在飞行档案中确认`);
  }
  const outcomes = result.results || [];
  return {
    adapter: adapter?.id || 'custom',
    adapterVersion: adapter?.version || 0,
    mapping,
    missing,
    warnings,
    total: mapped.length,
    accepted: result.added + result.updated + result.duplicates,
    added: result.added,
    updated: result.updated,
    conflicts: result.conflicts,
    duplicates: result.duplicates,
    pendingUnknown,
    invalid: result.errors,
    outcomes,
    samples: mapped.slice(0, 5),
    flights: result.flights,
    source,
  };
}

export function applyImport(state, preview) {
  return { ...state, flights: preview.flights };
}

export function importReport(preview, meta = {}) {
  return {
    kind: 'aerion-import-report',
    version: 1,
    at: meta.at || new Date().toISOString(),
    source: meta.source || preview.source,
    sha256: meta.sha256 || null,
    adapter: preview.adapter,
    adapterVersion: preview.adapterVersion,
    mapping: preview.mapping,
    counts: {
      total: preview.total,
      accepted: preview.accepted,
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
