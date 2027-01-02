import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { flight } from '../src/core.mjs';
import { annualReview, years } from '../src/annual.mjs';
import { annualCard, flightCard, tripCard } from '../src/share-card.mjs';

const airports = new Map(JSON.parse(readFileSync('data/airports.json')).map(row => [row[0], row]));
const wordmark = JSON.parse(readFileSync('design/wordmark.json', 'utf8'));
const tokens = JSON.parse(readFileSync('design/tokens.json', 'utf8'));

const make = (fields = {}) => flight({ date: '2025-01-01', from: 'PVG', to: 'SFO', ...fields }, airports);
const ledger = [
  make({ date: '2024-12-01', from: 'SFO', to: 'PVG', marketingCarrier: 'UA', aircraftActual: 'B77W', status: 'flown' }),
  make({ date: '2025-03-01', from: 'PVG', to: 'SZX', marketingCarrier: 'MU', aircraftActual: 'A320', status: 'flown' }),
  make({ date: '2025-05-01', from: 'SZX', to: 'SIN', marketingCarrier: 'SQ', aircraftActual: 'B789', status: 'diverted' }),
  make({ date: '2025-07-01', from: 'SIN', to: 'HND', marketingCarrier: 'NH', aircraftActual: 'B789', status: 'flown' }),
  make({ date: '2025-09-01', from: 'HND', to: 'PVG', marketingCarrier: 'NH', aircraftActual: 'B789', status: 'scheduled' }),
  make({ date: '2025-10-01', from: 'PVG', to: 'PEK', marketingCarrier: 'CA', aircraftActual: 'A320', status: 'cancelled' }),
  make({ date: '2025-11-01', from: 'PEK', to: 'CAN', marketingCarrier: 'CZ', status: 'unknown' }),
];

test('annual review counts only confirmed legs in the headline figures', () => {
  const review = annualReview(ledger, airports, '2025');
  assert.equal(review.state, 'ok');
  assert.equal(review.year, '2025');
  assert.equal(review.flights, 3, 'scheduled, cancelled and unknown legs never inflate the total');
  assert.equal(review.diverted, 1);
  assert.equal(review.scheduled, 1);
  assert.equal(review.cancelled, 1);
  assert.equal(review.pending, 1);
  assert.equal(review.unknownAircraft, 0);
  assert.match(review.taxonomyVersion, /^\d{4}\.\d+\.\d+$/);
});

test('annual review derives distance, reach and firsts from the local ledger', () => {
  const review = annualReview(ledger, airports, '2025');
  assert.ok(review.km > 0);
  assert.equal(review.airports, 4);
  assert.equal(review.countries, 3);
  assert.equal(review.airlines, 3);
  assert.equal(review.aircraft, 2);
  assert.deepEqual(review.newAirportCodes, ['HND', 'SIN', 'SZX']);
  assert.deepEqual(review.newAircraftCodes, ['A320', 'B789']);
  assert.deepEqual(review.newAirlineCodes, ['MU', 'NH', 'SQ']);
  assert.equal(review.newAirports, 3);
  assert.equal(review.newAircraft, 2);
  assert.equal(review.newAirlines, 3);
  const byCode = Object.fromEntries(review.topAirports.map(item => [item.code, item]));
  assert.equal(byCode.SIN.count, 2);
  assert.equal(byCode.SZX.count, 2);
  assert.equal(byCode.PVG.count, 1);
  assert.equal(byCode.SIN.country, 'SG');
  assert.equal(review.topAirlines[0].name.length > 0, true);
  assert.equal(review.months.length, 12);
  assert.equal(review.months.find(month => month.month === '03').flights, 1);
  assert.equal(review.busiestMonth.month, '03');
  assert.equal(review.topRoutes[0].from, 'PVG');
  assert.ok(review.longest && review.longest.from && review.longest.to);
  assert.ok(review.notes.every(note => typeof note === 'string' && note.length > 0));
  assert.ok(review.notes.some(note => note.includes('代码共享')), 'codeshare counting must be stated');
});

test('firsts never claim a repeat airport, aircraft or airline as new', () => {
  const repeat = [
    make({ date: '2024-02-01', from: 'PVG', to: 'SZX', marketingCarrier: 'MU', aircraftActual: 'A320', status: 'flown' }),
    make({ date: '2025-02-01', from: 'PVG', to: 'SZX', marketingCarrier: 'MU', aircraftActual: 'A320', status: 'flown' }),
  ];
  const review = annualReview(repeat, airports, '2025');
  assert.equal(review.flights, 1);
  assert.equal(review.newAirports, 0);
  assert.equal(review.newAircraft, 0);
  assert.equal(review.newAirlines, 0);
  assert.deepEqual(review.newAirportCodes, []);
});

