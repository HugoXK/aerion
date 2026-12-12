// Mission DSL v1: the contract between the research form, the durable worker
// and the future agent planner. server/mission.py mirrors this validator; the
// fixtures under test/fixtures/mission are the shared corpus. Keep both sides
// in sync: a shape accepted by one and rejected by the other is a bug.

export const MISSION_SCHEMA_VERSION = 1;
export const MISSION_KINDS = Object.freeze([
  'missing_aircraft_variant',
  'airline_discovery',
  'route_research',
  'fleet_watch',
  'custom_research',
]);
export const CONSTRAINT_KINDS = Object.freeze([
  'origin',
  'destination',
  'distance',
  'date',
  'duration',
  'transit',
  'cabin',
  'aircraft',
  'airline',
  'budget',
]);
export const CONSTRAINT_OPS = Object.freeze(['eq', 'in', 'lte', 'gte', 'between']);
export const PROVENANCE = Object.freeze(['explicit', 'default', 'inferred']);
export const CABINS = Object.freeze(['F', 'J', 'W', 'Y']);
export const COMPLETION_CATEGORIES = Object.freeze(['airport', 'airline', 'aircraft', 'flight', 'custom']);

const POLICY_DEFAULTS = Object.freeze({
  sourceIds: ['bts-t100-intl'],
  maxToolCalls: 24,
  maxWallSeconds: 30,
  maxModelTokens: 0,
  maxFetchBytes: 2_000_000,
});
const POLICY_BOUNDS = Object.freeze({
  maxToolCalls: [1, 100],
  maxWallSeconds: [1, 300],
  maxModelTokens: [0, 100_000],
  maxFetchBytes: [0, 10_000_000],
});

export class MissionError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'MissionError';
    this.code = code;
    this.details = details;
  }
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value, max = 2000) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const upper = (value, max = 16) => text(value, 2000).toUpperCase();
const integer = (value, min, max, label) => {
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new MissionError('invalid_value', `${label} must be an integer between ${min} and ${max}`);
  }
  return number;
};

function hasEntity(collection, code) {
  if (!collection) return true;
  if (collection instanceof Map) return collection.has(code);
  if (collection instanceof Set) return collection.has(code);
  if (Array.isArray(collection)) return collection.includes(code);
  return Object.prototype.hasOwnProperty.call(collection, code);
}

function fail(code, message, details) {
  throw new MissionError(code, message, details);
}

function expectKeys(value, allowed, label) {
  if (!isObject(value)) fail('invalid_shape', `${label} must be an object`);
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail('unknown_field', `${label}.${key} is not part of the mission schema`);
  }
}

function expectString(value, label, { min = 1, max = 2000, pattern } = {}) {
  const result = text(value, max);
  if (result.length < min) fail('invalid_value', `${label} is required`);
  if (pattern && !pattern.test(result)) fail('invalid_value', `${label} has an invalid format`);
  return result;
}

function parseCodes(value, maxLength, limit, label) {
  const raw = Array.isArray(value) ? value : String(value ?? '').split(/[,，\s]+/);
  const codes = [];
  for (const item of raw) {
    const code = upper(item, maxLength);
    if (!code) continue;
    if (!new RegExp(`^[A-Z0-9]{2,${maxLength}}$`).test(code)) {
      fail('invalid_entity', `${label} “${item}” must be a ${maxLength}-character code`);
    }
    if (!codes.includes(code)) codes.push(code);
  }
  if (codes.length > limit) fail('too_many_entities', `${label} accepts at most ${limit} codes`);
  return codes;
}

function kindFor(input, targetVariant, targetAirline) {
  const category = text(input.category, 20).toLowerCase();
  if (category === 'aircraft') return 'missing_aircraft_variant';
  if (category === 'airline') return 'airline_discovery';
  if (category === 'airport' || category === 'route') return 'route_research';
  if (category === 'fleet') return 'fleet_watch';
  if (targetVariant) return 'missing_aircraft_variant';
  if (targetAirline) return 'airline_discovery';
  return 'custom_research';
}

function completionCategory(input, targetVariant, targetAirline) {
  const category = text(input.category, 20).toLowerCase();
  if (COMPLETION_CATEGORIES.includes(category)) return category;
  if (targetVariant) return 'aircraft';
  if (targetAirline) return 'airline';
  return 'custom';
}

