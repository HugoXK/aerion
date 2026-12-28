import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  annualCardSvg,
  annualStory,
  annualYears,
} from '../src/next/annual.mjs';
import {
  ATELIER_OLD_ROUTES,
  ATELIER_ROUTE_NAMES,
  entryTarget,
  parseAtelierRoute,
} from '../src/next/entry-routes.mjs';
import { CLASSIC_EXITS, classicExitHref } from '../src/next/classic-exits.mjs';

const airports = new Map(
  JSON.parse(readFileSync('data/airports.json', 'utf8')).map((row) => [row[0], row]),
);
const assets = {
  wordmark: JSON.parse(readFileSync('design/wordmark.json', 'utf8')),
  colors: JSON.parse(readFileSync('design/tokens.json', 'utf8')).color,
};
const flights = [
  { id: '1', date: '2024-03-10', from: 'PVG', to: 'HKG', status: 'flown', aircraftActual: 'B789', operatingCarrier: 'MU', marketingCarrier: 'MU', flightNumber: 'MU501' },
  { id: '2', date: '2025-03-12', from: 'PVG', to: 'HKG', status: 'flown', aircraftActual: 'B789', operatingCarrier: 'MU', marketingCarrier: 'MU', flightNumber: 'MU501' },
  { id: '3', date: '2025-08-20', from: 'HKG', to: 'PEK', status: 'flown', aircraftActual: 'A359', operatingCarrier: 'CA', marketingCarrier: 'CA', flightNumber: 'CA108' },
  { id: '4', date: '2025-11-05', from: 'PEK', to: 'PVG', status: 'flown', aircraftActual: 'B789', operatingCarrier: 'MU', marketingCarrier: 'MU', flightNumber: 'MU510' },
  { id: '5', date: '2025-12-24', from: 'PVG', to: 'NRT', status: 'unknown', aircraftActual: 'B789', operatingCarrier: 'MU', marketingCarrier: 'MU', flightNumber: 'MU523' },
  { id: '6', date: '2023-04-01', from: 'PVG', to: 'PEK', status: 'scheduled', aircraftActual: 'A359', operatingCarrier: 'MU', marketingCarrier: 'MU', flightNumber: 'MU5101' },
];

test('#/annual is a native Atelier page with no remaining classic exit', () => {
  assert.ok(ATELIER_ROUTE_NAMES.has('annual'));
  assert.equal(ATELIER_OLD_ROUTES.has('annual'), false);
  assert.deepEqual(parseAtelierRoute('#/annual'), {
    context: 'page', name: 'annual', page: 'annual', alias: '',
  });
  assert.deepEqual(entryTarget({ hash: '#/annual', search: '' }).mode, 'atelier');
  assert.equal(Object.hasOwn(CLASSIC_EXITS, 'page.annual'), false);
  assert.throws(() => classicExitHref('page.annual'), /Unregistered classic exit/);
});

test('annual year list, totals and empty year reuse the shared annual review', () => {
  assert.deepEqual(annualYears(flights, '2026'), ['2025', '2024', '2023']);
  assert.deepEqual(annualYears([], '2026'), ['2026']);

  const review = annualStory(flights, airports, '2025');
  assert.equal(review.state, 'ok');
  assert.equal(review.year, '2025');
  assert.equal(review.flights, 3, 'only confirmed legs count; unknown pending legs are excluded');
  assert.equal(review.km, 4346);
  assert.equal(review.airports, 3);
  assert.equal(review.countries, 2);
  assert.equal(review.airlines, 2);
  assert.equal(review.aircraft, 2);
  assert.equal(review.newAirports, 1);
  assert.equal(review.newAircraft, 1);
  assert.equal(review.newAirlines, 1);
  assert.equal(review.pending, 1);
  assert.deepEqual(review.newAirportCodes, ['PEK']);
  assert.deepEqual(review.newAircraftCodes, ['A359']);
  assert.deepEqual(review.newAirlineCodes, ['CA']);
  assert.deepEqual(review.topAirports.map((item) => item.code), ['HKG', 'PEK', 'PVG']);
  assert.deepEqual(
    review.months.filter((month) => month.flights).map((month) => [month.month, month.flights, month.km]),
    [['03', 1, 1255], ['08', 1, 1992], ['11', 1, 1099]],
  );

  const prior = annualStory(flights, airports, '2024');
  assert.equal(prior.flights, 1);
  assert.equal(prior.km, 1255);
  assert.equal(prior.newAirports, 2);
  assert.deepEqual(prior.newAirportCodes, ['HKG', 'PVG']);

  const empty = annualStory(flights, airports, '2023');
  assert.equal(empty.state, 'empty');
  assert.equal(empty.flights, 0);
  assert.equal(empty.km, 0);
  assert.equal(empty.topAirports.length, 0);
  assert.equal(empty.months.length, 12);
  assert.ok(empty.months.every((month) => month.flights === 0 && month.km === 0));
});

test('annual card svg hides airport codes by default and includes them only when opted in', () => {
  const review = annualStory(flights, airports, '2025');
  const redacted = annualCardSvg(review, assets);
  assert.match(redacted, /2025/);
  assert.match(redacted, /3 confirmed legs/);
  assert.match(redacted, /4,346/);
  for (const code of ['HKG', 'PEK', 'PVG', 'NRT']) {
    assert.equal(redacted.includes(code), false, `default card hides airport code ${code}`);
  }
  assert.equal(redacted.includes('· HKG'), false);
  for (const privateValue of ['2025-03-12', 'MU501', 'CA108', 'MU510', 'MU523']) {
    assert.equal(redacted.includes(privateValue), false, `card omits private or per-leg value ${privateValue}`);
  }

  const shared = annualCardSvg(review, assets, { includeAirports: true });
  assert.match(shared, /HKG · PEK · PVG/);

  const empty = annualStory(flights, airports, '2023');
  const emptyCard = annualCardSvg(empty, assets, { includeAirports: true });
  assert.match(emptyCard, /No confirmed flights/);
  for (const code of ['HKG', 'PEK', 'PVG', 'NRT']) assert.equal(emptyCard.includes(code), false);
});
