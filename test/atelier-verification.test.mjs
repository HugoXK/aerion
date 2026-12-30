import test from 'node:test';
import assert from 'node:assert/strict';
import { blank, flight } from '../src/core.mjs';
import { buildWorkbench } from '../src/verification-workbench.mjs';
import { readReports, compatible } from '../src/next/verification.mjs';
import { ArchiveController } from '../src/next/controller.mjs';
import { createDomain } from '../src/next/production-domain.mjs';

const airports = new Map([['PVG', []], ['HKG', []]]);
const state = { ...blank(), flights: ['CX123', 'CX456'].map(flightNumber => flight({
  date: '2025-01-01', from: 'PVG', to: 'HKG', flightNumber, status: 'unknown',
}, airports)) };
const report = (index = 0) => {
  const leg = state.flights[index], id = 'art_' + index;
  return {
    version: 1, outcome: 'partial', subject: { kind: 'leg', id: leg.id },
    stated: { flightNumber: leg.flightNumber, date: leg.date, origin: leg.from, destination: leg.to },
    artifacts: [{ id, kind: 'text', origin: 'file:ticket', receivedAt: '2025-01-02T00:00:00.000Z' }],
    assertions: [{ id: 'asr_' + index, subject: leg.id, field: 'actual_type', value: 'B789',
      verdict: 'historical', evidenceIds: [id] }],
    proposals: [{ field: 'aircraftActual', to: 'B789', writable: true, evidenceIds: [id] }],
  };
};
const file = data => new Blob([JSON.stringify(data)]);
const read = (...reports) => readReports(state, reports.map(file));
const fixture = async (writable = true) => {
  const saves = [];
  const archive = new ArchiveController({
    domain: createDomain(airports, {}), canWrite: () => writable,
    repository: { load: async () => state, saveLocked: async next => { saves.push(next); return next; } },
  });
  await archive.load();
  return { archive, saves };
};

test('reports are local, bounded, cancellable and tied to the flight and evidence', async () => {
  const before = JSON.stringify(state);
  const r = report();
  await assert.rejects(readReports(state, [{ size: 2097153, text: () => assert.fail() }]));
  await assert.rejects(readReports(state, Array(21).fill(file(r))));
  await assert.rejects(readReports(state, [file(r)], () => false));
  await assert.rejects(read(r, r));
  for (const change of [
    { subject: { ...r.subject, key: 'different' } },
    { stated: { ...r.stated, date: '2025-01-02' } },
    { stated: { ...r.stated, origin: 'HKG' } },
    { artifacts: [{ ...r.artifacts[0], origin: 'leg:other|application/pdf' }] },
    { assertions: [{ ...r.assertions[0], subject: state.flights[1].id }] },
    { assertions: [{ ...r.assertions[0], evidenceIds: ['missing'] }] },
  ]) await assert.rejects(read({ ...r, ...change }));
  assert.equal(JSON.stringify(state), before);
});

test('accepting matching evidence once persists an audited batch without confirming travel', async () => {
  const { archive, saves } = await fixture();
  const items = buildWorkbench(state, await read(report(), report(1))).items.filter(x => x.field === 'aircraftActual');
  assert.equal(compatible(items), true);
  const epoch = archive.epoch;
  await archive.verify('bulkAccept', items, null, epoch);
  assert.equal(saves.length, 1);
  assert.deepEqual(saves[0].flights.map(f => f.aircraftActual), ['B789', 'B789']);
  assert.equal(saves[0].flights.some(f => f.experience !== 'unconfirmed'), false);
  assert.equal(saves[0].assertions.length, 2);
  assert.equal(saves[0].changeSets[0].status, 'applied');
  await assert.rejects(archive.verify('bulkAccept', items, null, epoch));
  await assert.rejects(archive.verify('bulkAccept', items, null, archive.epoch));
  assert.equal(saves.length, 1);
});

test('conflicts, read-only archives and passenger experience cannot enter a bulk decision', async () => {
  const r = report();
  r.conflicts = [{ field: 'aircraftActual', evidenceIds: ['art_0'], reason: 'Sources disagree' }];
  const items = buildWorkbench(state, await read(r, report(1))).items;
  const { archive, saves } = await fixture();
  for (const field of ['aircraftActual', 'experience']) {
    const group = items.filter(x => x.field === field);
    assert.equal(compatible(group), false);
    await assert.rejects(archive.verify('bulkAccept', group, null, archive.epoch));
  }
  assert.equal(saves.length, 0);
  const viewer = await fixture(false);
  await assert.rejects(viewer.archive.verify('accept', [items[0]], null, viewer.archive.epoch));
  assert.equal(viewer.saves.length, 0);
});

test('registration conflict supports a manual correction through the canonical archive pipeline', async () => {
  const r = report();
  r.conflicts = [{ field: 'registration', evidenceIds: ['art_0'], reason: 'Review registration' }];
  const item = buildWorkbench(state, await read(r), { registration: true }).items.find(x => x.field === 'registration');
  const { archive } = await fixture();
  await archive.verify('edit', [item], 'B-1234', archive.epoch);
  assert.equal(archive.state.flights[0].registration, 'B-1234');
  assert.equal(archive.state.flights[0].status, 'unknown');
  assert.ok(archive.state.audit.some(entry => entry.kind === 'change.edit'));
});

test('a real Python engine report from the offline scripted provider survives native review', async () => {
  const { execFileSync } = await import('node:child_process');
  const [leg, generated] = JSON.parse(execFileSync('python3', ['-c', [
    'import json',
    'from test_verification import LEG, ScriptedProvider, build, run',
    'print(json.dumps([LEG, run(build(ScriptedProvider()))]))',
  ].join('\n')], { cwd: 'server', encoding: 'utf8' }));
  const map = new Map([...airports, ['SFO', []]]);
  const snapshot = { ...blank(), flights: [flight(leg, map)] };
  const reports = await readReports(snapshot, [file(generated)]);
  const items = buildWorkbench(snapshot, reports, { registration: true }).items;
  assert.equal(items.find(i => i.field === 'aircraftActual').suggested, 'B789');
  assert.equal(items.find(i => i.field === 'registration').suggested, 'B-1234');
  const domain = createDomain(map, {});
  const choice = items.find(i => i.field === 'operatingCarrier');
  const decision = await domain.verify(snapshot, 'accept', [choice]);
  const saved = domain.finalize(snapshot, decision.state);
  assert.equal(saved.flights[0].operatingCarrier, 'CA');
  assert.equal(saved.flights[0].aircraftActual, undefined);
  assert.equal(saved.assertions.length, generated.assertions.length);
  assert.equal(saved.artifacts.length, generated.artifacts.length);
});