function constraint(id, kind, op, value, hard = true, provenance = 'explicit') {
  return { id, kind, op, value, hard, provenance };
}

function unresolvedFor(code, kind, collection) {
  return collection && code && !hasEntity(collection, code) ? [{ kind, code }] : [];
}

/**
 * Compile a form or text request into MissionSpec v1. The result is validated
 * before it leaves this function, so callers can persist it as-is.
 */
export function compileMission(input = {}, options = {}) {
  const title = expectString(input.title, 'Mission title', { max: 160 });
  const origins = parseCodes(input.origins ?? input.origin, 3, 5, 'Departure airport');
  if (!origins.length) fail('missing_origin', 'At least one departure airport is required');

  const targetVariant = input.targetVariant ? upper(input.targetVariant, 4) : '';
  if (targetVariant && !/^[A-Z0-9]{3,4}$/.test(targetVariant)) {
    fail('invalid_aircraft', 'Target aircraft must be an ICAO designator');
  }
  const targetAirline = input.targetAirline ? upper(input.targetAirline, 3) : '';
  if (targetAirline && !/^[A-Z0-9]{2,3}$/.test(targetAirline)) {
    fail('invalid_airline', 'Target airline must be a 2–3 character code');
  }
  const cabin = input.cabin ? upper(input.cabin, 1) : '';
  if (cabin && !CABINS.includes(cabin)) fail('invalid_cabin', 'Cabin must be F, J, W or Y');

  const maximum = integer(input.maxKm ?? 5000, 100, 20000, 'Maximum distance');
  const destination = parseCodes(input.destination ?? input.destinations, 3, 5, 'Destination airport');
  const budget = input.budget === undefined || input.budget === null || input.budget === ''
    ? null
    : Number(input.budget);
  if (budget !== null && (!Number.isFinite(budget) || budget < 0)) {
    fail('invalid_budget', 'Budget must be a non-negative number');
  }

  const constraints = [constraint('origin', 'origin', 'in', origins, true, 'explicit')];
  constraints.push(constraint('distance', 'distance', 'lte', maximum, true, 'explicit'));
  if (destination.length) constraints.push(constraint('destination', 'destination', 'in', destination, true, 'explicit'));
  if (targetVariant) constraints.push(constraint('aircraft', 'aircraft', 'eq', targetVariant, true, 'explicit'));
  if (targetAirline) constraints.push(constraint('airline', 'airline', 'eq', targetAirline, true, 'explicit'));
  if (cabin) constraints.push(constraint('cabin', 'cabin', 'eq', cabin, true, 'explicit'));
  if (budget !== null) constraints.push(constraint('budget', 'budget', 'lte', budget, true, 'explicit'));

  const unresolvedEntities = [];
  for (const code of origins) unresolvedEntities.push(...unresolvedFor(code, 'airport', options.airports));
  for (const code of destination) unresolvedEntities.push(...unresolvedFor(code, 'airport', options.airports));
  unresolvedEntities.push(...unresolvedFor(targetVariant, 'aircraft', options.variants));
  unresolvedEntities.push(...unresolvedFor(targetAirline, 'airline', options.airlines));

  const entityIds = [
    ...origins.map(code => `airport:${code}`),
    ...destination.map(code => `airport:${code}`),
    ...(targetVariant ? [`aircraft:${targetVariant}`] : []),
    ...(targetAirline ? [`airline:${targetAirline}`] : []),
  ];
  const kind = kindFor(input, targetVariant, targetAirline);
  const category = completionCategory(input, targetVariant, targetAirline);
  const mission = {
    schemaVersion: MISSION_SCHEMA_VERSION,
    missionId: input.missionId ? expectString(input.missionId, 'Mission id', { max: 120 }) : newId(),
    revision: input.revision === undefined ? 1 : integer(input.revision, 1, 1_000_000, 'Revision'),
    goal: {
      kind,
      entityIds,
      text: text(input.text ?? input.notes, 2000),
      completion: {
        category,
        target: integer(input.target ?? 1, 1, 1000, 'Completion target'),
      },
    },
    constraints,
    preferencesRevision: integer(input.preferencesRevision ?? 1, 0, 1_000_000, 'Preferences revision'),
    profileRevision: integer(input.profileRevision ?? 0, 0, 1_000_000, 'Profile revision'),
    researchPolicy: policy(input.researchPolicy),
    unresolvedEntities,
  };
  if (input.schedule) mission.schedule = schedule(input.schedule);
  return validateMission(mission);
}

