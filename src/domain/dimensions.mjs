// Collection dimensions over confirmed legs only. A dimension states the
// sample it was counted from and the source of that sample. When the sample is
// below minSample (or no dated fact resolves on the leg's date) the rarity is
// `not_assessed`: no score, no share and no "rare" label is invented. Nothing
// here changes an existing collection denominator or the confirmed-experience
// rule.
import { isConfirmed } from './semantics.mjs';
import { activeAircraftRegistry, activeAirlineRegistry } from './registry.mjs';
import { TEMPORAL_FACTS, TEMPORAL_VERSION, factsAt } from './temporal.mjs';

export const DIMENSION_FORMAT = 'aerion-dimensions-v1';

export const DIMENSIONS = Object.freeze([
  { id: 'maker', label: '制造商' },
  { id: 'family', label: '家族' },
  { id: 'sub_type', label: '子型号' },
  { id: 'individual_aircraft', label: '具体飞机' },
  { id: 'livery', label: '涂装' },
  { id: 'alliance', label: '联盟' },
  { id: 'cabin_product', label: '客舱产品' },
  { id: 'airport_experience', label: '机场体验' },
  { id: 'special_route', label: '特别航线' },
  { id: 'milestone', label: '里程碑' },
]);

const pct = (count, denominator) => Math.round((count / denominator) * 1000) / 10;
const clean = value => typeof value === 'string' ? value.trim() : '';
const factSource = facts => [...new Set((facts || []).map(fact => fact.source?.ref).filter(Boolean))];

function factSample(field, facts) {
  return {
    source: `confirmed legs + time-versioned entity facts (${TEMPORAL_VERSION}) · field ${field}`,
    factsVersion: TEMPORAL_VERSION,
    evidence: factSource(facts),
  };
}

function valueOf(dimension, leg, { aircraft, airlines, facts }) {
  const carrier = leg.operatingCarrier || leg.marketingCarrier || '';
  const aircraftEntity = leg.aircraftActual ? aircraft.type(leg.aircraftActual) : null;
  const registration = clean(leg.registration);
  const fact = (kind, entity, field) => entity ? factsAt(facts, { kind, entity, field, date: leg.date }) : null;
  switch (dimension) {
    case 'maker': {
      const maker = clean(aircraftEntity?.manufacturer);
      return maker ? { value: maker, source: `confirmed legs · aircraftActual · registry ${aircraft.version}` } : null;
    }
    case 'family': {
      const family = clean(aircraftEntity?.family);
      return family ? { value: family, source: `confirmed legs · aircraftActual · registry ${aircraft.version}` } : null;
    }
    case 'sub_type': {
      if (!leg.aircraftActual) return null;
      const code = aircraftEntity?.code || aircraft.resolve?.(leg.aircraftActual) || leg.aircraftActual;
      return { value: code, label: aircraftEntity?.name || code, source: `confirmed legs · aircraftActual · registry ${aircraft.version}` };
    }
    case 'individual_aircraft':
      return registration ? { value: registration, source: 'confirmed legs · registration field' } : null;
    case 'livery': {
      const hit = fact('aircraft', registration || leg.aircraftActual, 'livery');
      return hit ? { value: hit.value, fact: hit, source: factSample('livery', facts).source } : null;
    }
    case 'alliance': {
      const hit = fact('airline', carrier, 'alliance');
      return hit ? { value: hit.value, fact: hit, source: factSample('alliance', facts).source } : null;
    }
    case 'cabin_product': {
      // Prefer the dated product fact; never borrow today's product for an old leg.
      const hit = fact('airline', carrier, 'cabinProduct') || fact('aircraft', registration || leg.aircraftActual, 'cabinProduct');
      return hit ? { value: hit.value, fact: hit, source: factSample('cabinProduct', facts).source } : null;
    }
    case 'special_route': {
      if (!leg.from || !leg.to) return null;
      const hit = fact('route', `${leg.from}-${leg.to}`, 'specialRoute');
      return hit ? { value: hit.value, fact: hit, source: factSample('specialRoute', facts).source } : null;
    }
    default:
      return null;
  }
}

