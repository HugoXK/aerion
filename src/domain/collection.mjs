// Collection model. Every number here is derived from confirmed legs only and
// is reported with the denominator that produced it. Nothing calls a network,
// a model or storage: a collection is a pure function of the ledger and the
// versioned registry it is measured against.
import { datasetCopy } from './copy.mjs';
import { isConfirmed, experiencedCarrier } from './semantics.mjs';
import { legDistance, legCountry } from './geo.mjs';

const pct = (count, denominator) => (denominator ? Math.round((count / denominator) * 1000) / 10 : 0);
const byDateThenId = (a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id);

/**
 * The sentence a carrier's lifecycle fact reads as. The date is the last day
 * the carrier operated under its own name, so the sentence says what happened
 * after it. A carrier that ceased operating keeps its place in the denominator
 * and its state — a traveller who flew it before that date still lights it —
 * so the sentence only says what happened and when, and never changes a number.
 */
export function lifecycleSentence(lifecycle) {
  if (lifecycle?.status !== 'ceased') return '';
  const into = lifecycle.into ? '并入 ' + (lifecycle.intoName ? lifecycle.intoName + '（' + lifecycle.into + '）' : lifecycle.into) : '不再以本名承运';
  return `已停止运营：${lifecycle.date} 之后${into}`;
}

/**
 * Collection state for one dimension of the ledger.
 *
 * registry = {
 *   kind: 'aircraft' | 'airline' | 'airport' | 'marketing',
 *   version, scope, exclusions, sources,
 *   entities: [{ code, name, included, excludedReason, ... }],
 *   pick(flight): string[]      raw codes this leg contributes
 *   resolve?(code): string      canonical code (an IATA type code becomes its designator)
 *   assumed?(flight, code)      true when the code was inferred rather than recorded
 * }
 *
 * States: `flown` (a confirmed leg), `pending` (only unconfirmed legs — it
 * unlocks when one is confirmed), `missing` (in the denominator, not recorded),
 * `excluded` (in the registry but outside the denominator, with a reason).
 * A ledger code the registry does not know is reported under `unknown`; it is
 * never dropped and never silently added to the denominator. A carrier that
 * ceased operating after the window keeps its state and its place in the
 * denominator; its `lifecycle` says what happened, and only the sentence of a
 * `missing` row changes.
 */
export function collection(flights, registry) {
  const resolve = registry.resolve || (code => code);
  const confirmed = new Map(), pending = new Map();
  let confirmedLegs = 0, pendingLegs = 0;
  const touch = (map, code, flight, assumed) => {
    const entry = map.get(code) || { legs: 0, assumed: 0, firstDate: '', lastDate: '' };
    entry.legs++;
    if (assumed) entry.assumed++;
    if (!entry.firstDate || flight.date < entry.firstDate) entry.firstDate = flight.date;
    if (!entry.lastDate || flight.date > entry.lastDate) entry.lastDate = flight.date;
    map.set(code, entry);
  };
  for (const flight of flights) {
    const isLegConfirmed = isConfirmed(flight);
    if (isLegConfirmed) confirmedLegs++;
    else pendingLegs++;
    for (const raw of registry.pick(flight) || []) {
      const code = resolve(raw);
      if (!code) continue;
      touch(isLegConfirmed ? confirmed : pending, code, flight, registry.assumed?.(flight, raw) === true);
    }
  }
  const states = registry.entities.map(entity => {
    const hit = confirmed.get(entity.code), wait = pending.get(entity.code);
    const included = entity.included !== false;
    let state, reason;
    if (!included) {
      state = 'excluded';
      reason = datasetCopy(entity.excludedReason) || '不在当前机库范围内';
    } else if (hit) {
      state = 'flown';
      reason = '';
    } else if (wait) {
      state = 'pending';
      reason = '只有待确认的航段；确认其中一段后解锁';
    } else {
      state = 'missing';
      const ceased = lifecycleSentence(entity.lifecycle);
      reason = ceased ? ceased + '；历史航段仍可点亮' : '属于当前机库范围但尚未记录';
    }
    return {
      ...entity,
      included,
      state,
      reason,
      legs: hit?.legs || 0,
      assumedLegs: hit?.assumed || 0,
      firstDate: hit?.firstDate || '',
      lastDate: hit?.lastDate || '',
      pendingLegs: wait?.legs || 0,
    };
  });
  const known = new Set(registry.entities.map(entity => entity.code));
  const unknownCodes = new Set([...confirmed.keys(), ...pending.keys()].filter(code => !known.has(code)));
  const unknown = [...unknownCodes]
    .sort()
    .map(code => {
      const reference = registry.reference?.(code) || null;
      return {
        code,
        name: reference?.name || code,
        state: 'unknown',
        reference: Boolean(reference),
        reason: datasetCopy(reference?.reason) || (registry.freshness?.date ? `不在当前机库范围内（数据截止 ${registry.freshness.date}）` : '不在当前机库范围内'),
        legs: confirmed.get(code)?.legs || 0,
        pendingLegs: pending.get(code)?.legs || 0,
        firstDate: confirmed.get(code)?.firstDate || pending.get(code)?.firstDate || '',
        lastDate: confirmed.get(code)?.lastDate || pending.get(code)?.lastDate || '',
      };
    });
  const includedStates = states.filter(state => state.included);
  const flown = includedStates.filter(state => state.state === 'flown').length;
  const denominator = includedStates.length;
  return {
    kind: registry.kind,
    version: registry.version,
    scope: registry.scope,
    exclusions: registry.exclusions || [],
    sources: registry.sources || [],
    denominator,
    flown,
    missing: includedStates.filter(state => state.state === 'missing'),
    pending: includedStates.filter(state => state.state === 'pending'),
    excluded: states.filter(state => state.state === 'excluded'),
    unknown,
    states,
    legs: { confirmed: confirmedLegs, pending: pendingLegs },
    completion: {
      flown,
      denominator,
      percent: pct(flown, denominator),
      state: denominator === 0 ? 'empty' : flown === denominator ? 'complete' : 'in_progress',
    },
  };
}

