import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { startAtelierNode } from './atelier-node.mjs';
import { flight } from '../src/core.mjs';
import { unpackDevice } from '../src/next/device-files.mjs';

const airports = new Map([['PVG', []], ['HKG', []]]);
const leg = flight({ date: '2025-01-01', from: 'PVG', to: 'HKG', flightNumber: 'CX123',
  operatingCarrier: 'CX', status: 'scheduled' }, airports);
const pdf = Buffer.from('%PDF-1.4\n%%EOF');
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH });
async function roundTrip(tenancy) {
  const server = await startAtelierNode({ tenancy });
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', dialog => dialog.accept());
  const base = server.url;
  const api = (path, body) => page.evaluate(async ([path, body]) =>
    (await import('/workspace-api.mjs')).api(path, body), [path, body]);
  const click = name => page.getByRole('button', { name, exact: true }).click();
  const download = async name => {
    const event = page.waitForEvent('download');
    await click(name);
    return readFile(await (await event).path());
  };
  try {
    if (tenancy) {
      const claim = await page.request.post(base + '/api/session/claim', {
        headers: { Origin: base }, data: { name: 'Owner', email: 'owner@example.com', workspaceName: 'Archive' },
      });
      assert.equal(claim.status(), 200);
    }
    await page.goto(base + '/#/flights');
    const { state, revision } = await api('state');
    await api('state', { revision, state: { ...state, flights: [leg] } });
    await page.reload();
    await click('附件');
    await page.locator('dialog input[type=file]').setInputFiles({ name: 'ticket.pdf', mimeType: 'application/pdf', buffer: pdf });
    const saved = page.waitForResponse(r => r.url().endsWith('/api/state') && r.request().method() === 'POST');
    await click('添加附件');
    assert.equal((await saved).status(), 200);
    await page.reload();
    const [record] = (await api('state')).state.artifacts;
    assert.equal(record.retention, tenancy ? 'workspace' : 'device');
    if (tenancy) {
      const outcome = await page.evaluate(async id => {
        const { currentSession, deleteHostedArtefact } = await import('/workspace-api.mjs');
        const { workspace, session } = currentSession();
        try {
          await deleteHostedArtefact(id, { binding: { workspace: workspace.id, session: session.id }, requireUnlinked: true });
        } catch (e) { return [e.status, e.code]; }
      }, record.id);
      assert.deepEqual(outcome, [409, 'attachment_linked']);
    }
    await click('附件 (1)');
    assert.deepEqual(await download('下载'), pdf);
    await click('关闭');
    await page.goto(base + '/#/settings');
    const zip = await download('导出私人档案及附件 ZIP');
    const unpacked = await unpackDevice(zip, airports);
    assert.deepEqual(Buffer.from(unpacked.writes[0].bytes), pdf);
    assert.equal(unpacked.missing.length, 0);
    await page.goto(base + '/#/flights');
    await click('附件 (1)');
    await click('移除');
    await page.getByText('已移除附件。', { exact: true }).waitFor();
    assert.equal((await api('state')).state.artifacts.length, 0);
    if (tenancy) assert.equal((await api('uploads')).uploads.length, 0);
    assert.deepEqual(errors, []);
    console.log('PASS', tenancy ? 'workspace' : 'local node', 'attach, reload, verified download, portable ZIP and deletion');
  } finally {
    await page.close();
    await server.close();
  }
}
try {
  await roundTrip(true);
  await roundTrip(false);
} finally { await browser.close(); }
