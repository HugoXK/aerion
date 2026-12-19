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

function zoneValid(value) {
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
export function selectNextFlight(flights, options = {}) {
  const nowDate = options.now instanceof Date ? options.now : new Date(options.now ?? Date.now());
  const nowMs = nowDate.getTime();
  if (!Number.isFinite(nowMs)) throw new TypeError('Invalid now');
  const localDay = options.localDay ?? localDayOf(nowDate);
  const evaluated = [];
  for (const leg of flights || []) {
    const item = evaluate(leg, nowMs, localDay);
    if (item) evaluated.push(item);
  }
  evaluated.sort(compareNextCandidates);
  const chosen = evaluated[0];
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
    status: leg.status || '',
    flightNumber: leg.flightNumber || '',
    marketingCarrier: leg.marketingCarrier || '',
    operatingCarrier: leg.operatingCarrier || '',
    aircraftPlanned: leg.aircraftPlanned || '',
    aircraftActual: leg.aircraftActual || '',
    cabin: leg.cabin || '',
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
