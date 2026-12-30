// Generic runtime for schema/archive.json. All field names, limits and
// migration steps come from src/schema-data.mjs, which is generated from the
// JSON source of truth. Keep logic here small and auditable.
import spec from './schema-data.mjs';

export const SCHEMA_VERSION = spec.version;
export const LIMITS = spec.limits;
export const CSV_FIELDS = spec.csv;

export class SchemaError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'SchemaError';
    this.code = code;
    this.details = details;
  }
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const present = value => value !== undefined && value !== null && value !== '';
const clone = value => JSON.parse(JSON.stringify(value));
const utcToday = now => (now || new Date()).toISOString().slice(0, 10);
const newId = () =>
  globalThis.crypto?.randomUUID?.() ||
  `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

// Airport codes are only ever accepted against the airport table. A caller that
// has no table gets an explicit error instead of a silently unvalidated code:
// an unvalidated endpoint later produces a leg with no distance and no country.
function hasAirport(airports, code) {
  if (!airports) {
    throw new SchemaError('airport_table_required', 'Airport codes can only be validated against the airport table', { code });
  }
  return airports instanceof Map ? airports.has(code) : Object.prototype.hasOwnProperty.call(airports, code);
}

function fieldError(path, reason, message) {
  return new SchemaError('invalid_field', message || `Invalid ${path}`, { path, reason });
}

function isDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function textValue(path, raw, rule, required) {
  if (!present(raw)) {
    if (required) throw fieldError(path, 'required', `${path} is required`);
    return undefined;
  }
  if (typeof raw !== 'string') throw fieldError(path, 'type', `${path} must be text`);
  const value = raw.trim();
  if (rule.min !== undefined && value.length < rule.min) {
    throw fieldError(path, 'min', `${path} is too short`);
  }
  if (rule.max !== undefined && value.length > rule.max) {
    throw fieldError(path, 'max', `${path} is too long`);
  }
  return value;
}

function codeValue(path, raw, rule, required) {
  const value = textValue(path, raw, rule, required);
  if (value === undefined) return undefined;
  const code = value.toUpperCase();
  const pattern = new RegExp(`^[A-Z0-9]{${rule.min},${rule.max}}$`);
  if (!pattern.test(code)) throw fieldError(path, 'code', `${path} must be ${rule.min}–${rule.max} letters or digits`);
  return code;
}

// An IANA zone name has at most three segments and each one starts with a
// letter. A `+` is allowed only where the IANA database itself writes one
// (`Etc/GMT+8`), so an offset such as `UTC+8` is refused instead of being
// stored as a zone: this archive records a name someone stated, never an
// offset it would have to interpret.
const ZONE_NAME = /^[A-Za-z][A-Za-z0-9_-]*(?:\/[A-Za-z][A-Za-z0-9_+-]*){0,2}$/;
const ZONE_WITH_PLUS = /^Etc\/GMT[+-][0-9]{1,2}$/;
const isZoneName = value => ZONE_NAME.test(value) && (!value.includes('+') || ZONE_WITH_PLUS.test(value));

function normalizeValue(name, path, rule, raw, options) {
  const required = options.required;
  const key = path.split('.').at(-1);
  const airports = options.airports;

  switch (rule.type) {
    case 'text':
      if (key === 'id' && !present(raw) && options.generateId) return newId();
      return textValue(path, raw, rule, required);
    case 'code':
      return codeValue(path, raw, rule, required);
    case 'date': {
      const value = textValue(path, raw, rule, required);
      if (value !== undefined && !isDate(value)) throw fieldError(path, 'date', `${path} must be a real YYYY-MM-DD date`);
      return value;
    }
    case 'datetime': {
      const value = textValue(path, raw, rule, required);
      if (value !== undefined && Number.isNaN(Date.parse(value))) {
        throw fieldError(path, 'datetime', `${path} must be an ISO timestamp`);
      }
      return value;
    }
    // A clock time as the traveller or a source wrote it, local to the airport
    // it belongs to. `8:30` is stored as `08:30`; seconds, a 24th hour and a
    // zone offset are not a clock time this archive can state.
    case 'time': {
      const value = textValue(path, raw, rule, required);
      if (value === undefined) return undefined;
      const match = /^([0-9]{1,2}):([0-9]{2})$/.exec(value);
      if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) {
        throw fieldError(path, 'time', `${path} must be a HH:MM clock time`);
      }
      return `${match[1].padStart(2, '0')}:${match[2]}`;
    }
    // An IANA zone name, stored only when someone stated it. The shape is
    // checked; the name is not looked up, because the repository has no zone
    // table and nothing in this build derives an instant from a zone.
    case 'zone': {
      const value = textValue(path, raw, rule, required);
      if (value === undefined) return undefined;
      if (!isZoneName(value)) throw fieldError(path, 'zone', `${path} must be an IANA time zone name`);
      return value;
    }
    case 'sha256': {
      const value = textValue(path, raw, { min: 64, max: 64 }, required);
      if (value === undefined) return undefined;
      const digest = value.toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(digest)) throw fieldError(path, 'sha256', `${path} must be a SHA-256 digest`);
      return digest;
    }
    case 'url': {
      const value = textValue(path, raw, { ...rule, max: rule.max || 2000 }, required);
      if (value === undefined) return undefined;
      let url;
      try {
        url = new URL(value);
      } catch {
        throw fieldError(path, 'url', `${path} must be a valid HTTPS URL`);
      }
      if (url.protocol !== 'https:' || url.username || url.password) {
        throw fieldError(path, 'url', `${path} must be a public HTTPS URL without credentials`);
      }
      return url.href;
    }
    case 'airport': {
      const value = codeValue(path, raw, { min: 3, max: 3 }, required);
      if (value === undefined) return undefined;
      if (!/^[A-Z]{3}$/.test(value) || !hasAirport(airports, value)) {
        throw fieldError(path, 'airport', `${path} is not a known airport`);
      }
      return value;
    }
    case 'enum': {
      if (!present(raw)) {
        if (rule.default !== undefined) return rule.default;
        if (required) throw fieldError(path, 'required', `${path} is required`);
        return undefined;
      }
      if (!rule.values.includes(raw)) throw fieldError(path, 'enum', `${path} has an unsupported value`);
      return raw;
    }
    case 'int': {
      if (!present(raw)) {
        if (rule.default !== undefined) return rule.default;
        if (required) throw fieldError(path, 'required', `${path} is required`);
        return undefined;
      }
      const value = typeof raw === 'string' && /^-?\d+$/.test(raw.trim()) ? Number(raw) : raw;
      if (!Number.isInteger(value) || value < rule.min || value > rule.max) {
        throw fieldError(path, 'int', `${path} is outside ${rule.min}–${rule.max}`);
      }
      return value;
    }
    case 'boolean': {
      if (raw === undefined || raw === null) {
        if (required) throw fieldError(path, 'required', `${path} is required`);
        return undefined;
      }
      if (typeof raw !== 'boolean') throw fieldError(path, 'boolean', `${path} must be true or false`);
      return raw;
    }
    case 'array': {
      if (!Array.isArray(raw)) {
        if (required) throw fieldError(path, 'array', `${path} must be an array`);
        return undefined;
      }
      return raw;
    }
    case 'stringArray': {
      if (!present(raw)) {
        if (required) throw fieldError(path, 'required', `${path} is required`);
        return undefined;
      }
      if (!Array.isArray(raw)) throw fieldError(path, 'array', `${path} must be an array`);
      if (raw.length > rule.max) throw fieldError(path, 'array', `${path} has too many items`);
      return raw.map((item, index) => textValue(`${path}.${index}`, item, { max: 500 }, true));
    }
    case 'object': {
      if (!present(raw)) {
        if (required) throw fieldError(path, 'required', `${path} is required`);
        return undefined;
      }
      if (!object(raw)) throw fieldError(path, 'object', `${path} must be an object`);
      return clone(raw);
    }
    case 'source': {
      if (!present(raw)) return undefined;
      if (typeof raw === 'string') return { kind: 'import', ref: raw.slice(0, 200) };
      return normalizeRecord('source', raw);
    }
    default:
      throw new SchemaError('invalid_schema', `Unknown field type ${rule.type}`);
  }
}

function normalizeRecord(name, input, options = {}) {
  if (!object(input)) throw new SchemaError('invalid_record', `${name} must be an object`);
  const definition = spec[name];
  if (!definition) throw new SchemaError('invalid_schema', `Unknown contract ${name}`);
  const source = { ...input };
  for (const [alias, canonical] of Object.entries(definition.aliases || {})) {
    if (!present(source[canonical]) && present(source[alias])) source[canonical] = source[alias];
  }
  const required = new Set(definition.required);
  const result = {};
  // A caller that passes an `errors` array wants every error this record
  // carries instead of the first one, so that a record which is still
  // incomplete can be checked one field at a time. Without the array nothing
  // changes: the first error is thrown, exactly as before.
  const collect = Array.isArray(options.errors) ? options.errors : null;
  const failed = new Set();
  const fail = error => {
    if (!collect) throw error;
    collect.push(error);
  };
  for (const [key, rule] of Object.entries(definition.fields)) {
    try {
      const value = normalizeValue(name, key, rule, source[key], { ...options, required: required.has(key) });
      if (value !== undefined) result[key] = value;
    } catch (error) {
      failed.add(key);
      fail(error);
    }
  }
  if (name === 'flight') {
    // Two endpoints that both failed are two absences, not one airport: a rule
    // that spans two fields is only asked about fields that normalised.
    if (!failed.has('from') && !failed.has('to') && result.from === result.to) {
      fail(fieldError('to', 'same_airport', 'from and to must differ'));
    }
    // An arrival date is stated only when the leg lands on another day. One
    // that repeats the departure date says nothing a missing field does not,
    // and one before it is a typo rather than a fact to store.
    if (result.arrivalDate && result.date) {
      if (result.arrivalDate < result.date) {
        fail(fieldError('arrivalDate', 'before_departure', 'arrivalDate must not be before date'));
      }
      if (result.arrivalDate === result.date) delete result.arrivalDate;
    }
  }
  if (name === 'mission') {
    if (result.category === 'airport') {
      if (!result.airport) fail(fieldError('airport', 'required', 'airport missions need an airport'));
      if (result.target !== 1) fail(fieldError('target', 'airport_target', 'airport missions target exactly one airport'));
    } else {
      delete result.airport;
    }
  }
  if (name === 'entityFact' && result.validFrom && result.validTo && result.validTo < result.validFrom) {
    fail(fieldError('validTo', 'before_valid_from', 'validTo must not be before validFrom'));
  }
  return result;
}

export function normalizeFlight(input, airports, options = {}) {
  const flight = normalizeRecord('flight', input, { ...options, airports });
  // The occurrence and the experience are facts of their own: a record that
  // states them keeps them, and a record that does not gets the values the
  // traveller's own status implies. `deriveFacts: false` leaves them open so a
  // caller can tell "not stated" from "derived" (see applyUserEdit).
  if (options.deriveFacts !== false) applyFacts(flight);
  if (!flight.source) flight.source = { kind: 'user' };
  if (Array.isArray(input.mergeLog)) {
    flight.mergeLog = [];
    for (const item of input.mergeLog.slice(-spec.flight.fields.mergeLog.max)) {
      try {
        flight.mergeLog.push(normalizeRecord('merge', item));
      } catch {
        // Merge telemetry is not a ledger fact; malformed entries are dropped.
      }
    }
    if (!flight.mergeLog.length) delete flight.mergeLog;
  } else {
    delete flight.mergeLog;
  }
  if (options.generateId) {
    const at = options.now || new Date().toISOString();
    if (!flight.createdAt) flight.createdAt = at;
    if (!flight.updatedAt) flight.updatedAt = at;
  }
  return flight;
}

export function normalizeSource(input) {
  const value = normalizeValue('source', 'source', { type: 'source' }, input, { required: true });
  return value;
}

// The two facts a leg carries beside the traveller's own status: what happened
// to the flight (occurrence) and whether the traveller was on it (experience).
// `schema.derived.statusFacts` is the single table that maps one to the other,
// so the migration, the runtime and the Python mirror can never disagree.
export const STATUS_FACTS = Object.freeze(spec.derived?.statusFacts || {});
export const factsFor = status => STATUS_FACTS[status] || STATUS_FACTS.unknown || { occurrence: 'unknown', experience: 'unconfirmed' };

// Fill the facts a record leaves open. A stated fact is never overwritten:
// derivation is a default, never a correction.
function applyFacts(flight) {
  const facts = factsFor(flight.status);
  for (const key of ['occurrence', 'experience']) {
    if (!present(flight[key])) flight[key] = facts[key];
  }
  return flight;
}

// A draft is an unconfirmed memory, so it needs no date, no airports and no
// flight number. Normalising it never moves a timestamp: `updatedAt` is written
// by the caller that edits the draft, which keeps a re-read of the archive
// byte-stable. A structured draft also carries its provenance: one span per
// extracted field, naming the artefact and the offsets it was read from.
export function normalizeDraft(input, options = {}) {
  const draft = normalizeRecord('draft', input, { ...options, generateId: true });
  const at = options.now || new Date().toISOString();
  if (!draft.createdAt) draft.createdAt = at;
  if (!draft.updatedAt) draft.updatedAt = at;
  if (Array.isArray(input.provenance)) {
    if (input.provenance.length > spec.draft.fields.provenance.max) {
      throw new SchemaError('archive_limit', 'Too many provenance spans in a draft');
    }
    draft.provenance = input.provenance.map((span, index) => {
      const row = normalizeRecord('draftSpan', span, {});
      if (row.end < row.start) throw fieldError(`provenance.${index}`, 'span', 'A provenance span ends before it starts');
      return row;
    });
  } else {
    delete draft.provenance;
  }
  return draft;
}

export function normalizeEvidence(input, options = {}) {
  return normalizeRecord('evidence', input, options);
}

// A change set is a proposal, never a fact: it says what a leg could become and
// names the revision the proposal was computed against. Normalising it never
// moves a timestamp and never touches the ledger.
const CHANGE_META = new Set(['revision', 'updatedAt', 'mergeLog', 'source', 'createdAt']);
export function normalizeChangeSet(input, options = {}) {
  const set = normalizeRecord('changeSet', input, { ...options, generateId: true });
  const at = options.now || new Date().toISOString();
  if (!set.createdAt) set.createdAt = at;
  if (!set.updatedAt) set.updatedAt = at;
  if (!Array.isArray(input.items) || !input.items.length) {
    throw new SchemaError('change_without_items', 'A change set needs at least one item');
  }
  if (input.items.length > spec.changeSet.fields.items.max) {
    throw new SchemaError('archive_limit', 'Too many items in a change set');
  }
  const flightFields = spec.flight.fields;
  const maxChanges = spec.changeItem.fields.changes.max;
  set.items = input.items.map((item, index) => {
    const normalized = normalizeRecord('changeItem', item, {});
    if (!Array.isArray(item.changes) || !item.changes.length) {
      throw new SchemaError('change_item_empty', `Change item ${index} states no field change`, { item: index });
    }
    if (item.changes.length > maxChanges) {
      throw new SchemaError('archive_limit', 'Too many field changes in an item');
    }
    normalized.changes = item.changes.map(change => {
      const value = normalizeRecord('fieldChange', change, {});
      const path = `items.${index}.${value.field}`;
      if (!Object.prototype.hasOwnProperty.call(flightFields, value.field)) {
        throw fieldError(path, 'field', `Unknown flight field ${value.field}`);
      }
      if (CHANGE_META.has(value.field) || (value.field === 'id' && normalized.legId)) {
        throw fieldError(path, 'meta', `${value.field} is not a field a change set may propose`);
      }
      return value;
    });
    // A leg is named together with the revision the diff was computed against:
    // without it the compare-and-swap at commit time has nothing to compare to.
    if (normalized.legId && !normalized.base) {
      throw new SchemaError('change_base_required', `Change item ${index} names a leg without its revision`, { item: index });
    }
    if (!normalized.legId) delete normalized.base;
    return normalized;
  });
  if (Array.isArray(input.conflicts)) {
    const conflicts = input.conflicts
      .slice(0, spec.changeSet.fields.conflicts.max)
      .map(entry => normalizeRecord('changeConflict', entry, {}));
    if (conflicts.length) set.conflicts = conflicts;
    else delete set.conflicts;
  } else {
    delete set.conflicts;
  }
  return set;
}

export function normalizeMission(input, airports, options = {}) {
  const mission = normalizeRecord('mission', input, { ...options, airports, generateId: true });
  if (Array.isArray(input.runs)) {
    const runs = [];
    for (const run of input.runs.slice(-spec.mission.fields.runs.max)) {
      try {
        runs.push(normalizeRecord('run', run, {}));
      } catch {
        // Historical runs are telemetry, not ledger facts: invalid rows are dropped.
      }
    }
    mission.runs = runs;
  } else {
    mission.runs = [];
  }
  if (Array.isArray(input.evidence)) {
    mission.evidence = input.evidence
      .slice(-spec.mission.fields.evidence.max)
      .map(item => normalizeEvidence(item));
  } else {
    mission.evidence = [];
  }
  return mission;
}

export function normalizeWish(input, options = {}) {
  return normalizeRecord('wish', input, { ...options, generateId: true });
}

export function normalizeAgentResult(input) {
  if (!object(input)) throw new SchemaError('invalid_record', 'agentResult must be an object');
  const definition = spec.agentResult;
  const required = new Set(definition.required);
  const result = {};
  for (const [key, rule] of Object.entries(definition.fields)) {
    if (rule.type === 'array') {
      if (!Array.isArray(input[key])) throw fieldError(key, 'array', `${key} must be an array`);
      if (input[key].length > rule.max) throw fieldError(key, 'array', `${key} has too many items`);
      result[key] = input[key].map(item => normalizeRecord(rule.item, item, {}));
    } else if (rule.type === 'stringArray') {
      result[key] = normalizeValue('agentResult', key, rule, input[key], { required: required.has(key) });
    } else {
      const value = normalizeValue('agentResult', key, rule, input[key], { required: required.has(key) });
      if (value !== undefined) result[key] = value;
    }
  }
  return result;
}

export function flightKey(flight) {
  const keys = present(flight.flightNumber) ? spec.flight.identity : spec.flight.identityFallback;
  return keys.map(key => String(flight[key] ?? '').toUpperCase()).join('|');
}

const IDENTITY_FIELDS = [...new Set([...spec.flight.identity, ...spec.flight.identityFallback])];
// Fields outside the key whose recorded disagreement still makes two rows of
// one key different legs. The operating carrier is deliberately not part of
// the key: the key is the public identity shared with Circle peers and sync
// devices, so its format must stay stable. A contradiction on these fields is
// refused at import instead of being merged away.
const CONFLICT_FIELDS = [...new Set([...IDENTITY_FIELDS, ...(spec.flight.conflictFields || [])])];
const upper = value => (present(value) ? String(value).toUpperCase() : '');

/**
 * The field on which two rows of the same flight key contradict each other,
 * or '' when they agree. A field only conflicts when both rows record it and
 * the values differ; a row that simply does not record a field is poorer, not
 * contradictory, so an import may still enrich it.
 */
export function identityConflict(existing, incoming) {
  for (const field of CONFLICT_FIELDS) {
    const a = upper(existing[field]), b = upper(incoming[field]);
    if (a && b && a !== b) return field;
  }
  return '';
}

function applyStep(archive, step, today) {
  // Archive-level steps run before the flight loop: they add or remove a whole
  // collection, so they must never be applied row by row.
  if (step.op === 'archiveDefault') {
    for (const [key, value] of Object.entries(step.values)) {
      if (!present(archive[key])) archive[key] = clone(value);
    }
    return archive;
  }
  if (step.op === 'archiveDrop') {
    for (const key of step.keys) delete archive[key];
    return archive;
  }
  // A field a newer version added to the records of one collection. A build
  // that predates the version would drop it silently, so the export leaves it
  // out on purpose.
  if (step.op === 'collectionDrop') {
    const rows = Array.isArray(archive[step.collection]) ? archive[step.collection] : [];
    for (const row of rows) {
      if (object(row)) for (const key of step.keys) delete row[key];
    }
    return archive;
  }
  const flights = Array.isArray(archive.flights) ? archive.flights : [];
  for (const flight of flights) {
    if (!object(flight)) continue;
    if (step.op === 'copy') {
      if (!present(flight[step.to]) && present(flight[step.from])) flight[step.to] = flight[step.from];
    } else if (step.op === 'rename') {
      if (!present(flight[step.to]) && present(flight[step.from])) flight[step.to] = flight[step.from];
      delete flight[step.from];
    } else if (step.op === 'drop') {
      for (const key of step.keys) delete flight[key];
    } else if (step.op === 'statusFromDate') {
      if (!present(flight.status) && isDate(flight.date)) {
        flight.status = flight.date <= today ? 'flown' : 'scheduled';
      }
    } else if (step.op === 'factsFromStatus') {
      // v3 → v4: a leg becomes an occurrence plus a passenger experience. A leg
      // that already states either keeps what it states, so the step is lossless
      // and idempotent.
      applyFacts(flight);
    } else if (step.op === 'source') {
      if (!present(flight.source)) {
        flight.source = { kind: step.kind, ...(step.ref ? { ref: step.ref } : {}) };
      }
    } else if (step.op === 'default') {
      for (const [key, value] of Object.entries(step.values)) {
        if (!present(flight[key])) flight[key] = value;
      }
    } else {
      throw new SchemaError('invalid_schema', `Unknown migration op ${step.op}`);
    }
  }
  return archive;
}

export function migrateArchive(input, options = {}) {
  if (!object(input)) throw new SchemaError('invalid_record', 'Archive must be an object');
  const version = input.version;
  if (!Number.isInteger(version) || version < 1) {
    throw new SchemaError('invalid_version', 'Archive version must be a positive integer', { version });
  }
  if (version > SCHEMA_VERSION) {
    throw new SchemaError(
      'unsupported_future_version',
      `Archive schema v${version} is newer than this build (v${SCHEMA_VERSION}). See docs/MIGRATIONS.md.`,
      { version, supported: SCHEMA_VERSION },
    );
  }
  const archive = clone(input);
  const today = utcToday(options.now);
  for (let current = version; current < SCHEMA_VERSION; current++) {
    const migration = spec.migrations[String(current)];
    if (!migration) {
      throw new SchemaError('missing_migration', `No migration from v${current} to v${current + 1}`);
    }
    for (const step of migration.up) applyStep(archive, step, today);
    archive.version = current + 1;
  }
  return archive;
}

export function downgradeArchive(input, options = {}) {
  if (!object(input) || !Number.isInteger(input.version)) {
    throw new SchemaError('invalid_version', 'Archive version must be a positive integer');
  }
  // `to` is the oldest shape the caller can read. Exporting for an older build
  // stops there: v4 -> v3 drops the v4-only facts and collections, which is
  // what makes the file loadable by a build that has never heard of them.
  const target = Number.isInteger(options.to) ? options.to : 1;
  if (target < 1 || target > input.version) {
    throw new SchemaError('invalid_version', `Cannot downgrade v${input.version} to v${target}`);
  }
  const archive = clone(input);
  const today = utcToday(options.now);
  for (let current = archive.version; current > target; current--) {
    const migration = spec.migrations[String(current - 1)];
    if (!migration || !migration.down) {
      throw new SchemaError('missing_migration', `No downgrade from v${current} to v${current - 1}`);
    }
    for (const step of migration.down) applyStep(archive, step, today);
    archive.version = current - 1;
  }
  return archive;
}

export function normalizeArchive(input, airports, options = {}) {
  if (!object(input)) throw new SchemaError('invalid_record', 'Archive must be an object');
  const archive = migrateArchive(input, options);
  if (!Array.isArray(archive.flights)) throw new SchemaError('invalid_archive', 'flights must be an array');
  if (!Array.isArray(archive.missions)) throw new SchemaError('invalid_archive', 'missions must be an array');
  if (archive.flights.length > LIMITS.flights) throw new SchemaError('archive_limit', 'Too many flights');
  if (archive.missions.length > LIMITS.missions) throw new SchemaError('archive_limit', 'Too many missions');

  const flights = [];
  const ids = new Set();
  const keys = new Set();
  for (const row of archive.flights) {
    const flight = normalizeFlight(row, airports, { generateId: false });
    if (ids.has(flight.id)) throw new SchemaError('duplicate_flight_id', `Duplicate flight id ${flight.id}`, { id: flight.id });
    const key = flightKey(flight);
    if (keys.has(key)) throw new SchemaError('duplicate_flight', `Duplicate flight ${key}`, { key });
    ids.add(flight.id);
    keys.add(key);
    flights.push(flight);
  }

  const missions = [];
  const missionIds = new Set();
  for (const row of archive.missions) {
    const mission = normalizeMission(row, airports);
    if (missionIds.has(mission.id)) {
      throw new SchemaError('duplicate_mission_id', `Duplicate mission id ${mission.id}`, { id: mission.id });
    }
    missionIds.add(mission.id);
    missions.push(mission);
  }

  // A wish is an intention, never evidence: it is stored, exported and synced
  // like the rest of the archive, and its achieved state is always derived
  // from confirmed legs at read time. The collection is optional in the
  // contract, so an archive without one normalises to an empty wishlist.
  const collection = (key, limit) => {
    const raw = archive[key] === undefined ? [] : archive[key];
    if (!Array.isArray(raw)) throw new SchemaError('invalid_archive', `${key} must be an array`);
    if (raw.length > limit) throw new SchemaError('archive_limit', `Too many ${key}`);
    return raw;
  };
  const wishes = [];
  const wishIds = new Set();
  for (const row of collection('wishes', LIMITS.wishes)) {
    const wish = normalizeWish(row);
    if (wishIds.has(wish.id)) {
      throw new SchemaError('duplicate_wish_id', `Duplicate wish id ${wish.id}`, { id: wish.id });
    }
    wishIds.add(wish.id);
    wishes.push(wish);
  }

  const audit = [];
  if (Array.isArray(archive.audit)) {
    for (const entry of archive.audit.slice(-spec.archive.fields.audit.max)) {
      try {
        audit.push(normalizeRecord('audit', entry));
      } catch {
        // Keep the ledger usable if a historical audit row is malformed.
      }
    }
  }

  // Artefacts are the evidence records: an assertion may only cite what the
  // same archive holds, so they are normalised before anything that cites them.
  // The bytes never live here, only what identifies them.
  const artifacts = [];
  const artifactIds = new Set();
  for (const row of collection('artifacts', LIMITS.artifacts)) {
    const artifact = normalizeRecord('artifact', row);
    if (artifactIds.has(artifact.id)) {
      throw new SchemaError('duplicate_artifact_id', `Duplicate artifact id ${artifact.id}`, { id: artifact.id });
    }
    artifactIds.add(artifact.id);
    artifacts.push(artifact);
  }

  // A draft is a memory that is not yet a leg. It is stored, edited and deleted
  // like everything else, and it is read by nothing that counts: no denominator,
  // no wall tile, no statistic and no share card ever sees it.
  const drafts = [];
  const draftIds = new Set();
  for (const row of collection('drafts', LIMITS.drafts)) {
    const draft = normalizeDraft(row, { now: options.now });
    if (draftIds.has(draft.id)) {
      throw new SchemaError('duplicate_draft_id', `Duplicate draft id ${draft.id}`, { id: draft.id });
    }
    draftIds.add(draft.id);
    for (const id of draft.artifactIds || []) {
      if (!artifactIds.has(id)) {
        throw new SchemaError('draft_artifact_unknown', `Draft ${draft.id} cites unknown evidence record ${id}`, { id, draft: draft.id });
      }
    }
    // A span is provenance: it must point into an artefact the same archive
    // holds, or it is a claim nobody can check.
    for (const span of draft.provenance || []) {
      if (!artifactIds.has(span.artifactId)) {
        throw new SchemaError('draft_span_unknown_artifact', `Draft ${draft.id} cites a span in unknown evidence record ${span.artifactId}`, { id: span.artifactId, draft: draft.id });
      }
    }
    drafts.push(draft);
  }

  // An assertion is the evidence trail for one field. It never changes a field
  // by itself, and it is never accepted without the evidence record it rests on:
  // an assertion nobody can check is a claim, not a trail.
  const assertions = [];
  const assertionIds = new Set();
  for (const row of collection('assertions', LIMITS.assertions)) {
    const assertion = normalizeRecord('assertion', row);
    if (assertionIds.has(assertion.id)) {
      throw new SchemaError('duplicate_assertion_id', `Duplicate assertion id ${assertion.id}`, { id: assertion.id });
    }
    assertionIds.add(assertion.id);
    const evidence = assertion.evidenceIds || [];
    if (!evidence.length) {
      throw new SchemaError('assertion_without_evidence', `Assertion ${assertion.id} cites no evidence record`, { id: assertion.id });
    }
    for (const id of evidence) {
      if (!artifactIds.has(id)) {
        throw new SchemaError('assertion_evidence_unknown', `Assertion ${assertion.id} cites unknown evidence record ${id}`, { id, assertion: assertion.id });
      }
    }
    if (assertion.verdict === 'source_verified' && !assertion.contentSha256) {
      throw new SchemaError('assertion_digest_required', `Assertion ${assertion.id} is marked verified without a content digest`, { id: assertion.id });
    }
    assertions.push(assertion);
  }

  // A change set is a proposal, not a record: it stays in the archive until the
  // traveller approves, rejects or clears it, and it is read by nothing that
  // counts. Its evidence must resolve in the same archive, exactly like an
  // assertion's, and its idempotency key is unique so a replay files nothing.
  const changeSets = [];
  const changeSetIds = new Set();
  const changeKeys = new Set();
  for (const row of collection('changeSets', LIMITS.changeSets)) {
    const set = normalizeChangeSet(row, { now: options.now });
    if (changeSetIds.has(set.id)) {
      throw new SchemaError('duplicate_change_set_id', `Duplicate change set id ${set.id}`, { id: set.id });
    }
    if (changeKeys.has(set.idempotencyKey)) {
      throw new SchemaError('duplicate_change_key', `Duplicate change set key ${set.idempotencyKey}`, { key: set.idempotencyKey });
    }
    changeSetIds.add(set.id);
    changeKeys.add(set.idempotencyKey);
    for (const item of set.items) {
      for (const id of item.evidenceIds || []) {
        if (!artifactIds.has(id)) {
          throw new SchemaError('change_evidence_unknown', `Change set ${set.id} cites unknown evidence record ${id}`, { id, changeSet: set.id });
        }
      }
      // An item proposed from a structured draft names it, so the draft can be
      // marked promoted once the leg is written. The draft must be here too.
      if (item.draftId && !draftIds.has(item.draftId)) {
        throw new SchemaError('change_draft_unknown', `Change set ${set.id} proposes an item from unknown draft ${item.draftId}`, { id: item.draftId, changeSet: set.id });
      }
    }
    changeSets.push(set);
  }

  // Personal memory is the traveller's own authorised preference store. It is
  // never a ledger fact: nothing that counts reads it, every item names its
  // source and updatedAt, and a one-off trip item (scope "trip") is kept apart
  // from permanent preferences.
  const memory = [];
  const memoryIds = new Set();
  for (const row of collection('memory', LIMITS.memory)) {
    const item = normalizeRecord('memory', row);
    if (memoryIds.has(item.id)) {
      throw new SchemaError('duplicate_memory_id', `Duplicate memory id ${item.id}`, { id: item.id });
    }
    memoryIds.add(item.id);
    memory.push(item);
  }

  // Time-versioned entity facts carry their own validity window and source.
  // A lookup never falls back to a fact outside the leg's date.
  const entityFacts = [];
  const factIds = new Set();
  for (const row of collection('entityFacts', LIMITS.entityFacts)) {
    const fact = normalizeRecord('entityFact', row);
    if (factIds.has(fact.id)) {
      throw new SchemaError('duplicate_entity_fact_id', `Duplicate entity fact id ${fact.id}`, { id: fact.id });
    }
    factIds.add(fact.id);
    entityFacts.push(fact);
  }

  // Settings are the traveller's own interface choices and never a ledger
  // fact: nothing that counts reads them. The key is optional, so an archive
  // without one normalises to an empty object, and a value this build cannot
  // read is dropped instead of refusing the archive — a preference must never
  // cost a traveller the ledger.
  let settings = {};
  if (archive.settings !== undefined && archive.settings !== null) {
    try {
      settings = normalizeRecord('settings', archive.settings);
    } catch {
      settings = {};
    }
  }
  return { version: SCHEMA_VERSION, flights, missions, wishes, audit, drafts, assertions, artifacts, changeSets, memory, entityFacts, settings };
}

const META_FIELDS = new Set(['revision', 'updatedAt', 'mergeLog', 'source']);

function contentOf(flight) {
  const copy = { ...flight };
  for (const key of META_FIELDS) delete copy[key];
  return JSON.stringify(copy);
}

function changedFields(before, after) {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const changed = [];
  for (const key of keys) {
    if (META_FIELDS.has(key) || key === 'id' || key === 'createdAt') continue;
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) changed.push(key);
  }
  return changed;
}

export function mergeFlight(existing, incoming, options = {}) {
  if (contentOf(existing) === contentOf(incoming)) {
    return { flight: existing, changed: false, identical: true };
  }
  const now = options.now || new Date().toISOString();
  const incomingKind = options.kind || incoming.source?.kind || 'import';
  const existingKind = existing.source?.kind || 'user';
  const merged = { ...existing };
  const changed = [];
  for (const [key, value] of Object.entries(incoming)) {
    if (META_FIELDS.has(key) || key === 'id' || key === 'createdAt') continue;
    if (!present(value)) continue;
    if (JSON.stringify(merged[key]) === JSON.stringify(value)) continue;
    // An import that omits status normalises to "unknown": never let that erase
    // a known flown/cancelled/diverted state.
    if (key === 'status' && value === 'unknown' && present(merged.status)) continue;
    // The same rule for the two facts: an unstated occurrence is "unknown" and
    // an unstated experience is "unconfirmed", so a row that says nothing must
    // never undo what evidence recorded.
    if (key === 'occurrence' && value === 'unknown' && present(merged.occurrence) && merged.occurrence !== value) continue;
    if (key === 'experience' && value === 'unconfirmed' && present(merged.experience) && merged.experience !== value) continue;
    if (!present(merged[key]) || incomingKind === 'user' || existingKind !== 'user') {
      merged[key] = value;
      changed.push(key);
    }
  }
  if (incomingKind === 'user') merged.source = incoming.source;
  else merged.source = existing.source || incoming.source;
  if (!changed.length) return { flight: existing, changed: false, identical: true };
  merged.revision = Number(existing.revision || 1) + 1;
  merged.updatedAt = now;
  merged.mergeLog = [...(existing.mergeLog || []), { at: now, kind: incomingKind, changed }].slice(-50);
  return { flight: merged, changed: true, identical: false };
}

export function applyUserEdit(existing, incoming, airports, options = {}) {
  const next = normalizeFlight(incoming, airports, { generateId: false, deriveFacts: false });
  const now = options.now || new Date().toISOString();
  // The facts follow the traveller's own statement. When the status changes and
  // the form did not state them, they are derived again from the new status;
  // when it does not, the recorded facts — which evidence may have set — stay.
  const statusChanged = String(existing.status || '') !== String(next.status || '');
  for (const key of ['occurrence', 'experience']) {
    if (present(incoming?.[key])) continue;
    if (!statusChanged && present(existing[key])) next[key] = existing[key];
    else next[key] = factsFor(next.status)[key];
  }
  const changed = changedFields(existing, next);
  const edited = {
    ...next,
    id: existing.id,
    revision: Number(existing.revision || 1) + 1,
    updatedAt: now,
    source: { kind: 'user' },
    mergeLog: [...(existing.mergeLog || []), { at: now, kind: 'user', changed }].slice(-50),
  };
  if (existing.createdAt) edited.createdAt = existing.createdAt;
  return edited;
}

export function reconcileFlights(existing, rows, airports, options = {}) {
  const now = options.now || new Date().toISOString();
  const flights = existing.map(flight => normalizeFlight(flight, airports, { generateId: false }));
  const index = new Map(flights.map((flight, position) => [flightKey(flight), position]));
  const ids = new Set(flights.map(flight => flight.id));
  const errors = [];
  const results = [];
  const conflicts = [];
  let added = 0, updated = 0, duplicates = 0;

  rows.forEach((row, position) => {
    try {
      const source = options.source ? { source: options.source } : {};
      const incoming = normalizeFlight({ ...source, ...row }, airports, { generateId: true, now });
      const key = flightKey(incoming);
      const at = index.get(key);
      if (at === undefined) {
        const duplicateId = ids.has(incoming.id);
        if (duplicateId) throw new SchemaError('duplicate_flight_id', `Duplicate flight id ${incoming.id}`, { id: incoming.id });
        ids.add(incoming.id);
        index.set(key, flights.length);
        flights.push(incoming);
        added++;
        results.push({ row: position + 1, outcome: 'added', id: incoming.id, key });
        return;
      }
      if (incoming.id !== flights[at].id && ids.has(incoming.id)) {
        throw new SchemaError('duplicate_flight_id', `Duplicate flight id ${incoming.id}`, { id: incoming.id });
      }
      // Same key, but the two rows record different facts about the leg. The
      // existing leg is left untouched and the row is reported: merging would
      // silently replace a fact, and adding it would invent a second leg.
      const field = identityConflict(flights[at], incoming);
      if (field) {
        const existing = flights[at];
        const conflict = {
          row: position + 1,
          outcome: 'conflict',
          id: existing.id,
          key,
          column: field,
          code: 'flight_conflict',
          existingValue: upper(existing[field]),
          incomingValue: upper(incoming[field]),
          error: `Flight ${key} already records ${field} ${upper(existing[field])}; this row records ${upper(incoming[field])}`,
        };
        conflicts.push(conflict);
        results.push(conflict);
        return;
      }
      const result = mergeFlight(flights[at], incoming, { now, kind: options.source?.kind });
      flights[at] = result.flight;
      if (result.changed) updated++;
      else duplicates++;
      results.push({
        row: position + 1,
        outcome: result.changed ? 'updated' : 'duplicate',
        id: flights[at].id,
        key,
      });
    } catch (error) {
      const column = error.details?.path || (error.details?.id ? 'id' : error.details?.key || '');
      errors.push({ row: position + 1, error: error.message, column, code: error.code });
      results.push({ row: position + 1, outcome: 'invalid', column, code: error.code, error: error.message });
    }
  });
  return { flights, added, updated, duplicates, conflicts, errors, results };
}

export function auditEntry(kind, ref, now = new Date().toISOString()) {
  return { at: now, kind, ...(ref ? { ref } : {}) };
}