function policy(raw) {
  const merged = { ...POLICY_DEFAULTS, ...(isObject(raw) ? raw : {}) };
  const result = {
    sourceIds: Array.isArray(merged.sourceIds)
      ? merged.sourceIds.map(item => expectString(item, 'Source id', { max: 80 })).slice(0, 50)
      : fail('invalid_policy', 'researchPolicy.sourceIds must be an array'),
    maxToolCalls: integer(merged.maxToolCalls, ...POLICY_BOUNDS.maxToolCalls, 'maxToolCalls'),
    maxWallSeconds: integer(merged.maxWallSeconds, ...POLICY_BOUNDS.maxWallSeconds, 'maxWallSeconds'),
    maxModelTokens: integer(merged.maxModelTokens, ...POLICY_BOUNDS.maxModelTokens, 'maxModelTokens'),
    maxFetchBytes: integer(merged.maxFetchBytes, ...POLICY_BOUNDS.maxFetchBytes, 'maxFetchBytes'),
  };
  return result;
}

function schedule(raw) {
  expectKeys(raw, ['intervalSeconds', 'timezone', 'enabled'], 'schedule');
  return {
    intervalSeconds: integer(raw.intervalSeconds ?? 3600, 60, 86400, 'intervalSeconds'),
    timezone: expectString(raw.timezone ?? 'UTC', 'timezone', { max: 80 }),
    enabled: raw.enabled !== false,
  };
}

function validateConstraint(item, index) {
  const label = `constraints[${index}]`;
  expectKeys(item, ['id', 'kind', 'op', 'value', 'hard', 'provenance'], label);
  const id = expectString(item.id, `${label}.id`, { max: 60 });
  if (!CONSTRAINT_KINDS.includes(item.kind)) fail('invalid_constraint', `${label}.kind is not supported`);
  if (!CONSTRAINT_OPS.includes(item.op)) fail('invalid_constraint', `${label}.op is not supported`);
  if (typeof item.hard !== 'boolean') fail('invalid_constraint', `${label}.hard must be boolean`);
  if (!PROVENANCE.includes(item.provenance)) fail('invalid_constraint', `${label}.provenance is not supported`);
  const value = item.value;
  if (item.kind === 'origin' || item.kind === 'destination') {
    if (!Array.isArray(value) || value.length < 1 || value.length > 5) {
      fail('invalid_constraint', `${label}.value must contain 1–5 airport codes`);
    }
    for (const code of value) {
      if (typeof code !== 'string' || !/^[A-Z0-9]{3}$/.test(code)) {
        fail('invalid_constraint', `${label}.value has an invalid airport code`);
      }
    }
  } else if (item.kind === 'aircraft') {
    if (typeof value !== 'string' || !/^[A-Z0-9]{3,4}$/.test(value)) {
      fail('invalid_constraint', `${label}.value must be an ICAO designator`);
    }
  } else if (item.kind === 'airline') {
    if (typeof value !== 'string' || !/^[A-Z0-9]{2,3}$/.test(value)) {
      fail('invalid_constraint', `${label}.value must be an airline code`);
    }
  } else if (item.kind === 'cabin') {
    if (!CABINS.includes(value)) fail('invalid_constraint', `${label}.value must be F, J, W or Y`);
  } else if (item.kind === 'date') {
    const validDate = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
    const validRange = isObject(value)
      && /^\d{4}-\d{2}-\d{2}$/.test(value.from ?? '')
      && /^\d{4}-\d{2}-\d{2}$/.test(value.to ?? '');
    if (!validDate && !validRange) fail('invalid_constraint', `${label}.value must be a date or range`);
  } else {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      fail('invalid_constraint', `${label}.value must be a non-negative number`);
    }
  }
  return { id, kind: item.kind, op: item.op, value, hard: item.hard, provenance: item.provenance };
}

