import test from 'node:test';
import assert from 'node:assert/strict';
import {
  exhibitHistory,
  exhibitIdentifiers,
  exhibitReferences,
} from '../src/next/exhibit-detail.mjs';

const en = (zh, value) => value;

test('exhibit history uses actual equipment, not the original booking, for confirmed legs', () => {
  const booking = { status: 'scheduled', aircraftPlanned: '789' };
  const swap = { ...booking, status: 'flown', aircraftActual: 'A359' };
  const legs = [booking, swap, { ...booking, status: 'flown' }];
  assert.deepEqual(exhibitHistory('aircraft', ['B789'], legs), [{ f: booking, confirmed: false, role: '' }]);
  assert.equal(exhibitHistory('aircraft', ['A359'], legs)[0].f, swap);
});

test('exhibit history resolves aliases, labels inferred carriers and does not duplicate a leg', () => {
  const f = { marketingCarrier: 'MU', operatingCarrier: 'CZ', experience: 'evidenced', from: 'PVG', to: 'PVG' };
  assert.equal(exhibitHistory('airline', ['MU'], [f])[0].role, 'marketing');
  assert.equal(exhibitHistory('airline', ['CZ'], [f])[0].role, 'operator');
  assert.equal(exhibitHistory('airline', ['CES'], [{ ...f, operatingCarrier: '' }])[0].role, 'assumed');
  assert.equal(exhibitHistory('airport', ['PVG'], [f]).length, 1);
  assert.equal(exhibitHistory('airline', [], [f]).length, 0);
});

test('exhibit identifiers keep Q ids, shared codes and catalogue codes distinguishable', () => {
  const airline = {
    id: 'Q291796',
    iata: ['MU'],
    icao: ['CES'],
    countries: [{ label: "People's Republic of China" }],
    aliases: { en: ['China Eastern'], zh: ['东航'] },
  };
  const rows = exhibitIdentifiers('airline', {
    id: 'Q291796', entity: airline, carrier: { code: 'MU', icao: 'CES', btsCode: '07Q' }, say: en,
  });
  const byLabel = (label) => rows.filter((row) => row.label === label).map((row) => row.value);
  assert.deepEqual(byLabel('Q-id'), ['Q291796']);
  assert.deepEqual(byLabel('IATA'), ['MU']);
  assert.deepEqual(byLabel('ICAO'), ['CES']);
  assert.deepEqual(byLabel('BTS code'), ['07Q']);
  assert.match(byLabel('Aliases')[0], /China Eastern/);
  assert.match(byLabel('Aliases')[0], /东航/);
  assert.equal(byLabel('Catalogue code').length, 0, 'a shared library code does not invent a second catalogue code');

  const privateType = exhibitIdentifiers('aircraft', {
    id: 'Q15623412',
    entity: {
      id: 'Q15623412', designator: null, designatorState: 'ambiguous', designators: ['B732', 'VC96'],
      makers: ['Boeing'], names: { en: 'Boeing 737-200' },
    },
    say: en,
  });
  assert.equal(privateType.find((row) => row.label === 'Designator').value, 'Not published: candidate designators are shared by more than one type');
  assert.equal(privateType.find((row) => row.label === 'Candidate designators').value, 'B732 · VC96');
  assert.equal(privateType.find((row) => row.label === 'Q-id').value, 'Q15623412');

  const airport = exhibitIdentifiers('airport', { id: 'PVG', airport: ['PVG', 'Shanghai Pudong', 31.1434, 121.805, 'CN'], say: en });
  assert.equal(airport.find((row) => row.label === 'Code').value, 'PVG');
  assert.equal(airport.find((row) => row.label === 'Country').value, 'CN');
  assert.equal(airport.find((row) => row.label === 'Coordinates').value, '31.143, 121.805');
});

test('exhibit references attribute library, registry, evidence and missing artwork safely', () => {
  const library = exhibitReferences('aircraft', {
    id: 'Q92162002',
    entity: { id: 'Q92162002' },
    asset: { state: 'ready', attribution: 'Airbus', licence: 'CC BY 4.0', source: 'https://example.org/a359' },
    library: { sourceUrl: 'https://example.org/library', licence: 'CC0-1.0', retrievedAt: '2026-12-15', rule: 'v1' },
    registry: { freshness: { date: '2026-09' }, sources: [{ id: 'bts-t100-intl', version: '2026-09' }] },
    type: { code: 'A359', evidence: { datasetId: 'bts-t100-intl', datasetVersion: '2026-09', departures: 120, seats: 36000, averageSeats: 300, months: 12, firstMonth: '2025-10', lastMonth: '2026-09' } },
    say: en,
  });
  const find = (label) => library.find((row) => row.label === label);
  assert.equal(find('Source').href, 'https://example.org/library');
  assert.equal(find('Licence').value, 'CC0-1.0');
  assert.equal(find('Retrieved').value, '2026-12-15');
  assert.equal(find('Wikidata').href, 'https://www.wikidata.org/wiki/Q92162002');
  assert.match(find('Asset credit').value, /Airbus · CC BY 4.0/);
  assert.equal(find('Asset credit').href, 'https://example.org/a359');
  assert.equal(find('Data cutoff').value, '2026-09');
  assert.match(find('Observation evidence').value, /bts-t100-intl 2026-09/);
  assert.match(find('Observation evidence').value, /2025-10–2026-09/);

  const missing = exhibitReferences('airline', {
    id: 'ZZ',
    asset: { state: 'pending', reason: 'missing' },
    say: en,
  });
  assert.equal(missing.find((row) => row.label === 'Artwork').value, 'Missing artwork: the entry is not in the asset pack');
  const unsafe = exhibitReferences('airline', {
    id: 'Q1', entity: { id: 'Q1' },
    library: { sourceUrl: 'javascript:alert(1)', licence: 'CC0-1.0', retrievedAt: '2026-12-15', rule: 'v1' },
    say: en,
  });
  assert.equal(unsafe.find((row) => row.label === 'Source').href, undefined, 'only http(s) references become links');
  const noCode = exhibitReferences('aircraft', { id: 'Q15623412', asset: null, say: en });
  assert.match(noCode.find((row) => row.label === 'Artwork').value, /no individually addressable code/);
});