/** Roll a state list up by a key (family, manufacturer, country…). */
export function groupStates(states, keyOf, labelOf = keyOf) {
  const groups = new Map();
  for (const state of states) {
    if (!state.included) continue;
    const key = keyOf(state) || '未归类';
    const group = groups.get(key) || { key, label: labelOf(state) || key, denominator: 0, flown: 0, pending: 0, codes: [] };
    group.denominator++;
    if (state.state === 'flown') group.flown++;
    else if (state.state === 'pending') group.pending++;
    group.codes.push(state.code);
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => b.flown - a.flown || a.label.localeCompare(b.label));
}

/** Headline totals. `records` is every row; `flights` is confirmed legs only. */
export function stats(flights, airports) {
  const rows = flights.filter(isConfirmed);
  const operators = new Set(), booked = new Set(), countries = new Set();
  let km = 0, unlocated = 0;
  for (const row of rows) {
    const carrier = experiencedCarrier(row);
    if (carrier.code) operators.add(carrier.code);
    if (row.marketingCarrier) booked.add(row.marketingCarrier);
    const legKm = legDistance(airports, row);
    if (legKm === null) unlocated++;
    else km += legKm;
    for (const code of [row.from, row.to]) {
      const country = legCountry(airports, code);
      if (country) countries.add(country);
    }
  }
  return {
    records: flights.length,
    flights: rows.length,
    pending: flights.length - rows.length,
    airports: new Set(rows.flatMap(row => [row.from, row.to])).size,
    airlines: operators.size,
    marketingAirlines: booked.size,
    aircraft: new Set(rows.map(row => row.aircraftActual).filter(Boolean)).size,
    countries: countries.size,
    km: Math.round(km),
    unlocated,
  };
}

// The five totals a passport, a widget and an overview metric may publish.
// `airlines` counts the carriers that operated a leg, the same dimension the
// airline collection and the published airline list use.
export const HEADLINE_FIELDS = Object.freeze(['flights', 'airports', 'airlines', 'aircraft', 'km']);

export function headline(detail) {
  return Object.fromEntries(HEADLINE_FIELDS.map(field => [field, detail[field]]));
}

