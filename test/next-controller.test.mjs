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
async function flightArchive() {
  const { createDomain } = await import('../src/next/production-domain.mjs');
  const { blank } = await import('../src/core.mjs');
  const airports = new Map([['PVG', ['PVG']], ['HKG', ['HKG']]]);
  let saved = blank();
  const archive = new ArchiveController({
    domain: createDomain(airports, {}), canWrite: () => true,
    repository: { load: async () => structuredClone(saved), saveLocked: async next => (saved = structuredClone(next)) },
  });
  await archive.load();
  return archive;
}

const planned = {
  from: 'pvg', to: 'hkg', date: '2025-01-01', departureTime: '23:55', departureZone: 'Asia/Shanghai',
  arrivalDate: '2025-01-02', arrivalTime: '02:25', arrivalZone: 'Asia/Hong_Kong',
  flightNumber: 'CX123', marketingCarrier: 'CX', operatingCarrier: 'CX', status: 'scheduled',
  cabin: 'J', aircraftPlanned: 'A359', seat: '2A', registration: 'TEST', note: 'private',
};

test('native flight lifecycle preserves overnight details and only unlocks actual travel', async () => {
  const { isConfirmed } = await import('../src/core.mjs');
  const c = await flightArchive();
  const { leg } = await c.changeFlight({ action: 'create', fields: { ...planned, experience: 'evidenced' } }, c.epoch);
  assert.equal(isConfirmed(leg), false);
  assert.equal(leg.from, 'PVG');
  const command = { action: 'edit', id: leg.id, revision: leg.revision };
  const before = c.epoch;
  await c.changeFlight({ ...command, fields: { seat: '2A' } }, before);
  assert.equal(c.epoch, before);
  await c.changeFlight({ ...command, fields: { status: 'flown', aircraftActual: 'B789' } }, before);
  await c.load();
  const [actual] = c.state.flights;
  assert.equal(actual.id, leg.id);
  assert.equal(actual.revision, leg.revision + 1);
  assert.equal(isConfirmed(actual), true);
  for (const key of ['arrivalDate', 'arrivalTime', 'departureTime', 'arrivalZone', 'departureZone', 'seat',
    'registration', 'cabin', 'marketingCarrier', 'operatingCarrier', 'aircraftPlanned', 'note'])
    assert.equal(actual[key], planned[key]);
  assert.equal(actual.aircraftActual, 'B789');
  assert.equal(c.state.flights.length, 1);
  await assert.rejects(c.changeFlight({ ...command, action: 'delete' }, c.epoch), /stale_flight/);
  await c.changeFlight({ action: 'delete', id: actual.id, revision: actual.revision }, c.epoch);
  assert.equal(c.state.flights.length, 0);
  assert.deepEqual(c.state.audit.map(row => row.kind), ['ledger.add', 'ledger.update', 'ledger.delete']);
});

