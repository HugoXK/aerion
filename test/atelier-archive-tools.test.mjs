import test from 'node:test';
import assert from 'node:assert/strict';
import { blank, flight, restore } from '../src/core.mjs';
import { StateStore } from '../src/storage.mjs';
import { ArchiveWriteBoundary } from '../src/archive-write.mjs';
import { openTable, reviewBackup, previousCopy } from '../src/next/archive-tools.mjs';
import { ArchiveController } from '../src/next/controller.mjs';
import { createDomain } from '../src/next/production-domain.mjs';

const airports = new Map([['PVG', []], ['HKG', []]]);
const bytes = text => new TextEncoder().encode(text);
const csv = 'date,from,to,flightNumber,operatingCarrier,status\n';
const row = '2025-01-01,PVG,HKG,CX123,CX,scheduled';
const original = () => ({ ...blank(), flights: [flight({
  date: '2025-01-01', from: 'PVG', to: 'HKG', flightNumber: 'CX123', operatingCarrier: 'CX', status: 'scheduled',
}, airports)] });

async function fixture(state = blank(), local = true) {
  const records = new Map([['archive', JSON.stringify(state)]]);
  const store = new StateStore({
    getItem: key => records.get(key) ?? null,
    setItem: (key, value) => records.set(key, value),
  }, 'archive', value => restore(value, airports));
  store.exclusive = async fn => fn();
  const boundary = new ArchiveWriteBoundary({ store, capabilities: { edits: true } });
  const archive = new ArchiveController({ repository: boundary, domain: createDomain(airports, {}),
    canWrite: () => true, canRestore: () => local });
  await archive.load();
  return { archive, records, store };
}

test('mixed CSV reports exclusions and files only actionable rows via approval', async () => {
  const { archive, records } = await fixture(original());
  const table = openTable(bytes(csv + [row, row.replace(',CX,', ',MU,'), row.replace('HKG', 'PVG'),
    row.replace('CX123', 'CX456')].join('\n')));
  const report = table.review(archive.state, airports, table.mapping);
  assert.deepEqual(report.rows.map(r => r.outcome), ['duplicate', 'conflict', 'invalid', 'added']);
  assert.equal(report.proposed, 1);
  assert.equal(records.size, 1);
  const filed = await archive.commitFile(report, archive.epoch);
  assert.equal(archive.state.flights.length, 1);
  assert.equal(archive.state.artifacts.length, 1);
  assert.match(archive.state.artifacts[0].contentSha256, /^[a-f0-9]{64}$/);
  assert.equal(archive.state.audit.at(-1).kind, 'change.propose');
  const again = table.review(archive.state, airports, table.mapping);
  const epoch = archive.epoch;
  assert.equal((await archive.commitFile(again, epoch)).outcome, 'duplicate');
  assert.equal(archive.epoch, epoch);
  await archive.decide(filed.changeSet.id, 'approve', archive.epoch);
  assert.equal(archive.state.flights.length, 2);
  assert.equal(archive.state.flights[1].experience, 'unconfirmed');
});

test('column mapping is explicit and a late-page exclusion survives reload', async () => {
  const { archive } = await fixture();
  const text = 'd,a,b,n\n' + Array.from({ length: 25 }, (_, i) => '2025-01-01,PVG,HKG,CX' + i).join('\n');
  const table = openTable(bytes(text));
  assert.throws(() => table.review(archive.state, airports, table.mapping), /mapping/);
  assert.throws(() => table.review(archive.state, airports, { date: 'd', from: 'a', to: 'a' }), /mapping/);
  const report = table.review(archive.state, airports, { date: 'd', from: 'a', to: 'b', flightNumber: 'n' });
  assert.equal(report.pendingUnknown, 25);
  const { changeSet } = await archive.commitFile(report, archive.epoch);
  await archive.setItem(changeSet.id, 21, 'rejected', archive.epoch);
  await archive.load();
  await archive.decide(changeSet.id, 'approve', archive.epoch);
  assert.equal(archive.state.flights.length, 24);
  assert.ok(!archive.state.flights.some(f => f.flightNumber === 'CX21'));
});

