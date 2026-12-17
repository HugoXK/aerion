import test from 'node:test';
import assert from 'node:assert/strict';
import { ArchiveController } from '../src/next/controller.mjs';
import { ResearchController } from '../src/next/research.mjs';
import { sceneFor, camera, moveCamera, Scope } from '../src/next/experience.mjs';
import { project } from '../src/next/globe.mjs';
const wait = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};
function fixture() {
  let state = { flights: [], changeSets: [] },
    writes = 0,
    allowed = true,
    fail = false;
  const repository = {
    load: async () => structuredClone(state),
    saveLocked: async (s) => {
      writes++;
      if (fail) throw Error('409');
      state = structuredClone(s);
      return structuredClone(state);
    },
  };
  const domain = {
    parse: (text) => ({ segments: [text] }),
    plan: (s, p) => p,
    choose: (p, i, k, v) => {
      p.segments[i] = v;
      return true;
    },
    file: (s, p) => ({
      state: { ...s, changeSets: [{ id: 'x', segments: p.segments }] },
      outcome: 'proposed',
    }),
    decide: (s, id, action) => ({
      state: { ...s, changeSets: [], flights: action === 'approve' ? [{ id: 'flight' }] : [] },
      outcome: action,
    }),
    setItem: (s, id, i, status) => ({ state: { ...s, changeSets: [{ id, status }] }, outcome: status }),
    finalize: (_, s) => s,
  };
  const c = new ArchiveController({ repository, domain, canWrite: () => allowed });
  return {
    c,
    domain,
    repository,
    get writes() {
      return writes;
    },
    deny: () => (allowed = false),
    fail: () => (fail = true),
  };
}
test('preview never writes; file only proposes; approval commits once', async () => {
  const f = fixture();
  await f.c.load();
  await f.c.parse('test');
  assert.equal(f.writes, 0);
  await f.c.file(f.c.epoch);
  assert.equal(f.c.state.flights.length, 0);
  assert.equal(f.writes, 1);
  await f.c.decide('x', 'approve', f.c.epoch);
  assert.equal(f.writes, 2);
  assert.equal(f.c.state.flights.length, 1);
});
test('viewer cannot parse, approve, or write', async () => {
  const f = fixture();
  await f.c.load();
  f.deny();
  await assert.rejects(f.c.parse('x'), /Read-only/);
  await assert.rejects(f.c.decide('x', 'approve', f.c.epoch), /Read-only/);
  assert.equal(f.writes, 0);
});
test('stale approval fails after archive epoch changes', async () => {
  const f = fixture();
  await f.c.load();
  const epoch = f.c.epoch;
  await f.c.load();
  await assert.rejects(f.c.decide('x', 'approve', epoch), /changed/);
  assert.equal(f.writes, 0);
});
test('ambiguous save invalidates archive; no automatic retry', async () => {
  const f = fixture();
  await f.c.load();
  await f.c.parse('test');
  f.fail();
  await assert.rejects(f.c.file(f.c.epoch), /not confirmed/);
  assert.equal(f.c.state, null);
  assert.equal(f.c.preview, null);
  assert.equal(f.writes, 1);
});
test('sign-out during load discards returned archive', async () => {
  const f = fixture(),
    g = wait();
  f.repository.load = () => g.promise;
  const p = f.c.load();
  f.c.invalidate();
  g.resolve({ flights: [{ id: 'private' }] });
  await assert.rejects(p, /Session changed/);
  assert.equal(f.c.state, null);
});
test('sign-out during mutation discards late acknowledgement', async () => {
  const f = fixture();
  await f.c.load();
  await f.c.parse('test');
  const g = wait();
  f.repository.saveLocked = () => g.promise;
  const p = f.c.file(f.c.epoch);
  await Promise.resolve();
  f.c.invalidate();
  g.resolve({ flights: [{ id: 'private' }] });
  await assert.rejects(p, /Session changed/);
  assert.equal(f.c.state, null);
});
test('text edit invalidates pending parse', async () => {
  const f = fixture(),
    g = wait();
  await f.c.load();
  f.domain.parse = () => g.promise;
  const p = f.c.parse('old');
  f.c.clearPreview();
  g.resolve({ segments: ['old'] });
  await assert.rejects(p, /changed/);
  assert.equal(f.c.preview, null);
});
test('concurrent archive writes are refused', async () => {
  const f = fixture();
  await f.c.load();
  await f.c.parse('test');
  const g = wait();
  f.repository.saveLocked = () => g.promise;
  const p = f.c.file(f.c.epoch);
  await assert.rejects(f.c.decide('x', 'approve', f.c.epoch), /progress/);
  g.resolve({ flights: [], changeSets: [] });
  await p;
});
test('research shows reviewed plan before submit and consumes it once', async () => {
  const calls = [];
  const c = new ResearchController(
    async (path, body) => {
      calls.push([path, body]);
      return path === 'research/draft'
        ? {
            source: 'deterministic',
            draft: { origins: ['HGH'], destination: ['HKG'], maxKm: 5000, unresolvedEntities: [] },
          }
        : { id: 'run' };
    },
    () => true,
  );
  await assert.rejects(c.submit(), /Review/);
  await c.preview({ title: 'research', origins: ['HGH'], maxKm: 3000 });
  assert.equal(calls.length, 1);
  await c.submit();
  assert.equal(calls[1][1].maxKm, 5000);
  await assert.rejects(c.submit(), /Review/);
});
test('unresolved entity blocks research submission', async () => {
  const c = new ResearchController(
    async () => ({ draft: { origins: ['HGH'], unresolvedEntities: ['x'] } }),
    () => true,
  );
  await c.preview({ title: 'x' });
  await assert.rejects(c.submit(), /Unresolved/);
});
test('scene clock boundaries and camera wrap', () => {
  const d = (h) => new Date(2026, 0, 1, h);
  assert.equal(sceneFor(d(5)), 'dusk');
  assert.equal(sceneFor(d(7)), 'day');
  assert.equal(sceneFor(d(17)), 'dusk');
  assert.equal(sceneFor(d(19)), 'night');
  assert.equal(sceneFor(d(10), 'night'), 'night');
  assert.equal(moveCamera(camera({ lon: 179 }), 3, 0).lon, -178);
  assert.equal(camera({ lat: 120, zoom: 9 }).lat, 85);
});
test('orthographic projection and lifecycle', () => {
  const p = project(110, 24, camera());
  assert.ok(Math.abs(p[0]) < 1e-9 && Math.abs(p[1]) < 1e-9 && p[2] > 0.99);
  const s = new Scope();
  let count = 0;
  s.add(() => count++);
  s.close();
  s.close();
  assert.equal(count, 1);
  assert.equal(s.signal.aborted, true);
});

import { journeyCamera } from '../src/next/earth.mjs';
import { readFileSync } from 'node:fs';
test('camera follows upcoming departure then last confirmed arrival and skips missing locations', () => {
  const airports = new Map(JSON.parse(readFileSync('data/airports.json')).map((row) => [row[0], row]));
  const booked = { date: '2025-03-01', from: 'PVG', to: 'PEK', status: 'scheduled' };
  const past = { ...booked, date: '2024-03-01', status: 'flown' };
  const focus = (rows, day) => journeyCamera(rows, airports, day, (r) => r === past);
  assert.equal(focus([past, booked], '2025-03-01').code, 'PVG');
  assert.equal(focus([past, booked], '2025-03-02').code, 'PEK');
  assert.equal(focus([{ ...booked, from: 'ZZZ' }], '2025-03-01'), null);
  assert.equal(focus([], '2025-03-01'), null);
});
