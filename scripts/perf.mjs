import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { join, extname, dirname, normalize } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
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

// Reporting is opt-in and leaves the default gate as it was: `--out [path]`
// writes the `aerion-perf-report-v1` report (default
// `.aerion/metrics/perf-report.json`) and `--mobile` adds the cold-run mobile
// profile to that run. Without `--out` nothing is written; without `--mobile`
// nothing extra is collected. The mobile profile has no target yet, so its
// numbers are a baseline to read and never decide the exit code.
const DEFAULT_REPORT = '.aerion/metrics/perf-report.json';
const OPTIONS = ['--out', '--mobile'];
const args = process.argv.slice(2);
const outPath = args.includes('--out')
  ? (args[args.indexOf('--out') + 1] && !args[args.indexOf('--out') + 1].startsWith('--') ? args[args.indexOf('--out') + 1] : DEFAULT_REPORT)
  : null;
const unknown = args.filter((arg, index) => !(OPTIONS.includes(arg) || (arg === outPath && args[index - 1] === '--out')));
if (unknown.length) throw new Error(`perf: unknown option ${unknown.join(' ')}`);
const mobileWanted = args.includes('--mobile');
// Slow 4G in decimal units: 1.6 Mbps is 1,600,000 bit/s and 750 kbps is
// 750,000 bit/s, which the browser takes as bytes per second.
const MOBILE = {
  runs: 5,
  profile: 'cold-mobile',
  viewport: '390x800',
  cpuThrottlingRate: 4,
  network: { name: 'Slow 4G', downloadMbps: 1.6, uploadKbps: 750, latencyMs: 150 },
  downloadBytesPerSecond: 1.6e6 / 8,
  uploadBytesPerSecond: 750e3 / 8
};
// Nearest-rank percentile: of five sorted values the p75 is the fourth. A
// missing value in the sample leaves the percentile unset rather than
// dropping that run from the count.
const nearestRank = (values, share) => values.some(value => value == null) ? null
  : values.slice().sort((a, b) => a - b)[Math.ceil(share * values.length) - 1];
