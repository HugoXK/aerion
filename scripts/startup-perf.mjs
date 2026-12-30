// Cold mobile visits to an isolated node. Report timings instead of gating
// on host speed. Fail on duplicate transfers or a missing usable Today view.
import assert from 'node:assert/strict';
import { startAtelierNode } from './atelier-node.mjs';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const server = await startAtelierNode();
let browser;
try {
  browser = await chromium.launch();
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
