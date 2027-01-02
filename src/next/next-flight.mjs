// Pure selection of the next scheduled leg. No DOM, no storage, no clock of
// its own. ADR-0030 keeps a leg's clock as a stated local reading; this module
// resolves a minute only when a date, a time and an IANA zone name were all
// stated, and otherwise keeps the existing day-only eligibility (a leg dated
// today or later under the device's local day).
import { isConfirmed } from '../domain/semantics.mjs';

// Same shapes as schema.mjs: an HH:MM clock and an IANA-shaped zone name.
// The offset form (+08:00) is not a zone name and never resolves an instant.
const ZONE = /^[A-Za-z][A-Za-z0-9_-]*(?:\/[A-Za-z][A-Za-z0-9_+-]*){0,2}$/;
const ZONE_PLUS = /^Etc\/GMT[+-][0-9]{1,2}$/;

const formatters = new Map();

function formatter(zone) {
  if (!formatters.has(zone)) {
    formatters.set(
      zone,
      new Intl.DateTimeFormat('en-US', {
        timeZone: zone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
      }),
    );
  }
  return formatters.get(zone);
}

export function zoneValid(value) {
  if (typeof value !== 'string' || !ZONE.test(value)) return false;
  if (value.includes('+') && !ZONE_PLUS.test(value)) return false;
  try {
    formatter(value);
    return true;
  } catch {
    return false;
  }
}

// The schema stores HH:MM; accepting a single-digit hour as its input contract
// does keeps the selector total even for a hand-built test leg.
function clockTime(value) {
  if (typeof value !== 'string') return null;
  const match = /^([0-9]{1,2}):([0-9]{2})$/.exec(value.trim());
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) return null;
  return `${match[1].padStart(2, '0')}:${match[2]}`;
}

function isDate(value) {
  if (typeof value !== 'string') return false;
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

function partsAt(zone, ms) {
  const values = {};
  for (const part of formatter(zone).formatToParts(new Date(ms))) {
    if (part.type !== 'literal') values[part.type] = Number(part.value);
  }
  return values;
}

function offsetAt(zone, ms) {
  const p = partsAt(zone, ms);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - ms;
}

// Convert a stated local wall clock in a stated zone to candidate instants.
// A spring-forward gap has no matching instant; a fall-back overlap has two.
// The earlier instant is chosen for an overlap (the first time the wall clock
// reads the stated minute); this choice is documented as an ambiguity.
export function resolveDeparture(leg) {
  const time = clockTime(leg?.departureTime);
  if (!isDate(leg?.date)) return { precision: 'day', reason: 'missing-date', instant: undefined, instants: [] };
  if (!time) return { precision: 'day', reason: 'date-only', instant: undefined, instants: [] };
  const zone = leg.departureZone;
  if (zone === undefined || zone === null || zone === '') {
    return { precision: 'day', reason: 'missing-zone', instant: undefined, instants: [] };
  }
  // A field with shape but no ICU zone, or an offset written as a zone, does
  // not resolve an instant; it stays on day-only eligibility.
  if (!zoneValid(zone)) return { precision: 'day', reason: 'invalid-zone', instant: undefined, instants: [] };
  const [year, month, day] = leg.date.split('-').map(Number);
  const [hour, minute] = time.split(':').map(Number);
  const target = Date.UTC(year, month - 1, day, hour, minute);
  const offsets = new Set();
  for (const probe of [target - 86400000, target, target + 86400000]) {
    offsets.add(offsetAt(zone, probe));
  }
  const instants = [];
  for (const offset of offsets) {
    const candidate = target - offset;
    const p = partsAt(zone, candidate);
    if (
      Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) === target &&
      !instants.includes(candidate)
    )
      instants.push(candidate);
  }
  instants.sort((a, b) => a - b);
  if (!instants.length) {
    return { precision: 'day', reason: 'unresolved-local-time', instant: undefined, instants: [] };
  }
  return {
    precision: 'minute',
    reason: 'instant',
    instant: instants[0],
    instants,
    ambiguous: instants.length > 1,
  };
}

// A future booking can enter Today without claiming the passenger flew.
export function bookingStatus(date, today) {
  return isDate(date) && date > today ? 'scheduled' : 'unknown';
}

export function localDayOf(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');
}

function localDayStartAfter(date) {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(year, month - 1, day + 1, 0, 0, 0, 0).getTime();
}

function timeKey(leg) {
  return clockTime(leg.departureTime) || '24:00';
}

// Deterministic total order:
// - two resolved candidates compare their departure instants;
// - two unresolved candidates keep the previous date then clock order;
// - an incomparable pair compares the stated local date, then the stated
//   local clock, and keeps input order for an exact tie.
// JavaScript's sort is stable, so ties retain archive order.
export function compareNextCandidates(a, b) {
  if (a.instant !== undefined && b.instant !== undefined) return a.instant - b.instant;
  if (a.instant === undefined && b.instant === undefined) {
    return a.leg.date.localeCompare(b.leg.date) || timeKey(a.leg).localeCompare(timeKey(b.leg));
  }
  return (
    a.leg.date.localeCompare(b.leg.date) || timeKey(a.leg).localeCompare(timeKey(b.leg))
  );
}

