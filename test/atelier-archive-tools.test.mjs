import test from 'node:test';
import assert from 'node:assert/strict';
import { blank, flight, restore } from '../src/core.mjs';
import { StateStore } from '../src/storage.mjs';
import { ArchiveWriteBoundary } from '../src/archive-write.mjs';
import { exportDevice, stageFiles } from '../src/next/device-files.mjs';
import { historyTemplate, reviewZip, openTable, reviewBackup, previousCopy } from '../src/next/archive-tools.mjs';
import { ArchiveController } from '../src/next/controller.mjs';
import { createDomain } from '../src/next/production-domain.mjs';

const airports = new Map([['PVG', []], ['HKG', []]]);
const bytes = text => new TextEncoder().encode(text);
const csv = 'date,from,to,flightNumber,operatingCarrier,status\n';
const row = '2025-01-01,PVG,HKG,CX123,CX,scheduled';
const original = () => ({ ...blank(), flights: [flight({
  date: '2025-01-01', from: 'PVG', to: 'HKG', flightNumber: 'CX123', operatingCarrier: 'CX', status: 'scheduled',
}, airports)] });

test('history template round trips with only required columns populated', () => {
  const template = historyTemplate();
  const headers = template.trim().split(',');
  assert.deepEqual(headers.slice(0, 3), ['date', 'from', 'to']);
  assert.ok(!headers.includes('status') && !headers.includes('id'));
  const table = openTable(bytes(template + '2025-01-01,PVG,HKG' + ','.repeat(headers.length - 3)));
  assert.deepEqual(Object.keys(table.mapping).sort(), headers.sort());
  const review = table.review(blank(), airports, table.mapping);
  assert.equal(review.added, 1);
  assert.equal(review.pendingUnknown, 1);
});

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

test('spreadsheet paste preserves quoted cells and requires approval without persisting raw clipboard data', async () => {
  const { archive, records } = await fixture();
  const text = '日期\t出发机场\t到达机场\t航班号\t备注\tPrivate\r\n' +
    '2025-01-01\tPVG\tHKG\tCX123\t"window, aisle\nseat"\tignored-secret';
  const table = openTable(bytes(text), 'utf-8', true);
  const report = table.review(archive.state, airports, table.mapping);
  assert.equal(report.proposed, 1);
  const filed = await archive.commitFile(report, archive.epoch);
  assert.equal(archive.state.flights.length, 0);
  assert.equal(archive.state.artifacts[0].origin, 'clipboard.tsv');
  assert.equal(archive.state.artifacts[0].bytes, bytes(text).length);
  assert.doesNotMatch(records.get('archive'), /ignored-secret/);
  await archive.decide(filed.changeSet.id, 'approve', archive.epoch);
  assert.equal(archive.state.flights[0].note, 'window, aisle\nseat');
  assert.equal(archive.state.flights[0].experience, 'unconfirmed');
  const csvPaste = openTable(bytes(csv + row), 'utf-8', true);
  assert.equal(csvPaste.review(blank(), airports, csvPaste.mapping).added, 1);
  assert.throws(() => openTable(bytes('date\tfrom\tto\n2025-01-01\tPVG'), 'utf-8', true));
});

test('spreadsheet display formats preserve exact dates and minutes without guessing', async () => {
  const { archive } = await fixture();
  const table = openTable(bytes(['日期,出发机场,到达机场,出发时间,到达日期,到达时间',
    '２０２５年１月１日,PVG,HKG,２３：００,2025/1/2,1:05:00',
    '02/03/2025,PVG,HKG,,,', '2025.2.29,PVG,HKG,,,', '2025-3-2,PVG,HKG,3:12:01,,',
    '2025/4-2,PVG,HKG,,,', '2025-4-5,PVG,HKG,1:20Z,,'].join('\n')), 'utf-8', true);
  const report = table.review(archive.state, airports, table.mapping);
  assert.equal(report.invalid, 5);
  assert.equal(report.proposed, 1);
  const filed = await archive.commitFile(report, archive.epoch);
  await archive.decide(filed.changeSet.id, 'approve', archive.epoch);
  const leg = archive.state.flights[0];
  assert.deepEqual([leg.date, leg.departureTime, leg.arrivalDate, leg.arrivalTime],
    ['2025-01-01', '23:00', '2025-01-02', '01:05']);
});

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

function deviceFor(archive) {
  const blobs = new Map();
  archive.repository.device = {
    insert: async (id, bytes) => {
      if (blobs.has(id)) throw Error('collision');
      blobs.set(id, { bytes: bytes.slice() });
    },
    remove: async id => blobs.delete(id),
  };
  return blobs;
}
const pdf = new File(['%PDF-1.4\n%%EOF'], 'ticket.pdf', { type: 'application/pdf' });