test('browser JSON restore preserves identity and audit, and saves a recoverable previous version', async () => {
  const { archive, records } = await fixture(original());
  const previous = records.get('archive');
  const incoming = original();
  incoming.audit.push({ kind: 'ledger.add', ref: incoming.flights[0].id, at: '2025-01-01T00:00:00.000Z' });
  const report = reviewBackup(archive.state, airports, bytes(JSON.stringify(incoming)));
  assert.deepEqual(report.audit, [0, 1]);
  assert.equal(records.get('archive'), previous);
  await archive.commitFile(report, archive.epoch);
  await archive.load();
  assert.deepEqual(archive.state, restore(incoming, airports));
  assert.equal(records.get('archive.previous'), previous);
});

test('invalid files, linked attachments and foreign or expired reviews cannot write', async () => {
  const { archive, records } = await fixture(original(), false);
  const old = records.get('archive');
  const input = bytes(JSON.stringify(blank()));
  const report = reviewBackup(archive.state, airports, input);
  await assert.rejects(archive.commitFile(report, archive.epoch), /local/);
  await assert.rejects(archive.commitFile({ ...report }, archive.epoch), /stale/);
  assert.throws(() => reviewBackup(archive.state, airports, bytes('{}')));
  assert.throws(() => reviewBackup({ ...archive.state, artifacts: [{ origin: 'leg:abc|image/png' }] }, airports, input), /attachments/);
  assert.throws(() => openTable(bytes('a,b\n1')));
  assert.throws(() => openTable(new Uint8Array([255])));
  assert.throws(() => openTable(new Uint8Array(5242881)), /size/);
  const epoch = archive.epoch;
  await archive.load();
  await assert.rejects(archive.commitFile(report, epoch), /changed/);
  await assert.rejects(archive.commitFile(report, archive.epoch), /stale/);
  assert.equal(records.get('archive'), old);
});

test('quota failure or a different tab writing first leaves the persisted archive intact', async () => {
  for (const conflict of [false, true]) {
    const { archive, records, store } = await fixture(original());
    const report = reviewBackup(archive.state, airports, bytes(JSON.stringify(blank())));
    if (conflict) records.set('archive', JSON.stringify(original()));
    else store.storage.setItem = () => { throw new Error('quota'); };
    const previous = records.get('archive');
    await assert.rejects(archive.commitFile(report, archive.epoch), /Save not confirmed/);
    assert.equal(records.get('archive'), previous);
    assert.equal(archive.state, null);
  }
});

test('a later CSV row enriches a new leg across duplicate filing, reload and approval', async () => {
  const { archive } = await fixture();
  const table = openTable(bytes('date,from,to,flightNumber,seat\n2025-01-01,PVG,HKG,CX123,\n2025-01-01,PVG,HKG,CX123,2A'));
  const file = () => archive.commitFile(table.review(archive.state, airports, table.mapping), archive.epoch);
  const result = await file();
  assert.equal((await file()).outcome, 'duplicate');
  await archive.load();
  const decision = await archive.decide(result.changeSet.id, 'approve', archive.epoch);
  assert.equal(decision.outcome, 'applied');
  assert.equal(archive.state.flights.length, 1);
  assert.equal(archive.state.flights[0].seat, '2A');
});

test('previous browser copy is scoped, compared and restored only after explicit commit', async () => {
  const { archive, records, store } = await fixture(original());
  assert.throws(() => previousCopy(store), { code: 'empty' });
  assert.throws(() => previousCopy(null), { code: 'local' });
  await archive.commitFile(reviewBackup(archive.state, airports, bytes(JSON.stringify(blank()))), archive.epoch);
  const report = reviewBackup(archive.state, airports, bytes(previousCopy(store)));
  assert.deepEqual(report.flights, [0, 1]);
  assert.equal(archive.state.flights.length, 0);
  await archive.commitFile(report, archive.epoch);
  assert.equal(archive.state.flights.length, 1);
  assert.equal(JSON.parse(previousCopy(store)).flights.length, 0);
  records.set('archive', JSON.stringify(blank()));
  assert.throws(() => previousCopy(store), { code: 'stale' });
});