function evaluate(leg, nowMs, localDay) {
  if (!leg || leg.status !== 'scheduled' || isConfirmed(leg)) return null;
  if (!isDate(leg.date)) return null;
  const departure = resolveDeparture(leg);
  if (departure.precision === 'minute') {
    if (departure.instant <= nowMs) return null;
    return {
      leg,
      precision: 'minute',
      reason: departure.reason,
      instant: departure.instant,
      ambiguous: !!departure.ambiguous,
      time: timeKey(leg),
      nextReevaluation: departure.instant,
    };
  }
  if (leg.date < localDay) return null;
  return {
    leg,
    precision: 'day',
    reason: departure.reason,
    instant: undefined,
    time: timeKey(leg),
    nextReevaluation: localDayStartAfter(leg.date),
  };
}

// Result: { leg, id, precision, reason, nextReevaluation, ambiguous }.
// `now` is injectable as a Date, epoch milliseconds or ISO string.
// `localDay` can be supplied for tests; by default it is the device-local
// calendar date of `now`, matching the previous localDay() eligibility.
export function upcomingDepartures(flights, options = {}) {
  const nowDate = options.now instanceof Date ? options.now : new Date(options.now ?? Date.now());
  const nowMs = nowDate.getTime();
  if (!Number.isFinite(nowMs)) throw new TypeError('Invalid now');
  const localDay = options.localDay ?? localDayOf(nowDate);
  const evaluated = [];
  for (const leg of flights || []) {
    const item = evaluate(leg, nowMs, localDay);
    if (item) evaluated.push(item);
  }
  return evaluated.sort(compareNextCandidates);
}

// Duration is schedule arithmetic only. Require both dates and both zones,
// even for what looks like an overnight trip or a same-day connection.
export function scheduleMinutes(item, nowMs, next) {
  const card = nextFlightCard(item);
  const arrival = card && resolveDeparture({
    date: card.arrival.date, departureTime: card.arrival.time, departureZone: card.arrival.zone,
  });
  const start = item?.ambiguous ? undefined : item?.instant;
  const end = arrival?.ambiguous ? undefined : arrival?.instant;
  // Only compare adjacent board entries. Equal airport codes with conflicting
  // zones may indicate an import error. Never infer ticketing or feasibility.
  const comparable = end > start && next?.instant > start && !next.ambiguous &&
    item.leg.experience !== 'disputed' && next.leg.experience !== 'disputed' &&
    card.to && card.to === next.leg.from && card.arrival.zone === next.leg.departureZone;
  return {
    gap: comparable ? (next.instant - end) / 60000 : null,
    remaining: start > nowMs ? Math.ceil((start - nowMs) / 60000) : null,
    duration: end > start ? (end - start) / 60000 : null,
    inconsistent: end <= start,
  };
}

export function selectNextFlight(flights, options = {}) {
  const chosen = upcomingDepartures(flights, options)[0];
  if (!chosen) {
    return {
      leg: null,
      id: null,
      precision: null,
      reason: 'no-scheduled-flight',
      nextReevaluation: null,
      ambiguous: false,
    };
  }
  return {
    leg: chosen.leg,
    id: chosen.leg.id ?? null,
    precision: chosen.precision,
    reason: chosen.reason,
    nextReevaluation: chosen.nextReevaluation,
    ambiguous: chosen.ambiguous,
  };
}

