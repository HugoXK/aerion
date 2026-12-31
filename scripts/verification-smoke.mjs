import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startAtelierNode } from './atelier-node.mjs';
import { flight } from '../src/core.mjs';

const server = await startAtelierNode();
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH });
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(12000);
  const errors = [], writes = [];
  page.on('pageerror', e => errors.push(e.message));
  const api = body => page.evaluate(async body => (await import('/workspace-api.mjs')).api('state', body), body);
  const leg = flight({ date: '2025-01-01', from: 'PVG', to: 'HKG', flightNumber: 'CX123',
    operatingCarrier: 'CX', status: 'unknown' }, new Map([['PVG', []], ['HKG', []]]));
  await page.goto(server.url + '/#/flights');
  const { state, revision } = await api();
  await api({ revision, state: { ...state, flights: [leg] } });
  const before = await api();
  await page.goto(server.url + '/#/verify');
  const panel = page.locator('.flight-review');
  const file = panel.getByLabel('选择核验报告');
  await file.waitFor();
  page.on('request', request => {
    if (request.method() !== 'POST') return;
    const path = new URL(request.url()).pathname;
    // An automatic review reads the saved snapshot. This single-leg test
    // permits only the empty query, never report contents or client legs.
    if (path === '/api/flights/review' && request.postData() === '{}') return;
    writes.push(path);
  });
  const report = {
    version: 1, outcome: 'partial', subject: { id: leg.id, kind: 'leg' },
    stated: { date: leg.date, origin: leg.from, destination: leg.to, flightNumber: leg.flightNumber },
    artifacts: [{ id: 'art_test', kind: 'text', origin: 'file:ticket.txt', receivedAt: '2025-01-02T00:00:00.000Z' }],
    proposals: [{ field: 'aircraftActual', writable: true, to: 'B789', evidenceIds: ['art_test'] }],
    dimensions: { flight_operated: { state: 'verified', basis: 'Service operated', evidenceIds: ['art_test'] } },
  };
  const select = data => file.setInputFiles({ name: 'report.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(data)) });
  await select(report);
  const accept = panel.getByRole('button', { name: '采纳建议', exact: true });
  await accept.waitFor();
  await select({ ...report, stated: { ...report.stated, flightNumber: 'CX999' } });
  await panel.getByText(/未载入新报告/).waitFor();
  await accept.waitFor();
  page.once('dialog', dialog => dialog.dismiss());
  await accept.click();
  assert.deepEqual(await api(), before);
  assert.deepEqual(writes, []);
  page.once('dialog', dialog => dialog.accept());
  const saved = page.waitForResponse(r => r.url().endsWith('/api/state') && r.request().method() === 'POST');
  await accept.click();
  assert.equal((await saved).status(), 200);
  await page.reload();
  await file.waitFor();
  const after = await api();
  assert.deepEqual(writes, ['/api/state']);
  assert.equal(after.revision, before.revision + 1);
  assert.equal(after.state.flights[0].aircraftActual, 'B789');
  assert.equal(after.state.flights[0].experience, 'unconfirmed');
  assert.equal(after.state.artifacts[0].id, 'art_test');
  assert.equal(after.state.changeSets.at(-1).status, 'applied');
  assert.equal(await panel.getByText('清除报告').isVisible(), false);
  assert.deepEqual(errors, []);
  console.log('PASS mobile verification, subject mismatch, cancel without writes, one persisted decision and separate passenger confirmation');
} finally { await browser?.close(); await server.close(); }