test('a confirmed leg without an actual aircraft still counts but stays explicit', () => {
  const review = annualReview([
    make({ date: '2025-04-01', from: 'PVG', to: 'CAN', marketingCarrier: 'MU', status: 'flown' }),
  ], airports, '2025');
  assert.equal(review.flights, 1);
  assert.equal(review.aircraft, 0);
  assert.equal(review.unknownAircraft, 1);
});

test('an empty or future year reports empty instead of guessing', () => {
  const review = annualReview(ledger, airports, '2030');
  assert.equal(review.state, 'empty');
  assert.equal(review.flights, 0);
  assert.equal(review.km, 0);
  assert.equal(review.busiestMonth, null);
  assert.equal(review.longest, null);
  assert.equal(review.topAirlines.length, 0);
});

test('the year list is derived, sorted and rejects a malformed request', () => {
  assert.deepEqual(years(ledger), ['2025', '2024']);
  assert.throws(() => annualReview(ledger, airports, '25'), /四位年份/);
  assert.throws(() => annualReview(ledger, airports, ''), /四位年份/);
});

test('a partial date is excluded instead of being assigned to a year', () => {
  const incomplete = [
    {date: '2025', from: 'PVG', to: 'SFO', status: 'flown'},
    {date: '2025-03', from: 'SFO', to: 'PVG', status: 'unknown'},
    {date: '2025-03-01', from: 'PVG', to: 'SZX', status: 'flown'},
  ];
  assert.deepEqual(years(incomplete), ['2025']);
  const review = annualReview(incomplete, airports, '2025');
  assert.equal(review.flights, 1);
  assert.equal(review.pending, 0, 'a partial date never becomes a pending count');
});

test('the longest leg breaks an equal-distance tie by the earlier date', () => {
  const tie = [
    make({date: '2025-06-01', from: 'PVG', to: 'SZX', aircraftActual: 'A320', status: 'flown'}),
    make({date: '2025-02-01', from: 'PVG', to: 'SZX', aircraftActual: 'A320', status: 'flown'}),
  ];
  const review = annualReview(tie, airports, '2025');
  assert.equal(review.longest.date, '2025-02-01');
  assert.ok(review.longest.km > 0);
  assert.equal(Number.isInteger(review.longest.km), true);
});

const review = annualReview(ledger, airports, '2025');