/** Validate and return MissionSpec v1. Never mutate the input. */
export function validateMission(spec) {
  expectKeys(spec, [
    'schemaVersion',
    'missionId',
    'revision',
    'goal',
    'constraints',
    'preferencesRevision',
    'profileRevision',
    'researchPolicy',
    'schedule',
    'unresolvedEntities',
  ], 'mission');
  if (spec.schemaVersion !== MISSION_SCHEMA_VERSION) {
    fail('unsupported_version', `Mission schema v${spec.schemaVersion} is not supported`);
  }
  const missionId = expectString(spec.missionId, 'Mission id', { max: 120 });
  const revision = integer(spec.revision, 1, 1_000_000, 'Revision');
  expectKeys(spec.goal, ['kind', 'entityIds', 'text', 'completion'], 'goal');
  if (!MISSION_KINDS.includes(spec.goal.kind)) fail('invalid_goal', 'goal.kind is not supported');
  if (!Array.isArray(spec.goal.entityIds) || spec.goal.entityIds.length > 20) {
    fail('invalid_goal', 'goal.entityIds must be an array of at most 20 items');
  }
  for (const id of spec.goal.entityIds) {
    if (typeof id !== 'string' || !/^(airport|airline|aircraft):[A-Z0-9-]{2,40}$/.test(id)) {
      fail('invalid_goal', 'goal.entityIds contains an invalid entity reference');
    }
  }
  const goalText = text(spec.goal.text, 2000);
  expectKeys(spec.goal.completion, ['category', 'target'], 'goal.completion');
  if (!COMPLETION_CATEGORIES.includes(spec.goal.completion.category)) {
    fail('invalid_goal', 'goal.completion.category is not supported');
  }
  const target = integer(spec.goal.completion.target, 1, 1000, 'Completion target');

  if (!Array.isArray(spec.constraints) || spec.constraints.length > 32) {
    fail('invalid_constraint', 'constraints must be an array of at most 32 items');
  }
  const constraints = spec.constraints.map(validateConstraint);
  const ids = new Set();
  for (const item of constraints) {
    if (ids.has(item.id)) fail('invalid_constraint', `Duplicate constraint id ${item.id}`);
    ids.add(item.id);
  }

  const unresolved = spec.unresolvedEntities ?? [];
  if (!Array.isArray(unresolved) || unresolved.length > 32) {
    fail('invalid_entities', 'unresolvedEntities must be an array of at most 32 items');
  }
  const unresolvedEntities = unresolved.map(item => {
    expectKeys(item, ['kind', 'code'], 'unresolvedEntities item');
    if (!['airport', 'airline', 'aircraft'].includes(item.kind)) {
      fail('invalid_entities', 'unresolvedEntities has an invalid kind');
    }
    return { kind: item.kind, code: expectString(item.code, 'Unresolved code', { max: 40 }) };
  });

  const result = {
    schemaVersion: MISSION_SCHEMA_VERSION,
    missionId,
    revision,
    goal: {
      kind: spec.goal.kind,
      entityIds: [...spec.goal.entityIds],
      text: goalText,
      completion: { category: spec.goal.completion.category, target },
    },
    constraints,
    preferencesRevision: integer(spec.preferencesRevision, 0, 1_000_000, 'Preferences revision'),
    profileRevision: integer(spec.profileRevision, 0, 1_000_000, 'Profile revision'),
    researchPolicy: policy(spec.researchPolicy),
    unresolvedEntities,
  };
  if (spec.schedule !== undefined) result.schedule = schedule(spec.schedule);
  return result;
}

/** Edit a mission and bump its revision so cached candidates become stale. */
export function bumpRevision(spec, patch = {}) {
  const next = { ...spec, ...patch, revision: (spec.revision || 1) + 1 };
  return validateMission(next);
}

/** Constraints of a kind, in declaration order. */
export function constraintsOf(spec, kind) {
  return (spec.constraints || []).filter(item => item.kind === kind);
}

/** The single value of a kind, or undefined. */
export function constraintValue(spec, kind) {
  return constraintsOf(spec, kind)[0]?.value;
}

function newId() {
  return globalThis.crypto?.randomUUID?.()
    || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}
