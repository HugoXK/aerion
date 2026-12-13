// Deterministic annual review. It reads only the local ledger, never the
// network, and it keeps the four-state boundary explicit: planned, cancelled
// and unknown legs are counted separately and never enter the headline totals.
import {distance} from './core.mjs';
import {TAXONOMY_VERSION, airline, variant} from './taxonomy.mjs';

const YEAR = /^\d{4}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MONTHS = ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12'];
const confirmed = row => row.status === 'flown' || row.status === 'diverted';
const dateOf = row => String(row.date || '').slice(0, 10);
const dated = row => DATE.test(dateOf(row));
const yearOf = row => dateOf(row).slice(0, 4);
const inYear = (row, year) => dateOf(row).startsWith(year + '-');
const beforeYear = (row, year) => dateOf(row) < year + '-01-01';
const airlineCodes = row => [...new Set([row.marketingCarrier, row.operatingCarrier].filter(Boolean))];

function safeDistance(airports, from, to) {
  const a = airports.get(from);
  const b = airports.get(to);
  if (!a || !b) return 0;
  const km = distance(a, b);
  return Number.isFinite(km) ? km : 0;
}

function ranked(map, limit = 5) {
  return [...map]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([code, count]) => ({code, count}));
}

export function years(flights = []) {
  return [...new Set(flights.filter(dated).map(yearOf))].sort().reverse();
}

export function annualReview(flights = [], airports = new Map(), year = '') {
  const value = String(year || '');
  if (!YEAR.test(value)) throw new Error('年度必须是四位年份');
  const rows = flights.filter(row => dated(row) && confirmed(row));
  const current = rows.filter(row => inYear(row, value));
  const prior = rows.filter(row => beforeYear(row, value));
  const priorAirports = new Set(prior.flatMap(row => [row.from, row.to]).filter(Boolean));
  const priorAircraft = new Set(prior.map(row => row.aircraftActual).filter(Boolean));
  const priorAirlines = new Set(prior.flatMap(airlineCodes));

  const airportCounts = new Map();
  const airlineCounts = new Map();
  const aircraftCounts = new Map();
  const routeCounts = new Map();
  const monthCounts = new Map(MONTHS.map(month => [month, {month, flights: 0, km: 0}]));
  const newAirports = new Set();
  const newAircraft = new Set();
  const newAirlines = new Set();
  let km = 0;
  let longest = null;
  let unknownAircraft = 0;

  for (const row of current) {
    const segmentKm = safeDistance(airports, row.from, row.to);
    km += segmentKm;
    const month = monthCounts.get(dateOf(row).slice(5, 7));
    if (month) {
      month.flights += 1;
      month.km += segmentKm;
    }
    for (const code of [row.from, row.to].filter(Boolean)) {
      airportCounts.set(code, (airportCounts.get(code) || 0) + 1);
      if (!priorAirports.has(code)) newAirports.add(code);
    }
    for (const code of airlineCodes(row)) {
      airlineCounts.set(code, (airlineCounts.get(code) || 0) + 1);
      if (!priorAirlines.has(code)) newAirlines.add(code);
    }
    const aircraft = row.aircraftActual || '';
    if (aircraft) {
      aircraftCounts.set(aircraft, (aircraftCounts.get(aircraft) || 0) + 1);
      if (!priorAircraft.has(aircraft)) newAircraft.add(aircraft);
    } else {
      unknownAircraft += 1;
    }
    const route = row.from + '-' + row.to;
    routeCounts.set(route, (routeCounts.get(route) || 0) + 1);
    if (!longest || segmentKm > longest.km || (segmentKm === longest.km && dateOf(row) < longest.date)) {
      longest = {date: dateOf(row), from: row.from, to: row.to, km: segmentKm};
    }
  }

  const countryCodes = new Set();
  for (const code of airportCounts.keys()) {
    const country = airports.get(code)?.[4];
    if (country) countryCodes.add(country);
  }
  const months = [...monthCounts.values()].map(entry => ({...entry, km: Math.round(entry.km)}));
  const busiestMonth = months.reduce((best, entry) => {
    if (!entry.flights) return best;
    if (!best || entry.flights > best.flights) return entry;
    return best;
  }, null);

  const yearRows = flights.filter(row => dated(row) && inYear(row, value));
  const pending = yearRows.filter(row => row.status === 'unknown').length;
  const scheduled = yearRows.filter(row => row.status === 'scheduled').length;
  const cancelled = yearRows.filter(row => row.status === 'cancelled').length;
  const diverted = current.filter(row => row.status === 'diverted').length;

  const topAirports = ranked(airportCounts).map(item => ({
    ...item,
    name: airports.get(item.code)?.[1] || item.code,
    country: airports.get(item.code)?.[4] || '',
  }));
  const topAirlines = ranked(airlineCounts).map(item => ({
    ...item,
    name: airline(item.code)?.name || item.code,
  }));
  const topAircraft = ranked(aircraftCounts).map(item => {
    const entity = variant(item.code);
    return {...item, name: entity?.name || item.code, manufacturer: entity?.manufacturer || ''};
  });

  return {
    state: current.length ? 'ok' : 'empty',
    year: value,
    taxonomyVersion: TAXONOMY_VERSION,
    flights: current.length,
    diverted,
    pending,
    scheduled,
    cancelled,
    unknownAircraft,
    km: Math.round(km),
    airports: airportCounts.size,
    countries: countryCodes.size,
    airlines: airlineCounts.size,
    aircraft: aircraftCounts.size,
    newAirports: newAirports.size,
    newAircraft: newAircraft.size,
    newAirlines: newAirlines.size,
    newAirportCodes: [...newAirports].sort(),
    newAircraftCodes: [...newAircraft].sort(),
    newAirlineCodes: [...newAirlines].sort(),
    longest: longest ? {...longest, km: Math.round(longest.km)} : null,
    busiestMonth,
    months,
    topAirports,
    topAirlines,
    topAircraft,
    topRoutes: [...routeCounts]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 5)
      .map(([route, count]) => ({from: route.split('-')[0], to: route.split('-')[1], count})),
    notes: [
      '仅统计已飞与备降航段；计划、取消与待确认不计入主要数字。',
      '距离为大圆估算，不是实际航迹、票价或当前班期。',
      '未记录实际机型的航段仍计入次数与距离，但不计入机型数量。',
      '航司按营销代码与实际承运代码分别计数，代码共享可能同时出现两家。',
    ],
  };
}
