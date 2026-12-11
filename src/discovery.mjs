// Deterministic collection insights. Every result names its taxonomy version
// and denominator; nothing here calls a network or an LLM.
import { distance, catalogue, isFlown } from './core.mjs';
import {
  TAXONOMY_VERSION,
  TAXONOMY_SCOPE,
  TAXONOMY_EXCLUSIONS,
  variants,
  airlines,
  variant,
  airline,
  variantState,
  airlineState,
  types,
  carriers,
} from './taxonomy.mjs';

export { types, carriers, TAXONOMY_VERSION, TAXONOMY_SCOPE, TAXONOMY_EXCLUSIONS };

const flownRows = f => f.filter(isFlown);
const flownVariantCodes = rows => new Set(rows.map(row => row.aircraftActual).filter(Boolean));
const flownAirlineCodes = rows => new Set(rows.map(row => row.marketingCarrier).filter(Boolean));
const pct = (count, denominator) => (denominator ? Math.round((count / denominator) * 1000) / 10 : 0);

// Aircraft variants: `excluded` never counts as `missing`; unknown flown codes
// are listed separately so an old ledger is never silently hidden.
export function collection(f) {
  const rows = flownRows(f);
  const flown = flownVariantCodes(rows);
  const known = new Set(variants.map(v => v.code));
  const states = variants.map(v => ({
    code: v.code,
    iata: v.iata || '',
    name: v.name,
    manufacturer: v.manufacturer,
    family: v.manufacturer + ' / ' + v.family,
    included: v.included !== false,
    ...variantState(v.code, flown),
  }));
  const included = states.filter(s => s.included);
  const missing = included.filter(s => s.state === 'missing');
  const unknown = [...flown].filter(code => !known.has(code)).sort();
  const excluded = states.filter(s => s.state === 'excluded').map(({ code, name, reason }) => ({ code, name, reason }));
  const families = new Map();
  for (const state of included) {
    if (!families.has(state.family)) families.set(state.family, { family: state.family, denominator: 0, flown: 0, missing: [] });
    const group = families.get(state.family);
    group.denominator++;
    if (state.state === 'flown') group.flown++;
    else group.missing.push(state.code);
  }
  const denominator = included.length;
  const count = included.filter(s => s.state === 'flown').length;
  return {
    taxonomyVersion: TAXONOMY_VERSION,
    scope: TAXONOMY_SCOPE,
    exclusions: TAXONOMY_EXCLUSIONS,
    denominator,
    flown: count,
    missing,
    unknown,
    excluded,
    states: included,
    families: [...families.values()].sort((a, b) => a.family.localeCompare(b.family)),
    completion: { flown: count, denominator, percent: pct(count, denominator), state: count === denominator ? 'complete' : 'in_progress' },
  };
}

export function variantStatus(code, f) {
  return variantState(code, flownVariantCodes(flownRows(f)));
}

// Airlines use the same four-state model against their own denominator.
export function airlineCollection(f) {
  const rows = flownRows(f);
  const flown = flownAirlineCodes(rows);
  const known = new Set(airlines.map(a => a.iata));
  const included = airlines.filter(a => a.included !== false);
  const states = airlines.map(a => ({
    code: a.iata,
    name: a.name,
    country: a.country,
    included: a.included !== false,
    ...airlineState(a.iata, flown),
  }));
  const unknown = [...flown].filter(code => !known.has(code)).sort();
  const count = included.filter(a => flown.has(a.iata)).length;
  return {
    taxonomyVersion: TAXONOMY_VERSION,
    denominator: included.length,
    flown: count,
    missing: included.filter(a => !flown.has(a.iata)).map(a => a.iata),
    unknown,
    excluded: airlines.filter(a => a.included === false).map(a => ({ code: a.iata, name: a.name, reason: a.excludedReason })),
    states: states.filter(s => s.included),
    completion: { flown: count, denominator: included.length, percent: pct(count, included.length), state: count === included.length ? 'complete' : 'in_progress' },
  };
}

// Unflown entities with an explicit reason. Reachability needs M2 route data,
// so the reason says only what the local ledger can prove.
export function collectionGaps(f) {
  const variantsView = collection(f);
  const airlinesView = airlineCollection(f);
  return {
    taxonomyVersion: TAXONOMY_VERSION,
    variants: variantsView.missing.map(({ code, name, reason }) => ({ code, name, reason })),
    airlines: airlinesView.missing.map(code => ({ code, name: airline(code)?.name || code, reason: '属于当前分母但尚未记录；可达航线数据尚未接入' })),
    variantsUnknown: variantsView.unknown,
    airlinesUnknown: airlinesView.unknown,
  };
}