test('native flight edits reject duplicates, stale forms, invalid fields and attachment loss', async () => {
  const c = await flightArchive();
  const start = c.epoch;
  const add = fields => c.changeFlight({ action: 'create', fields }, c.epoch);
  const { leg } = await add(planned);
  await assert.rejects(add(planned), /duplicate_flight/);
  await assert.rejects(add({ ...planned, to: 'PVG' }), /differ/);
  await assert.rejects(add({ ...planned, arrivalDate: '2024-12-31' }), /before/);
  const cmd = { action: 'edit', id: leg.id, revision: leg.revision, fields: { seat: '4B' } };
  await assert.rejects(c.changeFlight(cmd, start), /changed/);
  const { leg: other } = await add({ ...planned, flightNumber: 'CX124' });
  await assert.rejects(c.changeFlight({ ...cmd, fields: { flightNumber: other.flightNumber } }, c.epoch), /duplicate/);
  const bound = { ...c.state, artifacts: [{ origin: 'leg:' + leg.id + '|image/png' }] };
  assert.throws(() => c.domain.changeFlight(bound, { ...cmd, action: 'delete' }), /attached_flight/);
  const evidence = { ...leg, experience: 'disputed', occurrence: 'operated' };
  const result = c.domain.changeFlight({ ...c.state, flights: [evidence, other] }, cmd);
  assert.equal(result.leg.experience, 'disputed');
  assert.equal(result.leg.occurrence, 'operated');
  assert.equal(result.state.flights[1], other);
  assert.equal(c.state.flights[0].seat, '2A');
  c.canWrite = () => false;
  await assert.rejects(c.changeFlight(cmd, c.epoch), /Read-only/);
});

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
test('research consumes the draft before the POST and never duplicates it', async () => {
  let posts = 0;
  let release;
  const c = new ResearchController(
    async (path) => {
      if (path === 'research/draft')
        return { source: 'deterministic', draft: { origins: ['HGH'], maxKm: 5000, unresolvedEntities: [] } };
      posts++;
      return new Promise((resolve) => {
        release = () => resolve({ id: 'job-1', status: 'queued' });
      });
    },
    () => true,
  );
  await c.preview({ title: 'brief', origins: ['HGH'], maxKm: 5000 });
  const first = c.submit();
  await assert.rejects(c.submit(), (error) => error.code === 'no-draft');
  assert.equal(posts, 1);
  release();
  assert.equal((await first).id, 'job-1');
  assert.equal(c.draft, null);
});
test('research submit failure keeps the POST consumed and session invalidation drops late responses', async () => {
  let previews = 0;
  let releasePreview;
  let releaseSubmit;
  const calls = [];
  const c = new ResearchController(
    (path) => {
      calls.push(path);
      if (path === 'research/draft') {
        if (previews++ === 0)
          return new Promise((resolve) => {
            releasePreview = () =>
              resolve({ source: 'deterministic', draft: { origins: ['HGH'], maxKm: 5000, unresolvedEntities: [] } });
          });
        return Promise.resolve({
          source: 'deterministic',
          draft: { origins: ['HGH'], maxKm: 5000, unresolvedEntities: [] },
        });
      }
      return new Promise((_, reject) => {
        releaseSubmit = () => reject(Object.assign(Error('network down'), { code: 'network' }));
      });
    },
    () => true,
  );
  const previewing = c.preview({ title: 'brief', origins: ['HGH'], maxKm: 5000 });
  await Promise.resolve();
  c.invalidate();
  releasePreview();
  await assert.rejects(previewing, (error) => error.code === 'session');
  assert.equal(c.draft, null);
  await c.preview({ title: 'brief', origins: ['HGH'], maxKm: 5000 });
  const submit = c.submit();
  await Promise.resolve();
  c.invalidate();
  releaseSubmit();
  await assert.rejects(submit, (error) => error.code === 'session');
  assert.equal(c.draft, null);
  assert.deepEqual(calls, ['research/draft', 'research/draft', 'research']);
});
test('research draft edits supersede a late preview and unknown actions stay unsupported', async () => {
  let release;
  const actions = [];
  const c = new ResearchController(
    async (path, body) => {
      if (path === 'research/draft')
        return new Promise((resolve) => {
          release = () =>
            resolve({ source: 'deterministic', draft: { origins: ['HGH'], maxKm: 5000, unresolvedEntities: [] } });
        });
      actions.push(body.action);
      return { ok: true };
    },
    () => true,
  );
  const previewing = c.preview({ title: 'brief', origins: ['HGH'], maxKm: 5000 });
  await Promise.resolve();
  c.discardDraft();
  release();
  await assert.rejects(previewing, (error) => error.code === 'superseded');
  assert.equal(c.draft, null);
  await assert.rejects(c.action('job-1', 'delete'), (error) => error.code === 'unsupported');
  await assert.rejects(c.action('job-1', 'select'), (error) => error.code === 'invalid-payload');
  await assert.rejects(
    c.action('job-1', 'select', { airport: '../../etc' }),
    (error) => error.code === 'invalid-payload',
  );
  await c.action('job-1', 'cancel');
  await c.action('job-1', 'retry');
  assert.deepEqual(actions, ['cancel', 'retry']);
  c.invalidate();
  assert.equal(c.draft, null);
});
test('prototype-chain research action names reject as unsupported without a request', async () => {
  const requested = [];
  const c = new ResearchController(
    async (path, body) => {
      requested.push([path, body?.action]);
      return { ok: true };
    },
    () => true,
  );
  for (const action of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    await assert.rejects(c.action('job-1', action), (error) => error.code === 'unsupported');
  }
  assert.deepEqual(requested, []);
});
test('prototype-chain payload field names reject as invalid and known fields still send exactly the spec', async () => {
  const sent = [];
  const c = new ResearchController(
    async (path, body) => {
      sent.push(body);
      return { ok: true };
    },
    () => true,
  );
  await assert.rejects(
    c.action('job-1', 'select', { airport: 'LHR', constructor: 'x' }),
    (error) => error.code === 'invalid-payload' && /constructor/.test(error.message),
  );
  await assert.rejects(
    c.action('job-1', 'select', { airport: 'LHR', toString: 'x' }),
    (error) => error.code === 'invalid-payload' && /toString/.test(error.message),
  );
  // JSON.parse keeps __proto__ as an own property; the spread copies it as one.
  const withProto = { airport: 'LHR', ...JSON.parse('{"__proto__":"x"}') };
  await assert.rejects(
    c.action('job-1', 'select', withProto),
    (error) => error.code === 'invalid-payload' && /__proto__/.test(error.message),
  );
  assert.deepEqual(sent, []);
  await c.action('job-1', 'select', { airport: 'JFK' });
  await c.action('job-1', 'cancel', {});
  assert.deepEqual(sent, [{ action: 'select', airport: 'JFK' }, { action: 'cancel' }]);
});
test('research action payloads are validated against the server contract before leaving the client', async () => {
  const sent = [];
  const c = new ResearchController(
    async (path, body) => {
      sent.push([path, body]);
      return { id: 'job-1', status: 'queued' };
    },
    () => true,
  );
  // select: airport required, IATA-like code only.
  await assert.rejects(c.action('job-1', 'select'), (e) => e.code === 'invalid-payload');
  await assert.rejects(
    c.action('job-1', 'select', { airport: 'JFK', extra: 1 }),
    (e) => e.code === 'invalid-payload' && /extra/.test(e.message),
  );
  await c.action('job-1', 'select', { airport: 'JFK' });
  // review: 1–2000 chars after trim.
  await assert.rejects(c.action('job-1', 'review', { review: '   ' }), (e) => e.code === 'invalid-payload');
  await assert.rejects(
    c.action('job-1', 'review', { review: 'x'.repeat(2001) }),
    (e) => e.code === 'invalid-payload',
  );
  await c.action('job-1', 'review', { review: ' confirmed leg ' });
  // evidence: HTTPS url + claim 1–1500.
  await assert.rejects(
    c.action('job-1', 'evidence', { url: 'http://x.example/', claim: 'c' }),
    (e) => e.code === 'invalid-payload',
  );
  await assert.rejects(
    c.action('job-1', 'evidence', { url: 'https://x.example/', claim: 'c'.repeat(1501) }),
    (e) => e.code === 'invalid-payload',
  );
  await c.action('job-1', 'evidence', { url: 'https://x.example/a', claim: 'claim' });
  // schedule: boolean enabled + integer interval 60–86400 when present.
  await assert.rejects(c.action('job-1', 'schedule', { enabled: 'yes' }), (e) => e.code === 'invalid-payload');
  await assert.rejects(
    c.action('job-1', 'schedule', { enabled: true, intervalSeconds: 30 }),
    (e) => e.code === 'invalid-payload',
  );
  await assert.rejects(
    c.action('job-1', 'schedule', { enabled: true, intervalSeconds: 86401 }),
    (e) => e.code === 'invalid-payload',
  );
  await c.action('job-1', 'schedule', { enabled: false });
  await c.action('job-1', 'schedule', { enabled: true, intervalSeconds: 86400 });
  // The UI's 每周 option is 604800; the client cap keeps it unreachable, so
  // scheduling it must reject with the typed code and never send.
  await assert.rejects(
    c.action('job-1', 'schedule', { enabled: true, intervalSeconds: 604800 }),
    (e) => e.code === 'invalid-payload',
  );
  assert.equal(sent.length, 5);
  // cancel/retry stay in the allowlist with no payload.
  await c.action('job-1', 'cancel', {});
  await c.action('job-1', 'retry', {});
  assert.deepEqual(sent, [
    ['research/job-1', { action: 'select', airport: 'JFK' }],
    ['research/job-1', { action: 'review', review: ' confirmed leg ' }],
    ['research/job-1', { action: 'evidence', url: 'https://x.example/a', claim: 'claim' }],
    ['research/job-1', { action: 'schedule', enabled: false }],
    ['research/job-1', { action: 'schedule', enabled: true, intervalSeconds: 86400 }],
    ['research/job-1', { action: 'cancel' }],
    ['research/job-1', { action: 'retry' }],
  ]);
});
test('research actions refuse read-only users, invalid ids, and busy overlap; a session change drops the late write', async () => {
  const sent = [];
  let allowWrite = true;
  let release;
  const api = async (path, body) => {
    sent.push(body.action);
    return new Promise((resolve) => {
      release = () => resolve({ id: 'job-1', status: 'ready' });
    });
  };
  const c = new ResearchController(api, () => allowWrite);
  await assert.rejects(c.action('', 'cancel'), (e) => e.code === 'invalid-payload');
  allowWrite = false;
  await assert.rejects(
    c.action('job-1', 'select', { airport: 'JFK' }),
    (e) => e.code === 'read-only' && sent.length === 0,
  );
  allowWrite = true;
  // Busy lock: one action at a time.
  const busy = new ResearchController(api, () => true);
  const first = busy.action('job-1', 'select', { airport: 'JFK' });
  await Promise.resolve();
  await assert.rejects(busy.action('job-1', 'cancel'), (e) => e.code === 'busy');
  release();
  await first;
  // Session invalidation mid-flight drops the late response.
  const sessionChange = new ResearchController(api, () => true);
  const inFlight = sessionChange.action('job-1', 'cancel');
  await Promise.resolve();
  sessionChange.invalidate();
  release();
  await assert.rejects(inFlight, (e) => e.code === 'session');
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

test('a superseded selection cannot publish its parse or file a replacement at the same epoch', async () => {
  const f = fixture();
  await f.c.load();
  const old = await f.c.parse('old');
  const fresh = await f.c.parse('fresh');
  await assert.rejects(f.c.file(old.epoch, old), /expired/);
  const g = wait();
  f.domain.parse = () => g.promise;
  let active = true;
  const late = f.c.parse('late', () => active);
  active = false;
  g.resolve({ segments: ['late'] });
  await assert.rejects(late, /changed/);
  assert.equal(f.c.preview, fresh);
  assert.equal(f.writes, 0);
});

test('native wishes use production validation, stale-write guards and the same archive audit', async () => {
  const { createDomain } = await import('../src/next/production-domain.mjs');
  const { blank } = await import('../src/core.mjs');
  const { wishState } = await import('../src/domain/wishes.mjs');
  let state = blank(), allowed = true, writes = 0;
  const archive = new ArchiveController({
    repository: {
      load: async () => structuredClone(state),
      saveLocked: async next => { writes++; state = structuredClone(next); return state; },
    },
    domain: createDomain(new Map(), {}),
    canWrite: () => allowed,
  });
  await archive.load();
  const start = archive.epoch;
  await archive.addWish({ kind: 'airport', code: ' hkg ', note: 'private note' }, start);
  const [item] = state.wishes;
  assert.equal(item.code, 'HKG');
  assert.equal(wishState(item, state.flights).state, 'open');
  assert.equal(state.flights.length, 0);
  assert.ok(!JSON.stringify(state.audit).includes('private note'));
  await archive.addWish({ kind: 'airport', code: 'hkg' }, archive.epoch);
  await assert.rejects(archive.removeWish(item.id, start), /changed/);
  allowed = false;
  await assert.rejects(archive.removeWish(item.id, archive.epoch), /Read-only/);
  await assert.rejects(archive.addWish({ kind: 'cabin', code: 'J' }, archive.epoch), /Read-only/);
  assert.equal(writes, 1);
  allowed = true;
  await archive.load();
  assert.equal(archive.state.wishes[0].id, item.id);
  await archive.removeWish(item.id, archive.epoch);
  assert.equal(state.wishes.length, 0);
  assert.equal(writes, 2);
  assert.match(JSON.stringify(state.audit), /wish\.add.*wish\.delete/);
});

test('replan and submit are allow-listed, and the brief of a re-plan is a fixed shape (#230)', async () => {
  const calls = [];
  const c = new ResearchController(
    async (path, body) => {
      calls.push([path, body]);
      return { id: 'job-1' };
    },
    () => true,
  );
  const brief = {
    title: 'KIX within reach',
    origins: ['PVG'],
    maxKm: 6120,
    notes: '',
    targetVariant: null,
    targetAirline: null,
    cabin: null,
  };
  const replan = { candidate: 'KIX', constraint: 'distance', missionRevision: 1, runId: 'run-1', brief };
  await c.action('job-1', 'submit');
  await c.action('job-1', 'replan', replan);
  assert.deepEqual(calls, [
    ['research/job-1', { action: 'submit' }],
    ['research/job-1', { action: 'replan', ...replan }],
  ]);
  // Notes are the one brief field that may be empty or null: a report written
  // without notes carries ''. Both are sent exactly as given, not trimmed.
  for (const notes of [null, '  Aisle seat  ']) {
    await c.action('job-1', 'replan', { ...replan, brief: { ...brief, notes } });
    const sent = calls[calls.length - 1][1].brief;
    assert.equal(sent.notes, notes);
    assert.deepEqual(Object.keys(sent), Object.keys(brief));
  }
  for (const [payload, fragment] of [
    [{ ...replan, preview: true }, /Unknown field preview for replan/],
    [{ ...replan, brief: { ...brief, budget: 1000 } }, /Unknown field brief\.budget for replan/],
    [{ ...replan, brief: { ...brief, notes: { nested: true } } }, /brief\.notes must be a string\./],
    [{ ...replan, brief: { title: 'x' } }, /Missing brief\.origins for replan/],
    [{ ...replan, brief: { ...brief, maxKm: undefined } }, /Missing brief\.maxKm for replan/],
    [{ ...replan, brief: { ...brief, title: '' } }, /Missing brief\.title for replan/],
    [{ ...replan, brief: { ...brief, notes: 'x'.repeat(1001) } }, /brief\.notes is not valid for replan/],
    [{ candidate: 'KIX', constraint: 'distance', missionRevision: 1, runId: 'run-1' }, /Missing brief for replan/],
    [{ ...replan, brief: { ...brief, origins: ['PVG', 'ZZ'] } }, /brief\.origins\[1\] is not valid for replan/],
    [{ ...replan, brief: { ...brief, origins: ['PVG', 'HGH', 'HKG', 'KIX', 'LHR', 'CDG'] } }, /at most 5/],
    [{ ...replan, brief: { ...brief, maxKm: 6120.5 } }, /brief\.maxKm must be an integer/],
    [{ ...replan, brief: { ...brief, title: '   ' } }, /brief\.title is not valid for replan/],
    [{ ...replan, brief: 'Explore' }, /brief must be an object/],
    [{ ...replan, brief: null }, /Missing brief for replan/],
  ]) {
    await assert.rejects(c.action('job-1', 'replan', payload), (error) => error.code === 'invalid-payload' && fragment.test(error.message));
  }
  await assert.rejects(c.action('job-1', 'submit', { brief }), (error) => error.code === 'invalid-payload' && /Unknown field brief for submit/.test(error.message));
  assert.equal(calls.length, 4);
  const viewer = new ResearchController(async () => ({}), () => false);
  await assert.rejects(viewer.action('job-1', 'replan', replan), (error) => error.code === 'read-only');
  await assert.rejects(viewer.action('job-1', 'submit'), (error) => error.code === 'read-only');
});