test('flight attachment → private ZIP → reviewed restore → reload → download and removal', async () => {
  const { archive } = await fixture(original());
  const blobs = deviceFor(archive);
  const leg = archive.state.flights[0].id;
  const a = await archive.attachFile(leg, pdf, archive.epoch);
  const pack = await exportDevice(archive.state, id => blobs.get(id));
  assert.equal(pack.count, 1);
  const review = await reviewZip(archive.state, airports, pack.bytes);
  assert.equal(blobs.size, 1);
  assert.equal(review.count, 1);
  assert.deepEqual(review.missing, []);
  await archive.commitFile(review.summary, archive.epoch);
  await archive.load();
  const restored = archive.state.artifacts[0];
  assert.notEqual(restored.id, a.id);
  assert.deepEqual(blobs.get(restored.id), blobs.get(a.id));
  assert.equal((await exportDevice(archive.state, id => blobs.get(id))).count, 1);
  await assert.rejects(archive.detachFile('other', restored.id, archive.epoch));
  assert.equal(blobs.size, 2);
  await archive.detachFile(leg, restored.id, archive.epoch);
  assert.equal(archive.state.artifacts.length, 0);
  assert.deepEqual([...blobs.keys()], [a.id]);
  assert.equal(archive.state.audit.at(-1).kind, 'artifact.delete');
});

test('unavailable bytes are disclosed and cannot bind to an unrelated local file', async () => {
  const { archive } = await fixture(original());
  const blobs = deviceFor(archive);
  const a = await archive.attachFile(archive.state.flights[0].id, pdf, archive.epoch);
  blobs.get(a.id).bytes[0] ^= 1;
  const pack = await exportDevice(archive.state, id => blobs.get(id));
  assert.deepEqual(pack.missing, [a.id]);
  const review = await reviewZip(archive.state, airports, pack.bytes);
  assert.deepEqual(review.missing, [a.id]);
  await archive.commitFile(review.summary, archive.epoch);
  assert.notEqual(archive.state.artifacts[0].id, a.id);
  assert.equal(archive.state.artifacts[0].contentSha256, a.contentSha256);
  assert.equal(blobs.size, 1);
  const corrupt = pack.bytes.slice();
  corrupt[60] ^= 1;
  await assert.rejects(reviewZip(archive.state, airports, corrupt), /CRC/);
});

test('save failure rolls back only new IDs, preserves the primary archive and original bytes', async () => {
  const { archive, records, store } = await fixture(original());
  const blobs = deviceFor(archive);
  const a = await archive.attachFile(archive.state.flights[0].id, pdf, archive.epoch);
  const snapshot = records.get('archive');
  const pack = await exportDevice(archive.state, id => blobs.get(id));
  const review = await reviewZip(archive.state, airports, pack.bytes);
  store.saveLocked = async () => { throw Error('quota'); };
  await assert.rejects(archive.commitFile(review.summary, archive.epoch), /quota/);
  assert.equal(records.get('archive'), snapshot);
  assert.deepEqual([...blobs.keys()], [a.id]);
});

test('second insert collision rolls back first only, ambiguous durable saves retain bytes', async () => {
  const holder = { repository: {} };
  const blobs = deviceFor(holder);
  const device = holder.repository.device;
  blobs.set('owned', 'old');
  const writes = ['new', 'owned'].map(id => ({ id, bytes: bytes('file') }));
  await assert.rejects(stageFiles(writes, () => assert.fail(), device), /collision/);
  assert.deepEqual([...blobs], [['owned', 'old']]);
  device.referenced = ids => ids.includes('new');
  await assert.rejects(stageFiles(writes.slice(0, 1), () => { throw Error('late'); }, device), /late/);
  assert.ok(blobs.has('new'));
});

test('hosted modes cannot access device files and oversize input is never read', async () => {
  for (const local of [true, false]) {
    const { archive } = await fixture(original(), local);
    const blobs = deviceFor(archive);
    const leg = archive.state.flights[0].id;
    const file = local ? { type: pdf.type, size: 25000001, arrayBuffer: () => assert.fail() } : pdf;
    await assert.rejects(archive.attachFile(leg, file, archive.epoch));
    assert.equal(blobs.size, 0);
  }
});

