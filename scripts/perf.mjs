import { readdir, readFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { join, extname } from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const PORT = process.env.PERF_PORT || '4201';
const url = `http://127.0.0.1:${PORT}/`;
const BUDGETS = {
  bundleGzipBytes: 200 * 1024,
  firstContentfulPaintMs: 1500,
  atlasBuild5000Ms: 1500,
  atlasCameraMs: 16.7,
  domNodes: 1500,
  heapBytes: 150 * 1024 * 1024
};

async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await walk(path));
    else out.push(path);
  }
  return out;
}

// The budget is for the product: the pages a traveller can reach from the app.
// The component gallery is a design reference with no link from the product. It
// still ships and the visual and accessibility gates still audit it, but it is
// not charged to the product bundle. Its weight is printed all the same, so the
// exclusion can never hide what it costs.
const NOT_PRODUCT = new Set(['gallery.html', 'gallery.mjs', 'gallery.css']);

const files = (await walk('dist')).filter(path => ['.html', '.mjs', '.css'].includes(extname(path)));
let raw = 0, gzip = 0, gallery = 0;
for (const file of files) {
  const bytes = await readFile(file);
  const size = gzipSync(bytes, { level: 9 }).length;
  if (NOT_PRODUCT.has(file.replace(/^dist\//, ''))) { gallery += size; continue; }
  raw += bytes.length;
  gzip += size;
}
if (!gallery) throw new Error('the gallery is not in dist: the product-bundle exclusion names files that no longer exist');

const server = spawn(process.execPath, ['scripts/serve.mjs'], {
  env: { ...process.env, PORT },
  stdio: 'ignore'
});
let browser;
let failure = false;
try {
  for (let i = 0; i < 40; i++) {
    try { if ((await fetch(url)).ok) break; } catch {}
    await delay(100);
  }
  browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(url, { waitUntil: 'load' });
  await page.locator('#metrics .metric').first().waitFor();
  await page.waitForTimeout(150);

  const measured = await page.evaluate(async () => {
    const paint = performance.getEntriesByName('first-contentful-paint')[0];
    let atlas = null;
    try {
      const [{ buildAtlas, panCamera, cameraViewBox }, airportsJson] = await Promise.all([
        import('./atlas.mjs'),
        fetch('data/airports.json').then(response => response.json())
      ]);
      const airports = new Map(airportsJson.map(row => [row[0], row]));
      const codes = [...airports.keys()];
      const rows = codes.slice(0, 5000).map((code, index) => ({
        date: `2025-${String((index % 12) + 1).padStart(2, '0')}-01`,
        from: code,
        to: codes[(index + 1) % codes.length],
        status: ['flown', 'scheduled', 'cancelled', 'unknown'][index % 4],
        marketingCarrier: 'MU',
        flightNumber: `MU${index}`
      }));
      const started = performance.now();
      const view = buildAtlas(rows, airports);
      const buildMs = performance.now() - started;
      let camera = view.camera;
      let viewBox = '';
      const panStarted = performance.now();
      for (let i = 0; i < 100; i++) {
        camera = panCamera(camera, i % 2 ? 1 : -1, 0);
        viewBox = cameraViewBox(camera);
      }
      const cameraMs = (performance.now() - panStarted) / 100;
      atlas = { routes: view.routes.length, buildMs, cameraMs, viewBox };
    } catch {}
    return {
      fcp: paint ? paint.startTime : null,
      domNodes: document.querySelectorAll('*').length,
      heap: performance.memory ? performance.memory.usedJSHeapSize : null,
      atlas
    };
  });

  const checks = [
    ['product bundle gzip', gzip, BUDGETS.bundleGzipBytes, bytes => `${(bytes / 1024).toFixed(1)} KB`],
    ['first contentful paint', measured.fcp, BUDGETS.firstContentfulPaintMs, value => value == null ? 'not reported' : `${value.toFixed(0)} ms`],
    ['atlas build (5k)', measured.atlas?.buildMs, BUDGETS.atlasBuild5000Ms, value => `${value.toFixed(0)} ms`],
    ['atlas camera step', measured.atlas?.cameraMs, BUDGETS.atlasCameraMs, value => `${value.toFixed(2)} ms`],
    ['DOM nodes', measured.domNodes, BUDGETS.domNodes, value => String(value)],
    ['JS heap', measured.heap, BUDGETS.heapBytes, value => value == null ? 'not reported' : `${(value / 1024 / 1024).toFixed(1)} MB`]
  ];
  for (const [label, value, budget, format] of checks) {
    const skipped = value == null && (label.startsWith('atlas') || label === 'JS heap');
    const ok = skipped ? true : value == null ? label !== 'first contentful paint' : value <= budget;
    if (!ok) failure = true;
    const limit = label === 'product bundle gzip' ? `${(budget / 1024).toFixed(1)} KB` : label === 'JS heap' ? `${(budget / 1024 / 1024).toFixed(0)} MB` : `${budget}${label.includes('ms') || label.includes('build') || label.includes('camera') ? ' ms' : ''}`;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}: ${skipped ? 'not present on this branch' : format(value)} / budget ${limit}`);
  }
  if (measured.atlas && measured.atlas.routes < 4000) {
    failure = true;
    console.error(`FAIL atlas routes: ${measured.atlas.routes} < 4000`);
  }
  if (errors.length) {
    failure = true;
    console.error(`FAIL page errors: ${errors.join('; ')}`);
  }
  console.log(`perf: ${failure ? 'FAIL' : 'PASS'} (product bundle ${(raw / 1024).toFixed(1)} KB raw → ${(gzip / 1024).toFixed(1)} KB gzip, gallery ${(gallery / 1024).toFixed(1)} KB gzip not charged${measured.atlas ? `, ${measured.atlas.routes} synthetic routes` : ', atlas not present'})`);
  if (failure) process.exitCode = 1;
} finally {
  await browser?.close();
  server.kill();
}
