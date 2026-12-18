// Compatibility surface over the domain layer. Every function here delegates
// to `src/domain/*` against the active registry — the curated core until the
// evidence-bounded packs are loaded. The shapes are kept so the existing
// views keep rendering while they are ported; new code imports the domain
// directly.
import {
  aircraftFamilies as familiesOf,
  collection as collect,
  firsts as firstsOf,
  gaps as gapsOf,
  passport as passportOf,
  rarity as rarityOf,
} from './domain/collection.mjs';
import {
  CORE_EXCLUSIONS,
  CORE_SCOPE,
  CORE_VERSION,
  activeAircraftRegistry,
  activeAirlineRegistry,
  carriers,
  types,
} from './domain/registry.mjs';

export { types, carriers };
export const TAXONOMY_VERSION = CORE_VERSION;
export const TAXONOMY_SCOPE = CORE_SCOPE;
export const TAXONOMY_EXCLUSIONS = CORE_EXCLUSIONS;

export function collection(flights) {
  const registry = activeAircraftRegistry();
  const view = collect(flights, registry);
  const byCode = new Map(view.states.map(state => [state.code, state]));
  return {
    ...view,
    taxonomyVersion: view.version,
    families: registry.families(view.states).map(group => ({
      family: group.key,
      denominator: group.denominator,
      flown: group.flown,
      pending: group.pending,
      missing: group.codes.filter(code => byCode.get(code)?.state === 'missing'),
    })),
  };
}

export function airlineCollection(flights) {
  const view = collect(flights, activeAirlineRegistry());
  return { ...view, taxonomyVersion: view.version };
}

export function variantStatus(code, flights) {
  return collect(flights, activeAircraftRegistry()).states.find(state => state.code === code) || null;
}

// Unflown entities with an explicit reason. Reachability needs route data, so
// the reason says only what the local ledger can prove.
export function collectionGaps(flights) {
  const variants = collection(flights);
  const airlines = airlineCollection(flights);
  const fallback = '属于当前机库范围但尚未记录；可达航线数据尚未接入';
  return {
    taxonomyVersion: TAXONOMY_VERSION,
    variants: [...variants.missing, ...variants.pending].map(({ code, name, reason }) => ({ code, name, reason: reason || fallback })),
    airlines: [...airlines.missing, ...airlines.pending].map(({ code, name, reason }) => ({ code, name, reason: reason || fallback })),
    variantsUnknown: variants.unknown.map(item => item.code),
    airlinesUnknown: airlines.unknown.map(item => item.code),
  };
}

export const aircraftFamilies = flights => familiesOf(flights, activeAircraftRegistry());
export const gaps = (flights, airports, anchor, maxKm, limit) => gapsOf(flights, airports, anchor, { maxKm, limit });
export const rarity = (flights, options) => rarityOf(flights, options);
export async function dimensions(flights, options) {
  const { dimensionIndex } = await import('./domain/dimensions.mjs');
  return dimensionIndex(flights, options);
}

export function firsts(flights, airports) {
  return { ...firstsOf(flights, airports, activeAircraftRegistry()), taxonomyVersion: activeAircraftRegistry().version };
}

export function passport(flights, airports) {
  const registry = activeAircraftRegistry();
  return passportOf(flights, airports, registry).map(year => ({ ...year, taxonomyVersion: year.version }));
}