test('annual card is a self-contained, accessible 1200×630 vector', () => {
  const svg = annualCard(review, { wordmark, colors: tokens.color });
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(svg, /viewBox="0 0 1200 630"/);
  assert.match(svg, /role="img"/);
  assert.match(svg, /aria-label="Aerion annual review 2025"/);
  assert.match(svg, /<title>Aerion annual review 2025<\/title>/);
  assert.match(svg, /<desc>/);
  assert.match(svg, />2025<tspan fill="#0a6c82">\.<\/tspan></);
  for (const forbidden of ['<script', '<image', '<foreignObject', 'xlink:href', 'href="http', '@import', 'url(']) {
    assert.equal(svg.includes(forbidden), false, `annual card must not contain ${forbidden}`);
  }
  const hex = svg.match(/#[0-9a-f]{6}/gi) || [];
  const palette = new Set(Object.values(tokens.color).map(value => value.toLowerCase()));
  for (const value of hex) assert.ok(palette.has(value.toLowerCase()), `card colour ${value} must be a design token`);
});

test('airport detail is opt-in because a route reveals where the owner has been', () => {
  const hidden = annualCard(review, { wordmark, colors: tokens.color });
  assert.equal(hidden.includes('SZX'), false);
  const shown = annualCard(review, { wordmark, colors: tokens.color, includeAirports: true });
  assert.match(shown, /AIRPORTS/);
  assert.match(shown, /SZX/);
});

test('share cards refuse to render without the wordmark or required colour tokens', () => {
  assert.throws(() => annualCard(review, { colors: tokens.color }), /wordmark/);
  const missing = { ...tokens.color };
  delete missing.accent;
  assert.throws(() => annualCard(review, { wordmark, colors: missing }), /accent/);
  assert.throws(() => annualCard(review, { wordmark, colors: { ...tokens.color, bg: 'red' } }), /bg/);
});

test('the empty annual card still names the state instead of fabricating numbers', () => {
  const empty = annualReview(ledger, airports, '2030');
  const svg = annualCard(empty, { wordmark, colors: tokens.color });
  assert.match(svg, /No confirmed flights/);
  assert.match(svg, /NOT PROOF OF TRAVEL/);
  assert.match(svg, /The ledger has no operated leg in this year/);
});

test('a single flight card only exists for a confirmed leg and hides private fields', () => {
  const row = make({
    date: '2025-05-01',
    from: 'SZX',
    to: 'SIN',
    marketingCarrier: 'SQ',
    aircraftActual: 'B789',
    registration: 'PRIVATE-TEST',
    seat: 'Z9Q',
    note: 'window seat',
    status: 'flown',
  });
  const svg = flightCard(row, airports, { wordmark, colors: tokens.color });
  assert.match(svg, /NOT PROOF OF TRAVEL/);
  assert.match(svg, /SZX/);
  assert.match(svg, /SIN/);
  assert.match(svg, /FLIGHT CARD/);
  assert.match(svg, /EST\. KM/);
  assert.equal(svg.includes('2025-05-01'), false, 'the full date must stay private');
  assert.equal(svg.includes('PRIVATE-TEST'), false, 'the registration must stay private');
  assert.equal(svg.includes('Z9Q'), false, 'the seat must stay private');
  assert.equal(svg.includes('window seat'), false, 'the note is opt-in only');
  // The gate is the passenger experience, not the status: a leg that says it
  // was flown but whose experience is unconfirmed or disputed is not a card.
  assert.throws(() => flightCard({ ...row, status: 'scheduled', experience: 'unconfirmed' }, airports, { wordmark, colors: tokens.color }), /confirmed/);
  assert.throws(() => flightCard({ ...row, status: 'unknown', experience: 'unconfirmed' }, airports, { wordmark, colors: tokens.color }), /confirmed/);
  assert.throws(() => flightCard({ ...row, experience: 'disputed' }, airports, { wordmark, colors: tokens.color }), /confirmed/);
  // A leg that carries no experience at all (a v3 row) still answers to the
  // traveller's own status.
  assert.throws(() => flightCard({ ...row, status: 'scheduled', experience: undefined }, airports, { wordmark, colors: tokens.color }), /confirmed/);
});

test('flight card marks a diverted leg and escapes user text', () => {
  const svg = flightCard(make({
    date: '2025-06-01',
    from: 'HND',
    to: 'PVG',
    aircraftActual: 'B789',
    status: 'diverted',
  }), airports, { wordmark, colors: tokens.color, note: '<script>alert("x")</script>' });
  assert.match(svg, /· DIVERTED/);
  assert.equal(svg.includes('<script>'), false);
  assert.match(svg, /&lt;script&gt;/);
});

test('an unknown aircraft is named, never invented', () => {
  const svg = flightCard(make({ date: '2025-07-01', from: 'PVG', to: 'CAN', marketingCarrier: 'MU', status: 'flown' }), airports, { wordmark, colors: tokens.color });
  assert.match(svg, /Unknown aircraft/);
  assert.match(svg, /MU/);
});

test('a codeshare lights only the operating airline in the annual review', () => {
  const review = annualReview([make({marketingCarrier:'BA',operatingCarrier:'FR',status:'flown'})], airports, '2025');
  assert.equal(review.airlines, 1);
  assert.deepEqual(review.newAirlineCodes, ['FR']);
});

test('the annual review and the share cards are not part of a first visit', () => {
  const app = readFileSync('src/app.mjs', 'utf8');
  const workspace = readFileSync('src/workspace.mjs', 'utf8');
  // A static import would put both modules in the entry graph the bundle gate charges.
  assert.doesNotMatch(app, /^import\s[^\n]*from\s+'\.\/annual\.mjs';/m);
  assert.doesNotMatch(app, /^import\s[^\n]*from\s+'\.\/share-card\.mjs';/m);
  assert.match(app, /import\('\.\/annual\.mjs'\)/);
  assert.match(app, /import\('\.\/share-card\.mjs'\)/);
  // The page is rendered when the router opens it, never while it is detached.
  assert.match(app, /if\(!page\|\|page\.hidden\)return;/);
  assert.match(workspace, /if\(page==='annual'\)window\.aerionRenderAnnual\?\.\(\);/);
});

test('trip cards are private by default and only represent connected, confirmed legs', () => {
  const assets = {wordmark, colors:tokens.color, english:true};
  const first = make({flightNumber:'UA987',seat:'21F',note:'private note',status:'flown'});
  const back = make({date:'2025-01-03',from:'SFO',to:'PVG',status:'flown'});
  const image = tripCard([first,back],airports,assets);
  assert.match(image,/ESTIMATED DISTANCE/);
  assert.match(image,/ km/);
  assert.doesNotMatch(image,/PVG|SFO|UA987|2025-01|21F|private note|href=/);
  assert.match(tripCard([first,back],airports,{...assets,includeAirports:true}),/PVG/);
  assert.match(tripCard([first],new Map(),assets),/Distance unavailable/);
  assert.throws(()=>tripCard([first,first],airports,assets));
  assert.throws(()=>tripCard([first,{...back,experience:'disputed'}],airports,assets));
  assert.throws(()=>tripCard([make({status:'scheduled'})],airports,assets));
  assert.throws(()=>tripCard([],airports,assets));
});