function buildDimension(flights, definition, options) {
  const { minSample, facts, aircraft, airlines } = options;
  const rows = flights.filter(isConfirmed);
  const values = [];
  let sampleSource = '';
  const evidence = new Set();
  if (definition.id === 'airport_experience' || definition.id === 'milestone') {
    for (const leg of rows) {
      if (definition.id === 'airport_experience') {
        for (const code of [leg.from, leg.to]) {
          if (!code) continue;
          const hit = factsAt(facts, { kind: 'airport', entity: code, field: 'experience', date: leg.date });
          if (!hit) continue;
          values.push({ value: hit.value, leg });
          sampleSource = factSample('experience', facts).source;
          if (hit.source?.ref) evidence.add(hit.source.ref);
        }
      } else {
        for (const code of [leg.aircraftActual, leg.operatingCarrier || leg.marketingCarrier]) {
          if (!code) continue;
          const hit = factsAt(facts, { kind: 'milestone', entity: code, field: 'milestone', date: leg.date });
          if (!hit) continue;
          values.push({ value: hit.value, leg });
          sampleSource = factSample('milestone', facts).source;
          if (hit.source?.ref) evidence.add(hit.source.ref);
        }
      }
    }
  } else {
    for (const leg of rows) {
      const found = valueOf(definition.id, leg, { aircraft, airlines, facts });
      if (!found) continue;
      values.push({ value: found.value, label: found.label, leg });
      sampleSource = found.source || sampleSource;
      if (found.fact?.source?.ref) evidence.add(found.fact.source.ref);
    }
  }
  const denominator = values.length;
  const sample = {
    source: sampleSource || `confirmed legs · ${definition.id}`,
    denominator,
    minSample,
    confirmedLegs: rows.length,
  };
  if (sampleSource && definition.id !== 'maker' && definition.id !== 'family' && definition.id !== 'sub_type' && definition.id !== 'individual_aircraft') {
    sample.factsVersion = TEMPORAL_VERSION;
    sample.evidence = [...evidence].sort();
  }
  if (denominator < minSample) {
    return {
      id: definition.id,
      label: definition.label,
      sample,
      rarity: {
        state: 'not_assessed',
        denominator,
        minSample,
        items: [],
        reason: `样本 ${denominator} 段，少于阈值 ${minSample} 段，暂不评估稀有度`,
      },
    };
  }
  const counts = new Map();
  for (const row of values) {
    const key = row.value;
    const entry = counts.get(key) || { key, label: row.label || key, count: 0 };
    entry.count++;
    counts.set(key, entry);
  }
  const items = [...counts.values()]
    .sort((a, b) => a.count - b.count || a.key.localeCompare(b.key))
    .map(item => ({ ...item, share: pct(item.count, denominator) }));
  return { id: definition.id, label: definition.label, sample, rarity: { state: 'assessed', denominator, minSample, items } };
}

/**
 * Every new collection dimension over confirmed legs. Dimensions that need
 * dated facts are not assessed when no fact is in force on the leg's date.
 */
export function dimensionIndex(flights, options = {}) {
  const aircraft = options.aircraft || activeAircraftRegistry();
  const airlines = options.airlines || activeAirlineRegistry();
  const facts = options.facts || TEMPORAL_FACTS;
  const minSample = Number.isInteger(options.minSample) && options.minSample > 0 ? options.minSample : 20;
  const settings = { aircraft, airlines, facts, minSample };
  return {
    format: DIMENSION_FORMAT,
    minSample,
    confirmedLegs: (flights || []).filter(isConfirmed).length,
    dimensions: DIMENSIONS.map(definition => buildDimension(flights || [], definition, settings)),
  };
}

/** One dimension by id; `null` when the id is unknown. */
export function dimension(flights, id, options = {}) {
  if (!DIMENSIONS.some(definition => definition.id === id)) return null;
  return dimensionIndex(flights, options).dimensions.find(entry => entry.id === id) || null;
}
