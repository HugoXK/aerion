import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import {
  airportAliasMap,
  airportAliases,
  airportSuggestionRows,
  airlineSuggestionRows,
  aircraftSuggestionRows,
  ensureAirportAliases,
  resetAirportAliases,
} from '../src/domain/suggestions.mjs';
import { SUGGESTION_LIMIT, createSuggestionIndex } from '../src/shell/entity-combobox.mjs';

const html = await readFile('test/fixtures/retired/workspace.html.txt', 'utf8');
const app = await readFile('src/app.mjs', 'utf8');
const explore = await readFile('src/explore.mjs', 'utf8');
const worker = await readFile('src/sw.js', 'utf8');
const airportTable = JSON.parse(await readFile('data/airports.json', 'utf8'));
const airports = new Map(airportTable.map(row => [row[0], row]));

test('no form materialises an entity list as a native datalist', () => {
  assert.doesNotMatch(html, /<datalist/i);
  assert.doesNotMatch(html, /\slist="/);
  assert.equal((html.match(/data-entity="airport"/g) || []).length, 3);
  assert.equal((html.match(/data-entity="airline"/g) || []).length, 3);
  assert.equal((html.match(/data-entity="aircraft"/g) || []).length, 3);
  assert.equal((html.match(/data-entity="wish"/g) || []).length, 1);
  assert.match(app, /attachEntityCombobox/);
  assert.doesNotMatch(app, /fillEntities|airport-list|wish-code-list/);
  assert.match(explore, /attachEntityCombobox/);
  assert.doesNotMatch(explore, /fillWishCodes|wish-code-list/);
  assert.match(worker, /'\.\/domain\/suggestions\.mjs'/);
  assert.match(worker, /'\.\/shell\/entity-combobox\.mjs'/);
});

test('airport aliases ignore shared-code reference rows and merge Chinese names and ICAO', () => {
  const map = airportAliasMap([
    ['PVG', 'ZSPD', '上海浦东国际机场', 'Shanghai Pudong International Airport', 0],
    ['SVD', 'TVSA', '雅蓋國際機場', 'Argyle International Airport', 0],
    ['SVD', 'TVSV', '聖文森', 'E. T. Joshua Airport', 1],
  ]);
  assert.equal(map.get('PVG').icao, 'ZSPD');
  assert.equal(map.get('PVG').zh, '上海浦东国际机场');
  assert.equal(map.has('SVD'), false, 'a shared IATA code is not an alias for one airport');
});

test('airport suggestions rank code, ICAO, Chinese name and English name within the cap', () => {
  const aliases = airportAliasMap([['PVG', 'ZSPD', '上海浦东国际机场', 'Shanghai Pudong International Airport', 0]]);
  const rows = airportSuggestionRows(airports, aliases);
  assert.equal(rows.length, airportTable.length);
  const index = createSuggestionIndex(rows);
  assert.equal(index.size, airportTable.length);
  assert.equal(index.search('PVG')[0].code, 'PVG');
  assert.equal(index.search('ZSPD')[0].code, 'PVG');
  assert.equal(index.search('浦东')[0].code, 'PVG');
  assert.equal(index.search('shanghai')[0].code, 'SHA');
  assert.ok(index.search('shanghai').some(row => row.code === 'PVG'));
  assert.equal(index.search('', SUGGESTION_LIMIT).length, SUGGESTION_LIMIT);
  assert.ok(index.search('', SUGGESTION_LIMIT).every(row => row.rank === 0), 'empty query starts with large airports');
  assert.ok(index.search('a', SUGGESTION_LIMIT).length <= SUGGESTION_LIMIT);
  assert.ok(index.search('a', 5).length <= 5);
  assert.equal(index.search('not-an-airport-anywhere').length, 0);
  assert.equal(index.hasExactCode('PVG'), true);
  assert.equal(index.hasExactCode('ZSPD'), false, 'an alias is a suggestion, not a canonical code');
});

test('airline and aircraft suggestions expose codes, names and aliases', () => {
  const airlines = createSuggestionIndex(airlineSuggestionRows([
    { code: 'CX', name: 'Cathay Pacific', icao: 'CPA', country: 'Hong Kong', tier: 'core' },
    { code: 'MU', name: 'China Eastern Airlines', icao: 'CES', country: 'China', tier: 'core' },
  ]));
  assert.equal(airlines.search('CX')[0].code, 'CX');
  assert.equal(airlines.search('CPA')[0].code, 'CX');
  assert.equal(airlines.search('cathay')[0].code, 'CX');
  assert.equal(airlines.search('hong kong')[0].code, 'CX');

  const aircraft = createSuggestionIndex(aircraftSuggestionRows([
    { code: 'B789', name: '787-9', manufacturer: 'Boeing', family: '787', iata: '789', aliases: ['789'], tier: 'core' },
    { code: 'A359', name: 'A350-900', manufacturer: 'Airbus', family: 'A350', iata: '359', aliases: ['359'], tier: 'core' },
  ]));
  assert.equal(aircraft.search('B789')[0].code, 'B789');
  assert.equal(aircraft.search('789')[0].code, 'B789');
  assert.equal(aircraft.search('airbus 350')[0].code, 'A359');
});

test('suggestion folding ignores case, repeated spaces and diacritics', () => {
  const index = createSuggestionIndex([{ code: 'ZRH', name: 'Zürich Airport', aliases: ['Zurich'] }]);
  assert.equal(index.search('  ZURICH  ')[0].code, 'ZRH');
  assert.equal(index.search('zurich')[0].code, 'ZRH');
});

test('airport aliases load once, on demand, and fall back to the airport table on failure', async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({
      airports: [['PVG', 'ZSPD', '上海浦东国际机场', 'Shanghai Pudong International Airport', 0]],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    resetAirportAliases();
    const first = await ensureAirportAliases();
    const second = await ensureAirportAliases();
    assert.equal(first.state, 'ready');
    assert.equal(second.state, 'ready');
    assert.equal(calls, 1);
    assert.equal(airportAliases().get('PVG').icao, 'ZSPD');
  } finally {
    globalThis.fetch = original;
    resetAirportAliases();
  }

  globalThis.fetch = async () => { throw new Error('offline'); };
  try {
    resetAirportAliases();
    const failed = await ensureAirportAliases();
    assert.equal(failed.state, 'error');
    assert.equal(airportAliases().size, 0);
    const rows = createSuggestionIndex(airportSuggestionRows(airports, airportAliases()));
    assert.equal(rows.search('PVG')[0].code, 'PVG', 'the bundled airport table still answers');
  } finally {
    globalThis.fetch = original;
    resetAirportAliases();
  }
});