test('the Files dialog actually mounts the file input in its label', async () => {
  const { manageFiles } = await import('../src/next/device-files.mjs');
  function el(tag, text, cls) {
    if (cls !== undefined) assert.equal(typeof cls, 'string');
    return { tag, children: [], append(...items) { this.children.push(...items); }, setAttribute() {}, showModal() {} };
  }
  const view = el('div');
  manageFiles({ archive: { state: original() }, leg: original().flights[0], view, say: (_, en) => en, el,
    append: (parent, ...items) => { parent.append(...items); return parent; }, button: () => el('button') });
  const label = view.children[0].children.find(n => n.tag === 'label');
  assert.equal(label.children[0].tag, 'input');
  assert.equal(label.children[0].type, 'file');
  assert.match(label.children[0].accept, /application\/pdf/);
});

test('explicit search, stable flight id, digest after reload and duplicate prevention', async () => {
  const { flightOptions } = await import('../src/next/flight-files.mjs');
  const { artifactsForLeg, verifyBlob } = await import('../src/artefacts.mjs');
  const state = original();
  const second = flight({ date: '2025-01-02', from: 'PVG', to: 'HKG', flightNumber: 'CX123',
    operatingCarrier: 'CX', status: 'scheduled' }, airports);
  state.flights.push(second);
  const { archive } = await fixture(state);
  const blobs = deviceFor(archive);
  const rows = flightOptions(archive.state.flights, 'cx123 pvg 2025-01-02');
  assert.deepEqual(rows.map(r => r.id), [second.id]);
  const copy = { ...second, id: 'another' };
  const labels = flightOptions([second, copy], 'hkg').map(r => r.label);
  assert.notEqual(labels[0], labels[1]);
  const save = () => archive.attachFile(second.id, pdf, archive.epoch, () => true);
  await save();
  await archive.load();
  assert.equal(artifactsForLeg(archive.state, state.flights[0].id).length, 0);
  const attached = artifactsForLeg(archive.state, second.id);
  assert.equal(attached.length, 1);
  assert.equal(verifyBlob(attached[0], blobs.get(attached[0].id).bytes).status, 'ok');
  await assert.rejects(save(), { code: 'attachment_exists' });
  assert.equal(blobs.size, 1);
});

test('removed leg, lost access during read and quota failures leave metadata untouched', async () => {
  const { archive } = await fixture(original());
  const blobs = deviceFor(archive);
  const id = archive.state.flights[0].id;
  const save = (leg, file) => archive.attachFile(leg, file, archive.epoch, () => true);
  await assert.rejects(save('absent', pdf), { code: 'leg_missing' });
  await assert.rejects(save(id, { type: pdf.type, size: pdf.size, async arrayBuffer() {
    archive.canWrite = () => false;
    return pdf.arrayBuffer();
  } }), { code: 'expired' });
  archive.canWrite = () => true;
  assert.equal(blobs.size, 0);
  archive.repository.device.insert = async () => { throw Error('quota'); };
  await assert.rejects(save(id, pdf), { code: 'device_store_failed' });
  assert.equal(archive.state.artifacts.length, 0);
  assert.equal(archive.busy, false);
});

test('workspace attachment access requires a writable bound role and a current epoch', async () => {
  const { archive } = await fixture(original(), false);
  const leg = archive.state.flights[0].id;
  const binding = { workspace: 'workspace', session: 'session' };
  const blobs = deviceFor(archive);
  for (const config of [{ role: 'viewer', binding }, { role: 'owner' }, { role: 'local', binding }]) {
    archive.repository.files = config;
    assert.equal(archive.canManageFiles(), false);
    await assert.rejects(archive.attachFile(leg, pdf, archive.epoch));
  }
  for (const role of ['owner', 'editor']) {
    archive.repository.files = { role, binding, uploadBound: 1 };
    assert.equal(archive.canManageFiles(), true);
    await assert.rejects(archive.attachFile(leg, pdf, archive.epoch - 1));
    await assert.rejects(archive.attachFile(leg, pdf, archive.epoch), { code: 'too_large' });
  }
  assert.equal(blobs.size, 0);
  assert.equal(archive.state.artifacts.length, 0);
});

test('a single-user node can save device files without enabling replacement of its archive', async () => {
  const { archive } = await fixture(original(), false);
  archive.repository.files = { role: 'local', binding: null };
  const blobs = deviceFor(archive);
  const leg = archive.state.flights[0].id;
  const added = await archive.attachFile(leg, pdf, archive.epoch);
  assert.ok(blobs.has(added.id));
  assert.equal(archive.canRestore(), false);
  await assert.rejects(archive.detachFile(leg, added.id, archive.epoch - 1));
  assert.ok(blobs.has(added.id));
  await archive.detachFile(leg, added.id, archive.epoch);
  assert.equal(blobs.size, 0);
});