/** Count over confirmed legs, most frequent first. `field` is a row key or a picker. */
export function tally(flights, field) {
  const pick = typeof field === 'function' ? field : row => row[field];
  const counts = new Map();
  for (const row of flights) {
    if (!isConfirmed(row)) continue;
    const value = pick(row);
    if (value) counts.set(value, (counts.get(value) || 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

/**
 * Rarity against an explicit denominator: confirmed legs that name an aircraft.
 * Legs without a type are excluded from the denominator and counted in
 * `untyped`, so the shares add up to 100 %.
 */
export function rarity(flights, { minSample = 20 } = {}) {
  const rows = flights.filter(isConfirmed);
  const typed = rows.filter(row => row.aircraftActual);
  const denominator = typed.length;
  const untyped = rows.length - typed.length;
  if (denominator < minSample) {
    return {
      state: 'insufficient_sample',
      denominator,
      minSample,
      untyped,
      items: [],
      reason: `有记录实际机型的已确认航段 ${denominator} 段，少于阈值 ${minSample} 段，暂不给出稀有度`,
    };
  }
  const counts = new Map();
  for (const row of typed) counts.set(row.aircraftActual, (counts.get(row.aircraftActual) || 0) + 1);
  const items = [...counts]
    .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
    .map(([code, count]) => ({ code, count, share: pct(count, denominator) }));
  return { state: 'ok', denominator, minSample, untyped, items };
}

/**
 * Firsts in chronological order. A country is first seen at either endpoint of
 * a leg, so a first departure from a new country counts too.
 */
export function firsts(flights, airports, registry) {
  const rows = flights.filter(isConfirmed).slice().sort(byDateThenId);
  const seenCountries = new Set(), seenManufacturers = new Set();
  const result = { version: registry.version, widebody: null, fourEngine: null, newCountry: null, newManufacturer: null };
  for (const row of rows) {
    const entity = registry.type(row.aircraftActual);
    if (result.widebody === null && entity?.widebody) result.widebody = { date: row.date, code: row.aircraftActual, flight: row.id };
    if (result.fourEngine === null && entity?.engines === 4) result.fourEngine = { date: row.date, code: row.aircraftActual, flight: row.id };
    for (const code of [row.from, row.to]) {
      const country = legCountry(airports, code);
      if (!country || seenCountries.has(country)) continue;
      if (result.newCountry === null) result.newCountry = { date: row.date, country, airport: code, flight: row.id };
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

/** Per-year aggregates over confirmed legs. A leg with an unknown endpoint is counted but has no distance. */
export function passport(flights, airports, registry) {
  const rows = flights.filter(isConfirmed).slice().sort(byDateThenId);
  const seenTypes = new Set();
  const years = new Map();
  for (const row of rows) {
    const year = row.date.slice(0, 4);
    const entry = years.get(year) || { rows: [], newTypes: new Set() };
    entry.rows.push(row);
    if (row.aircraftActual && !seenTypes.has(row.aircraftActual)) {
      entry.newTypes.add(row.aircraftActual);
      seenTypes.add(row.aircraftActual);
    }
    years.set(year, entry);
  }
  return [...years]
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([year, entry]) => {
      let km = 0, unlocated = 0, longest = null;
      const countries = new Set(), counts = new Map();
      for (const row of entry.rows) {
        const legKm = legDistance(airports, row);
        if (legKm === null) unlocated++;
        else {
          km += legKm;
          if (!longest || Math.round(legKm) > longest.km) longest = { date: row.date, from: row.from, to: row.to, km: Math.round(legKm) };
        }
        for (const code of [row.from, row.to]) {
          const country = legCountry(airports, code);
          if (country) countries.add(country);
        }
        if (row.aircraftActual) counts.set(row.aircraftActual, (counts.get(row.aircraftActual) || 0) + 1);
      }
      const aircraft = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] || '—';
      return {
        year,
        flights: entry.rows.length,
        km: Math.round(km),
        unlocated,
        countries: countries.size,
        aircraft,
        newTypes: entry.newTypes.size,
        newTypesCodes: [...entry.newTypes],
        longest,
        version: registry.version,
      };
    });
}

/** Confirmed-leg aircraft grouped by manufacturer and family. */
export function aircraftFamilies(flights, registry) {
  const result = new Map();
  for (const [code, n] of tally(flights, 'aircraftActual')) {
    const entity = registry.type(code);
    const key = entity ? entity.manufacturer + ' / ' + entity.family : '未归类 / ' + code;
    if (!result.has(key)) result.set(key, []);
    result.get(key).push({ code, model: entity?.name || code, n });
  }
  return [...result];
}

/** Unvisited airports within reach of an anchor, nearest first. */
export function gaps(flights, airports, anchor, { maxKm = 2500, limit = 8 } = {}) {
  const origin = airports.get(anchor);
  if (!origin) throw Error('请选择有效机场');
  if (!Number.isFinite(maxKm) || maxKm < 100 || maxKm > 20000) throw Error('距离范围无效');
  const visited = new Set(flights.filter(isConfirmed).flatMap(row => [row.from, row.to]));
  return [...airports.values()]
    .filter(a => a[0] !== anchor && !visited.has(a[0]) && (!a[5] || ['large_airport', 'medium_airport'].includes(a[5])))
    .map(a => ({ code: a[0], name: a[1], country: a[4], km: Math.round(legDistance(airports, { from: anchor, to: a[0] }) ?? 0) }))
    .filter(a => a.km <= maxKm)
    .sort((a, b) => a.km - b.km || a.code.localeCompare(b.code))
    .slice(0, limit);
}