export function aircraftFamilies(f) {
  const result = new Map();
  for (const [code, n] of catalogue(flownRows(f), 'aircraftActual')) {
    const entity = variant(code);
    const [maker, family, model] = entity ? [entity.manufacturer, entity.family, entity.name] : ['Unknown', '未归类', code];
    const k = maker + ' / ' + family;
    if (!result.has(k)) result.set(k, []);
    result.get(k).push({ code, model, n });
  }
  return [...result];
}

export function gaps(f, airports, anchor, maxKm = 2500, limit = 8) {
  const origin = airports.get(anchor);
  if (!origin) throw Error('请选择有效机场');
  if (!Number.isFinite(maxKm) || maxKm < 100 || maxKm > 20000) throw Error('距离范围无效');
  const visited = new Set(flownRows(f).flatMap(x => [x.from, x.to]));
  return [...airports.values()]
    .filter(a => a[0] !== anchor && !visited.has(a[0]) && (!a[5] || ['large_airport', 'medium_airport'].includes(a[5])))
    .map(a => ({ code: a[0], name: a[1], country: a[4], km: Math.round(distance(origin, a)) }))
    .filter(a => a.km <= maxKm)
    .sort((a, b) => a.km - b.km || a.code.localeCompare(b.code))
    .slice(0, limit);
}

export function firsts(f, airports) {
  const rows = flownRows(f).slice().sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  const seenCountries = new Set();
  const seenManufacturers = new Set();
  const result = { taxonomyVersion: TAXONOMY_VERSION, widebody: null, fourEngine: null, newCountry: null, newManufacturer: null };
  for (const row of rows) {
    const entity = variant(row.aircraftActual);
    if (result.widebody === null && entity?.widebody) result.widebody = { date: row.date, code: row.aircraftActual, flight: row.id };
    if (result.fourEngine === null && entity?.engines === 4) result.fourEngine = { date: row.date, code: row.aircraftActual, flight: row.id };
    const country = airports.get(row.to)?.[4];
    if (country && !seenCountries.has(country)) {
      if (result.newCountry === null) result.newCountry = { date: row.date, country, airport: row.to, flight: row.id };
      seenCountries.add(country);
    }
    const manufacturer = entity?.manufacturer;
    if (manufacturer && !seenManufacturers.has(manufacturer)) {
      if (result.newManufacturer === null) result.newManufacturer = { date: row.date, manufacturer, code: row.aircraftActual, flight: row.id };
      seenManufacturers.add(manufacturer);
    }
  }
  return result;
}

export function passport(f, airports) {
  const rows = flownRows(f).slice().sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  const seenTypes = new Set();
  const years = new Map();
  for (const row of rows) {
    const year = row.date.slice(0, 4);
    if (!years.has(year)) years.set(year, { rows: [], newTypes: new Set() });
    const entry = years.get(year);
    entry.rows.push(row);
    if (row.aircraftActual && !seenTypes.has(row.aircraftActual)) {
      entry.newTypes.add(row.aircraftActual);
      seenTypes.add(row.aircraftActual);
    }
  }
  return [...years].sort((a, b) => b[0].localeCompare(a[0])).map(([year, entry]) => {
    const rows = entry.rows;
    const longest = rows
      .map(row => ({ date: row.date, from: row.from, to: row.to, km: Math.round(distance(airports.get(row.from), airports.get(row.to))) }))
      .sort((a, b) => b.km - a.km || a.date.localeCompare(b.date))[0] || null;
    return {
      year,
      flights: rows.length,
      km: Math.round(rows.reduce((s, row) => s + distance(airports.get(row.from), airports.get(row.to)), 0)),
      countries: new Set(rows.flatMap(row => [airports.get(row.from)[4], airports.get(row.to)[4]])).size,
      aircraft: catalogue(rows, 'aircraftActual')[0]?.[0] || '—',
      newTypes: entry.newTypes.size,
      newTypesCodes: [...entry.newTypes],
      longest,
      taxonomyVersion: TAXONOMY_VERSION,
    };
  });
}

// Rarity is only reported against an explicit denominator and minimum sample.
export function rarity(f, { minSample = 20 } = {}) {
  const rows = flownRows(f);
  const denominator = rows.length;
  if (denominator < minSample) {
    return { taxonomyVersion: TAXONOMY_VERSION, state: 'insufficient_sample', denominator, minSample, items: [], reason: `样本 ${denominator} 段少于阈值 ${minSample} 段，暂不给出稀有度` };
  }
  const counts = new Map();
  for (const row of rows) if (row.aircraftActual) counts.set(row.aircraftActual, (counts.get(row.aircraftActual) || 0) + 1);
  const items = [...counts]
    .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
    .map(([code, count]) => ({ code, count, share: pct(count, denominator) }));
  return { taxonomyVersion: TAXONOMY_VERSION, state: 'ok', denominator, minSample, items };
}