function present(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function dayNumber(date) {
  const [year, month, day] = date.split('-').map(Number);
  return Date.UTC(year, month - 1, day) / 86400000;
}

// The structured card facts of the selected leg. ADR-0030 keeps every clock,
// zone and arrival date as stated: a missing arrival date stays unknown and is
// never inferred from the departure date or from an arrival clock that reads
// earlier than departure. The arrival day gap is printed only from two stated
// dates. Legacy scheduled legs may carry their explicit equipment only in the
// actual slot; the apron and the card show that recorded type as the plan.
export function nextFlightCard(selection) {
  const leg = selection?.leg;
  if (!leg) return null;
  const departureDate = isDate(leg.date) ? leg.date : null;
  const statedArrivalDate = isDate(leg.arrivalDate) ? leg.arrivalDate : null;
  const arrivalDate =
    statedArrivalDate && (!departureDate || statedArrivalDate >= departureDate)
      ? statedArrivalDate
      : null;
  const marketingCarrier = present(leg.marketingCarrier);
  const operatingCarrier =
    marketingCarrier && present(leg.operatingCarrier) && present(leg.operatingCarrier) !== marketingCarrier
      ? present(leg.operatingCarrier)
      : null;
  const source =
    leg.source && typeof leg.source === 'object'
      ? { kind: present(leg.source.kind), ref: present(leg.source.ref) }
      : null;
  return {
    id: leg.id ?? null,
    status: present(leg.status),
    from: present(leg.from),
    to: present(leg.to),
    flightNumber: present(leg.flightNumber),
    marketingCarrier,
    operatingCarrier,
    aircraftPlanned: present(leg.aircraftPlanned) || present(leg.aircraftActual),
    cabin: ['F', 'J', 'W', 'Y'].includes(leg.cabin) ? leg.cabin : null,
    departure: {
      date: departureDate,
      time: clockTime(leg.departureTime),
      zone: present(leg.departureZone),
    },
    arrival: {
      date: arrivalDate,
      time: clockTime(leg.arrivalTime),
      zone: present(leg.arrivalZone),
      rolloverDays: arrivalDate && departureDate ? dayNumber(arrivalDate) - dayNumber(departureDate) : null,
    },
    source,
  };
}

// The rendered facts of the selected leg. Used to skip DOM work and paint
// fetches when a reevaluation returns the same leg with the same content.
export function nextFlightFacts(selection) {
  const leg = selection?.leg;
  if (!leg) return null;
  return {
    id: leg.id ?? null,
    from: leg.from || '',
    to: leg.to || '',
    date: leg.date || '',
    departureTime: leg.departureTime || '',
    departureZone: leg.departureZone || '',
    arrivalTime: leg.arrivalTime || '',
    arrivalDate: leg.arrivalDate || '',
    arrivalZone: leg.arrivalZone || '',
    status: leg.status || '',
    flightNumber: leg.flightNumber || '',
    marketingCarrier: leg.marketingCarrier || '',
    operatingCarrier: leg.operatingCarrier || '',
    aircraftPlanned: leg.aircraftPlanned || '',
    aircraftActual: leg.aircraftActual || '',
    cabin: leg.cabin || '',
    sourceKind: leg.source?.kind || '',
    sourceRef: leg.source?.ref || '',
    precision: selection.precision,
    reason: selection.reason,
  };
}

// Oldest browsers and Node clamp setTimeout delays above 2^31-1 ms: some fire
// immediately and larger delays wrap. Schedule in capped chunks and recheck
// the wall clock instead of advancing time artificially.
export const MAX_TIMER_DELAY = 2147483647;
export function timerDelayFor(boundary, now) {
  return Math.min(MAX_TIMER_DELAY, Math.max(0, boundary - now));
}

// A booking can match a wish but it cannot grant an experience. Only a
// stated operator and flown equipment provide evidence for a past pairing.
export function collectionPreview(leg, { flights = [], wishes = [] } = {}) {
  if (!leg || leg.status !== 'scheduled' || isConfirmed(leg) || leg.experience === 'disputed') return null;
  const operator = leg.operatingCarrier || '';
  const aircraft = leg.aircraftPlanned || '';
  const rows = [
    ['airline', operator], ['aircraft', aircraft], ['airport', leg.to], ['cabin', leg.cabin],
  ].filter(([, code]) => code).map(([kind, code]) => ({
    kind, code, wished: wishes.some(w => w.kind === kind && w.code === code),
  }));
  const facts = ['operator', 'aircraft', 'pair'].map(kind => ({ kind, count: 0, gaps: 0 }));
  let confirmed = 0, routeCount = 0, latest = null;
  for (const past of flights) {
    if (past === leg || (leg.id && past.id === leg.id) || !isConfirmed(past)) continue;
    confirmed++;
    const op = past.operatingCarrier, type = past.aircraftActual;
    if (!op) facts[0].gaps++;
    else if (op === operator) facts[0].count++;
    if (!type) facts[1].gaps++;
    else if (type === aircraft) facts[1].count++;
    // A known mismatch already rules out this combination.
    if ((!op || op === operator) && (!type || type === aircraft)) {
      if (op && type) facts[2].count++;
      else facts[2].gaps++;
    }
    if (past.from === leg.from && past.to === leg.to) {
      routeCount++;
      if (!latest || past.date > latest.date)
        latest = { date: past.date, operator: op || null, aircraft: type || null };
    }
  }
  const targets = [operator, aircraft, operator && aircraft ? operator + ' / ' + aircraft : ''];
  return {
    confirmed, routeCount, latest,
    wishes: rows.filter(row => row.wished).map(({ kind, code }) => ({ kind, code })),
    facts: facts.map(({ kind, count, gaps }, i) => ({
      kind, code: targets[i], count, gaps,
      state: !targets[i] ? 'missing' : count ? 'repeat' : !confirmed ? 'empty' : gaps ? 'incomplete' : 'possible',
    })),
  };
}
