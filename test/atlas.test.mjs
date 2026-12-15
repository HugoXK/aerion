import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  LAYERS,
  PRESETS,
  buildAtlas,
  cameraViewBox,
  layerFor,
  normalizeCamera,
  panCamera,
  pathForSegments,
  zoomCamera,
} from '../src/atlas.mjs';
import { arc } from '../src/core.mjs';

const airports = new Map(JSON.parse(readFileSync('data/airports.json')).map(row => [row[0], row]));
const flight = (overrides = {}) => ({
  date: '2025-01-01',
  from: 'PVG',
  to: 'SFO',
  status: 'flown',
  marketingCarrier: 'MU',
  flightNumber: 'MU1',
  aircraftActual: 'B789',
  ...overrides,
});

test('layers carry a label, a line marker and a status mapping', () => {
  assert.deepEqual(LAYERS.map(layer => layer.id), ['flown', 'planned', 'historical', 'unknown']);
  for (const layer of LAYERS) {
    assert.ok(layer.label);
    assert.ok(layer.marker);
    assert.ok(layer.statuses.length);
  }
  assert.equal(layerFor('flown'), 'flown');
  assert.equal(layerFor('diverted'), 'flown');
  assert.equal(layerFor('scheduled'), 'planned');
  assert.equal(layerFor('cancelled'), 'historical');
  assert.equal(layerFor('unknown'), 'unknown');
  assert.equal(layerFor('not-a-status'), 'unknown');
});

test('routes group both directions and take the highest-priority layer', () => {
  const rows = [
    flight({ date: '2025-01-01', status: 'scheduled', from: 'SFO', to: 'PVG' }),
    flight({ date: '2024-01-01', status: 'flown' }),
  ];
  const view = buildAtlas(rows, airports, { layers: ['flown', 'planned'] });
  assert.equal(view.routes.length, 1);
  const route = view.routes[0];
  assert.equal(route.id, 'PVG-SFO');
  assert.equal(route.layer, 'flown');
  assert.equal(route.flights.length, 2);
  assert.deepEqual(route.statuses.sort(), ['flown', 'scheduled']);
  assert.equal(view.pathGroups.length, 1);
  assert.equal(view.pathGroups[0].layer, 'flown');
});

test('layer filters remove routes and the selected route is exposed', () => {
  const rows = [flight({ status: 'scheduled', to: 'HND' }), flight({ to: 'SFO' })];
  const planned = buildAtlas(rows, airports, { layers: ['planned'] });
  assert.equal(planned.routes.length, 1);
  assert.equal(planned.routes[0].id, 'HND-PVG');
  const selected = buildAtlas(rows, airports, { layers: ['flown', 'planned'], selectedRoute: 'PVG-SFO' });
  assert.equal(selected.selected.id, 'PVG-SFO');
  assert.equal(buildAtlas([], airports).empty, true);
});

test('a dateline-crossing route is split without a wrap segment', () => {
  const view = buildAtlas([flight({ from: 'PVG', to: 'LAX' })], airports);
  const route = view.routes[0];
  assert.ok(route.segments.length >= 2, 'PVG-LAX should cross the antimeridian');
  assert.ok((route.d.match(/M/g) || []).length >= 2);
  for (const segment of route.segments) {
    for (let i = 1; i < segment.length; i++) {
      assert.ok(Math.abs(segment[i][0] - segment[i - 1][0]) <= 180.0001, 'segment must not jump the full width');
    }
  }
  const direct = pathForSegments(arc(airports.get('PVG'), airports.get('LAX'), 8));
  assert.equal((direct.match(/M/g) || []).length, route.segments.length);
});

test('camera zoom and pan stay inside the world and restore deterministically', () => {
  const zoomed = zoomCamera(PRESETS.world, 0.5);
  assert.equal(zoomed.w, 500);
  assert.equal(zoomed.h, 250);
  assert.equal(zoomCamera(zoomed, 0.01).w, 30);
  const panned = panCamera(PRESETS.world, -9999, 9999);
  assert.equal(panned.x, 0);
  assert.equal(panned.y, 0);
  const restored = normalizeCamera(JSON.parse(JSON.stringify(zoomed)));
  assert.deepEqual(restored, zoomed);
  assert.equal(cameraViewBox(PRESETS.world), '0 0 1000 500');
  assert.equal(normalizeCamera({ x: 9999, y: -5, w: 400, h: 200 }).x, 600);
});

test('nearby airports cluster while isolated ones stay single points', () => {
  const view = buildAtlas([flight({ from: 'PVG', to: 'SZX' })], airports, { clusterCells: 1000 });
  assert.equal(view.clusters.length, 1);
  assert.equal(view.clusters[0].count, 2);
  assert.deepEqual(view.clusters[0].codes.sort(), ['PVG', 'SZX']);
  const far = buildAtlas([flight({ from: 'PVG', to: 'SFO' })], airports, { clusterCells: 7 });
  assert.equal(far.clusters.length, 2);
  assert.ok(far.clusters.every(cluster => cluster.count === 1));
});

test('5k routes build inside the recorded budget and collapse into one path per layer', () => {
  const codes = [...airports.keys()].slice(0, 5000);
  const rows = codes.map((code, index) => flight({
    from: code,
    to: codes[(index + 1) % codes.length],
    date: `2025-${String((index % 12) + 1).padStart(2, '0')}-01`,
    status: ['flown', 'scheduled', 'cancelled', 'unknown'][index % 4],
  }));
  const started = performance.now();
  const view = buildAtlas(rows, airports);
  const elapsed = performance.now() - started;
  assert.ok(view.routes.length >= 4000, `expected many routes, got ${view.routes.length}`);
  assert.ok(view.segments >= view.routes.length);
  assert.ok(view.pathGroups.length <= LAYERS.length);
  assert.ok(elapsed < 1500, `5k build took ${elapsed.toFixed(0)}ms; budget is 1500ms`);
});

test('airport labels prioritise frequent stops, avoid collisions and skip clusters', async () => {
  const { airportLabels } = await import('../src/atlas.mjs');
  const point = (code,x,count=1,airportCount=1) => ({codes:[code],x,y:40,count,airportCount,radius:4});
  const clusters = [point('BBB',100),point('AAA',100,1,5),point('CCC',998),point('DDD',160,2)];
  const labels = airportLabels({camera:{x:0,y:0,w:1000,h:500},clusters});
  assert.equal(labels[0].code,'AAA');
  assert.ok(!labels.some(p=>p.code==='DDD'));
  assert.ok(labels.every(p=>p.x>=14 && p.x<=986));
  for(const a of labels)for(const b of labels)if(a!==b)assert.ok(Math.abs(a.x-b.x)>=28 || Math.abs(a.y-b.y)>=14);
});