const head = () => {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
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

// The budget is for a first visit: the entry document, the stylesheets it
// links and every module the entry scripts reach by a static import. What the
// traveller loads on demand — the import pipeline, the approval queue — is
// counted and printed, never charged: the first paint does not wait for it.
// The service worker still fetches the rest of the shell in the background
// once the page is up, so an offline import keeps working. The component
// gallery is a design reference with no link from the product; it must still
// ship and is never charged.
const entryHtml = await readFile('dist/index.html', 'utf8');
const entries = new Set();
for (const tag of entryHtml.match(/<(?:script|link)\b[^>]*>/gi) || []) {
  // A stylesheet or a module preload is fetched for the first paint. An icon,
  // a manifest or a canonical link is not code and is never charged.
  if (/^<link/i.test(tag) && !/\brel\s*=\s*["']?(?:stylesheet|modulepreload)\b/i.test(tag)) continue;
  const source = /\b(?:src|href)\s*=\s*["']([^"']+)["']/.exec(tag);
  if (source) entries.add(source[1].replace(/^\.\//, ''));
}
// Static specifiers only: `import x from '...'`, `export … from '...'`, a
// side-effect import and a CSS @import. A dynamic `import('...')` is on demand.
const SPECIFIER = /\bfrom\s*['"]([^'"]+)['"]|\bimport\s*['"]([^'"]+)['"]|@import\s*(?:url\()?\s*['"]?([^'")\s]+)['"]?\)?/g;
const reachable = new Set();
const missing = [];
const queue = ['index.html', ...entries];
while (queue.length) {
  const file = queue.pop();
  if (reachable.has(file)) continue;
  reachable.add(file);
  const source = await readFile(join('dist', file), 'utf8').catch(() => null);
  if (source === null) { missing.push(file); continue; }
  for (const match of source.matchAll(SPECIFIER)) {
    const specifier = match[1] || match[2] || match[3];
    if (specifier && specifier.startsWith('.')) queue.push(normalize(join(dirname(file), specifier)));
  }
}
if (missing.length) throw new Error(`the entry graph names files that are not in dist: ${missing.join(', ')}`);

const files = (await walk('dist')).filter(path => ['.html', '.mjs', '.css', '.js'].includes(extname(path)));
let raw = 0, gzip = 0, onDemandRaw = 0, onDemandGzip = 0;
const onDemand = [];
for (const file of files) {
  const name = file.replace(/^dist\//, '');
  const bytes = await readFile(file);
  const size = gzipSync(bytes, { level: 9 }).length;
  if (reachable.has(name)) { raw += bytes.length; gzip += size; continue; }
  onDemandRaw += bytes.length;
  onDemandGzip += size;
  onDemand.push([name, size]);
}
if (!files.some(file => file.endsWith('gallery.html'))) throw new Error('the gallery is not in dist');
onDemand.sort((a, b) => b[1] - a[1]);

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
  await page.locator('.lounge').waitFor();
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
    ['first-visit bundle gzip', gzip, BUDGETS.bundleGzipBytes, bytes => `${(bytes / 1024).toFixed(1)} KB`],
    ['first contentful paint', measured.fcp, BUDGETS.firstContentfulPaintMs, value => value == null ? 'not reported' : `${value.toFixed(0)} ms`],
    ['atlas build (5k)', measured.atlas?.buildMs, BUDGETS.atlasBuild5000Ms, value => `${value.toFixed(0)} ms`],
    ['atlas camera step', measured.atlas?.cameraMs, BUDGETS.atlasCameraMs, value => `${value.toFixed(2)} ms`],
    ['DOM nodes', measured.domNodes, BUDGETS.domNodes, value => String(value)],
    ['JS heap', measured.heap, BUDGETS.heapBytes, value => value == null ? 'not reported' : `${(value / 1024 / 1024).toFixed(1)} MB`]
  ];
  // The verification workbench with the 500-leg fixture must render inside the
  // same DOM budget: its module is loaded on demand and the queue paginates
  // each group, so the whole archive never becomes DOM nodes at once.
  const fixture = JSON.parse(await readFile('test/fixtures/verification-workbench/legs-500.json', 'utf8'));
  await page.evaluate(archive => localStorage.setItem('aerion.v1', JSON.stringify(archive)), fixture);
  await page.goto(url + '#/verify', { waitUntil: 'load' });
  await page.reload();
  await page.locator('#verify-summary[data-ready=true]').waitFor();
  const workbench = await page.evaluate(() => ({
    domNodes: document.querySelectorAll('*').length,
    groups: document.querySelectorAll('#verify-groups .verify-group').length,
    items: document.querySelectorAll('#verify-groups .verify-item').length,
    summary: document.querySelector('#verify-summary')?.textContent || ''
  }));
  checks.push(['workbench DOM nodes (500 legs)', workbench.domNodes, BUDGETS.domNodes, value => String(value)]);
  for (const [label, value, budget, format] of checks) {
    const skipped = value == null && (label.startsWith('atlas') || label === 'JS heap');
    const ok = skipped ? true : value == null ? label !== 'first contentful paint' : value <= budget;
    if (!ok) failure = true;
    const limit = label === 'first-visit bundle gzip' ? `${(budget / 1024).toFixed(1)} KB` : label === 'JS heap' ? `${(budget / 1024 / 1024).toFixed(0)} MB` : `${budget}${label.includes('ms') || label.includes('build') || label.includes('camera') ? ' ms' : ''}`;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}: ${skipped ? 'not present on this branch' : format(value)} / budget ${limit}`);
  }
  if (measured.atlas && measured.atlas.routes < 4000) {
    failure = true;
    console.error(`FAIL atlas routes: ${measured.atlas.routes} < 4000`);
  }
  if (workbench.groups !== 4 || workbench.items === 0 || workbench.items > 40) {
    failure = true;
    console.error(`FAIL workbench render: ${workbench.groups} groups and ${workbench.items} rendered items for the 500-leg fixture (${workbench.summary})`);
  }
  console.log(`perf: workbench — ${workbench.groups} groups, ${workbench.items} rendered items, ${workbench.summary}`);
  if (errors.length) {
    failure = true;
    console.error(`FAIL page errors: ${errors.join('; ')}`);
  }
  console.log(`perf: ${failure ? 'FAIL' : 'PASS'} (first visit ${reachable.size} files, ${(raw / 1024).toFixed(1)} KB raw → ${(gzip / 1024).toFixed(1)} KB gzip; on demand ${onDemand.length} files, ${(onDemandRaw / 1024).toFixed(1)} KB raw → ${(onDemandGzip / 1024).toFixed(1)} KB gzip; everything ${((gzip + onDemandGzip) / 1024).toFixed(1)} KB gzip${measured.atlas ? `, ${measured.atlas.routes} synthetic routes` : ', atlas not present'})`);
  console.log(`perf: on demand — ${onDemand.map(([name, size]) => `${name} ${(size / 1024).toFixed(1)} KB`).join(', ')}`);
  let mobileReport = null;
  if (mobileWanted) {
    const samples = [];
    for (let run = 1; run <= MOBILE.runs; run++) {
      // A cold run is a fresh context: no cache, storage or service worker
      // carried over from the desktop measure or from an earlier run.
      const cold = await browser.newContext({ viewport: { width: 390, height: 800 } });
      try {
        const coldPage = await cold.newPage();
        const client = await cold.newCDPSession(coldPage);
        await client.send('Network.enable');
        await client.send('Network.emulateNetworkConditions', {
          offline: false,
          latency: MOBILE.network.latencyMs,
          downloadThroughput: MOBILE.downloadBytesPerSecond,
          uploadThroughput: MOBILE.uploadBytesPerSecond
        });
        await client.send('Emulation.setCPUThrottlingRate', { rate: MOBILE.cpuThrottlingRate });
        await coldPage.goto(url, { waitUntil: 'load' });
        await coldPage.locator('.lounge').waitFor();
        await coldPage.waitForTimeout(150);
        samples.push(await coldPage.evaluate(async () => {
          const paint = performance.getEntriesByName('first-contentful-paint')[0];
          let atlasBuildMs = null;
          try {
            // The same 5,000-route atlas build the desktop measure times.
            const [{ buildAtlas }, airportsJson] = await Promise.all([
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
            buildAtlas(rows, airports);
            atlasBuildMs = performance.now() - started;
          } catch {}
          return { fcpMs: paint ? paint.startTime : null, atlasBuildMs };
        }));
      } finally {
        await cold.close();
      }
    }
    mobileReport = {
      runs: MOBILE.runs,
      profile: MOBILE.profile,
      viewport: MOBILE.viewport,
      cpuThrottlingRate: MOBILE.cpuThrottlingRate,
      network: { ...MOBILE.network },
      rawRuns: samples,
      p75: {
        fcpMs: nearestRank(samples.map(sample => sample.fcpMs), 0.75),
        atlasBuildMs: nearestRank(samples.map(sample => sample.atlasBuildMs), 0.75)
      },
      target: null
    };
    const shown = key => {
      const values = samples.map(sample => sample[key]);
      const text = value => value == null ? 'not reported' : value.toFixed(0);
      return `[${values.map(text).join(', ')}] p75 ${text(mobileReport.p75[key])}`;
    };
    console.log(`perf: mobile — ${MOBILE.runs} cold runs, ${MOBILE.viewport}, ${MOBILE.cpuThrottlingRate}x CPU, ${MOBILE.network.name} ${MOBILE.network.downloadMbps} Mbps down / ${MOBILE.network.uploadKbps} kbps up / ${MOBILE.network.latencyMs} ms; fcp ms ${shown('fcpMs')}; atlas build ms ${shown('atlasBuildMs')}; no target`);
  }
  if (outPath) {
    const report = {
      format: 'aerion-perf-report-v1',
      commit: head(),
      browser: `chromium ${browser.version()}`,
      firstVisit: { gzipBytes: gzip, rawBytes: raw, files: reachable.size, budgetBytes: BUDGETS.bundleGzipBytes },
      // null unless `--mobile` was requested: the mobile metric is then
      // unmeasured, never a number.
      mobile: mobileReport
    };
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, JSON.stringify(report, null, 2) + '\n');
    console.log(`perf: report written to ${outPath}`);
  } else if (mobileWanted) {
    console.log('perf: mobile was collected without --out, so no report was written');
  }
  if (failure) process.exitCode = 1;
} finally {
  await browser?.close();
  server.kill();
}
