// Time-versioned entity facts. A fact states a field for an entity over a
// closed or open date window, with its own source. Resolution asks for the
// date of the leg, never for "today": a fact whose window does not contain
// that date resolves to unknown instead of explaining an old flight with
// current data. Nothing here calls storage, a network or a model.
import { TEMPORAL_FACTS, TEMPORAL_VERSION } from '../temporal-data.mjs';

export const TEMPORAL_FORMAT = 'aerion-temporal-facts-v1';
export { TEMPORAL_FACTS, TEMPORAL_VERSION };

export const ENTITY_FIELDS = Object.freeze({
  airline: ['alliance', 'fleet', 'cabinProduct', 'operating'],
  aircraft: ['registration', 'reRegistration', 'reconfiguration', 'cabinProduct', 'livery'],
  airport: ['experience'],
  route: ['operator', 'equipment', 'specialRoute'],
  milestone: ['milestone'],
});

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const isDay = value => {
  if (typeof value !== 'string' || !DATE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
};
const sourceOk = source => {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return false;
  if (!['user', 'import', 'evidence', 'agent'].includes(source.kind)) return false;
  return source.ref === undefined || (typeof source.ref === 'string' && source.ref.length <= 200);
};

/** Structural errors for one fact; an empty list means the fact is usable. */
export function temporalFactErrors(fact) {
  const errors = [];
  if (!fact || typeof fact !== 'object' || Array.isArray(fact)) return ['fact must be an object'];
  if (typeof fact.id !== 'string' || !fact.id.trim()) errors.push('id is required');
  if (!['airline', 'aircraft', 'airport', 'route', 'milestone'].includes(fact.kind)) errors.push('kind is unsupported');
  for (const key of ['entity', 'field', 'value']) {
    if (typeof fact[key] !== 'string' || !fact[key].trim()) errors.push(key + ' is required');
  }
  if (!isDay(fact.validFrom)) errors.push('validFrom must be a YYYY-MM-DD date');
  if (fact.validTo !== undefined && fact.validTo !== null && !isDay(fact.validTo)) errors.push('validTo must be a YYYY-MM-DD date');
  if (isDay(fact.validFrom) && isDay(fact.validTo) && fact.validTo < fact.validFrom) errors.push('validTo must not be before validFrom');
  if (!sourceOk(fact.source)) errors.push('source must name kind user, import, evidence or agent');
  if (fact.basis !== undefined && (typeof fact.basis !== 'string' || fact.basis.length > 500)) errors.push('basis must be at most 500 characters');
  if (fact.recordedAt !== undefined && Number.isNaN(Date.parse(fact.recordedAt))) errors.push('recordedAt must be an ISO timestamp');
  return errors;
}

/** Validate a whole curated pack and return its usable facts. */
export function validateTemporalPack(pack = { format: TEMPORAL_FORMAT, version: TEMPORAL_VERSION, facts: TEMPORAL_FACTS }) {
  const errors = [];
  if (!pack || pack.format !== TEMPORAL_FORMAT) errors.push('format must be ' + TEMPORAL_FORMAT);
  if (typeof pack?.version !== 'string' || !pack.version) errors.push('version is required');
  if (!Array.isArray(pack?.facts) || !pack.facts.length) errors.push('facts must be a non-empty array');
  const ids = new Set();
  for (const fact of pack?.facts || []) {
    for (const error of temporalFactErrors(fact)) errors.push((fact?.id || '(no id)') + ': ' + error);
    if (fact?.id) {
      if (ids.has(fact.id)) errors.push(fact.id + ': duplicate fact id');
      ids.add(fact.id);
    }
  }
  return { ok: errors.length === 0, errors, facts: errors.length === 0 ? pack.facts : [] };
}

/** The single fact in force for a field on a date, or null. Never falls forward or backward. */
export function factsAt(facts = TEMPORAL_FACTS, { kind, entity, field, date } = {}) {
  if (!isDay(date)) return null;
  const matches = (facts || []).filter(fact =>
    fact.kind === kind && fact.entity === entity && fact.field === field &&
    fact.validFrom <= date && (!fact.validTo || date <= fact.validTo));
  if (!matches.length) return null;
  // An archive fact added on top of the curated pack wins when both start on
  // the same day; otherwise the latest validFrom states the current version.
  return matches
    .map((fact, index) => ({ fact, index }))
    .sort((a, b) => b.fact.validFrom.localeCompare(a.fact.validFrom) || b.index - a.index)[0].fact;
}

/** One field view: known with its source and window, or explicitly unknown. */
export function fieldAt(facts, { kind, entity, field, date }) {
  const fact = factsAt(facts, { kind, entity, field, date });
  if (!fact) return { state: 'unknown', value: null, field, date };
  return {
    state: 'known',
    value: fact.value,
    factId: fact.id,
    field,
    date,
    validFrom: fact.validFrom,
    validTo: fact.validTo || null,
    source: fact.source,
    basis: fact.basis || '',
  };
}

/**
 * The view of an entity on a date. Known fields resolve; every declared field
 * with no fact in force on that date is explicitly unknown, never inherited
 * from another date.
 */
export function entityAt(kind, entity, date, { facts = TEMPORAL_FACTS, fields } = {}) {
  const declared = fields || ENTITY_FIELDS[kind] || [];
  const fieldNames = [...new Set([
    ...declared,
    ...(facts || []).filter(fact => fact.kind === kind && fact.entity === entity && fact.validFrom <= date && (!fact.validTo || date <= fact.validTo)).map(fact => fact.field),
  ])];
  const resolved = {};
  for (const field of fieldNames) resolved[field] = fieldAt(facts, { kind, entity, field, date });
  return {
    kind,
    entity,
    date,
    fields: resolved,
    known: Object.values(resolved).filter(view => view.state === 'known').map(view => view.field),
  };
}

/** Resolve the views a leg needs on its own date: carrier, aircraft type, registration and route. */
export function legAt(flight, { facts = TEMPORAL_FACTS } = {}) {
  const date = flight?.date || '';
  const carrier = flight?.operatingCarrier || flight?.marketingCarrier || '';
  const type = flight?.aircraftActual || '';
  const registration = flight?.registration || '';
  const route = flight?.from && flight?.to ? `${flight.from}-${flight.to}` : '';
  return {
    date,
    airline: carrier ? entityAt('airline', carrier, date, { facts }) : null,
    aircraft: type ? entityAt('aircraft', type, date, { facts, fields: ['reconfiguration', 'cabinProduct', 'livery'] }) : null,
    registration: registration ? entityAt('aircraft', registration, date, { facts, fields: ['registration', 'reRegistration', 'reconfiguration', 'livery'] }) : null,
    route: route ? entityAt('route', route, date, { facts, fields: ['operator', 'equipment', 'specialRoute'] }) : null,
    factsVersion: TEMPORAL_VERSION,
  };
}

/** Curated facts plus any facts the archive itself carries; archive facts are additive. */
export function activeTemporalFacts(state) {
  return [...TEMPORAL_FACTS, ...(state?.entityFacts || [])];
}
