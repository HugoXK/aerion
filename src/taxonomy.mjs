import data from './taxonomy-data.mjs';

export const TAXONOMY_VERSION = data.version;
export const TAXONOMY_SCOPE = data.scope;
export const TAXONOMY_EXCLUSIONS = data.exclusions || [];
export const variants = data.variants;
export const airlines = data.airlines;

export const variantByCode = new Map(variants.map(variant => [variant.code, variant]));
export const airlineByCode = new Map(airlines.map(airline => [airline.iata, airline]));

// Legacy shapes kept for the catalogue UI; both are derived from the dataset.
export const types = Object.fromEntries(variants.map(variant => [variant.code, [variant.manufacturer, variant.family, variant.name]]));
export const carriers = Object.fromEntries(airlines.filter(airline => airline.included !== false).map(airline => [airline.iata, airline.name]));

export function variant(code) {
  return variantByCode.get(code) || null;
}

export function airline(code) {
  return airlineByCode.get(code) || null;
}

export function variantState(code, flownCodes) {
  const entity = variant(code);
  if (!entity) return { code, state: 'unknown', reason: '不在当前分类版本中' };
  if (entity.included === false) return { code, state: 'excluded', reason: entity.excludedReason };
  return {
    code,
    state: flownCodes.has(code) ? 'flown' : 'missing',
    reason: flownCodes.has(code) ? null : '属于当前分母但尚未记录',
  };
}

export function airlineState(code, flownCodes) {
  const entity = airline(code);
  if (!entity) return { code, state: 'unknown', reason: '不在当前分类版本中' };
  if (entity.included === false) return { code, state: 'excluded', reason: entity.excludedReason };
  return {
    code,
    state: flownCodes.has(code) ? 'flown' : 'missing',
    reason: flownCodes.has(code) ? null : '属于当前分母但尚未记录',
  };
}
