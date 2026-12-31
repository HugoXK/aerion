// Cold mobile visits to an isolated node. Report timings instead of gating
// on host speed. Fail on duplicate transfers or a missing usable Today view.
import assert from 'node:assert/strict';
import { startAtelierNode } from './atelier-node.mjs';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const server = await startAtelierNode();
let browser;
try {
  browser = await chromium.launch();
  // A stalled health check must never enable a writable browser archive.
  // A stalled archive read must never publish a partial or blank archive.
  for (const path of ['/healthz', '/api/state']) {
    const page = await browser.newPage({ locale: 'en-US', serviceWorkers: 'block' });
    const writes = [];
    page.on('request', request => { if (request.method() === 'POST') writes.push(request.url()); });
    const pattern = '**' + path;
    await page.route(pattern, () => {});
    await page.goto(server.url, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Stop waiting' }).click({ timeout: 12000 });
    await page.locator('#recovery').waitFor();
    assert.equal(await page.locator('html').getAttribute('data-archive-mode'), 'error');
    await page.unroute(pattern);
    await page.locator('#recovery-actions button').click();
    await page.locator('body[data-route=today] #view[aria-busy=false]').waitFor();
    assert.deepEqual(writes, []);
    await page.close();
  }
  const degraded = await browser.newPage({ serviceWorkers: 'block' });
  await degraded.route('**/data/world.json', () => {});
  await degraded.route('**/data/search-index.json', () => {});
  await degraded.goto(server.url, { waitUntil: 'domcontentloaded' });
  await degraded.locator('body[data-route=today] #view[aria-busy=false]').waitFor({ timeout: 16000 });
  assert.equal(await degraded.locator('#recovery').isVisible(), false);
  await degraded.close();
  const samples = [];
  for (let visit = 0; visit < 3; visit++) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, timezoneId: 'UTC' });
    try {
      const page = await context.newPage();
      const cdp = await context.newCDPSession(page);
      await cdp.send('Network.enable');
      await cdp.send('Network.emulateNetworkConditions', {
        offline: false, latency: 100, downloadThroughput: 625000, uploadThroughput: 300000,
      });
      await page.goto(server.url, { waitUntil: 'commit' });
      await page.waitForFunction(() => document.body?.dataset.route === 'today'
        && document.querySelector('#view[aria-busy=false]')?.childElementCount > 0);
      const sample = await page.evaluate(() => {
        const resources = performance.getEntriesByType('resource');
        const transfers = pattern => resources.filter(e => e.transferSize && pattern.test(new URL(e.name).pathname));
        return {
          usableMs: Math.round(performance.now()),
          paintMs: Math.round(performance.getEntriesByName('first-contentful-paint')[0]?.startTime),
          resourceBytes: resources.reduce((sum, e) => sum + e.transferSize, 0),
          airportTransfers: transfers(/\/data\/airports\.json$/).length,
          sceneTransfers: transfers(/\/next\/(day|night|lounge)\.webp$/).length,
        };
      });
      assert.equal(sample.airportTransfers, 1);
      assert.ok(sample.sceneTransfers <= 1);
      samples.push(sample);
    } finally {
      await context.close();
    }
  }
  const median = key => samples.map(sample => sample[key]).sort((a, b) => a - b)[1];
  console.log(JSON.stringify({ samples, medianUsableMs: median('usableMs'), medianResourceBytes: median('resourceBytes') }));
} finally {
  await browser?.close();
  await server.close();
}
