import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

import { ATELIER_LOCALES, ATELIER_PAGES, ATELIER_READY, ATELIER_THEMES, ATELIER_VIEWPORTS, CAPTURE_INPUT_SELECTOR, EDITIONS, READY, ROOMS, THEMES, VIEWPORTS, atelierKey, captureCopy, captureDifferences, compareStyles, pageKey, pagePath, pagesFor, roomKey, roomViewports, useAtelier, useEdition, wearsEdition } from './design-matrix.mjs';
import { startAtelierNode } from './atelier-node.mjs';
import { PIN_STORAGE_KEY } from '../src/passport-view.mjs';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const BASELINE = 'test/fixtures/design/visual-baseline.json';
// The boarding-pass control of the capture route is capability-scoped: it is
// compared with this reviewed fixture on a device that reads barcodes and must
// be absent on one that does not. The recorded baseline never learns about it.
const CAPTURE_FIXTURE = 'test/fixtures/design/visual-capture-supported.json';
// A host that reads barcodes cannot show what a device that reads none shows, so
// the gate can remove the capability before the page loads and measure that path
// for real. It is opt-in and never the default: a run without the flag measures
// the device it is on.
const NO_BARCODE = process.argv.includes('--no-barcode');
const PORT = process.env.VISUAL_PORT || '4200';
const url = `http://127.0.0.1:${PORT}/`;
const SELECTORS = [
  'body',
  '.top',
  '.top .brand',
  '.world-nav a[aria-current=page]',
  '.titleblock',
  '.registers',
  '.register-block',
  '.plate',
  '.plate-year',
  '.journey-record',
  '.panel',
  '.metric',
  '.badge',
  '.button',
  'button',
  '.status-flown',
  '.status-scheduled',
  '.status-cancelled',
  '.status-diverted',
  '.status-unknown',
  '.country',
  '.route',
  '.airport',
  '#map',
  '.hero-card',
  '.entity-card',
  '.collection',
  '.table-scroll',
  '.evidence-item',
  '.empty-state',
  '.gallery-card',
  '.gallery-state',
  '.state-error',
  '.swatch-chip',
  '.language-card',
  '.language-state',
  '.language-type-sample',
  '.workspace-context',
  '.context-status',
  '.hangar-plate',
  '.hangar-plate .plate-value',
  '.denominator label',
  '.chip',
  '.chip[aria-pressed=true]',
  '.exhibit',
  '.exhibit-plate',
  '.plate-mark',
  '.plate-note',
  '.exhibit-name',
  '.exhibit-meta',
  '.exhibit-state',
  '.state-flown',
  '.state-pending',
  '.state-missing',
  '.state-excluded',
  '.state-unknown',
  '.hall-more > summary',
  '.mark-wall',
  '.mark-tile',
  '.mark-plate',
  '.mark-code',
  '.mark-name',
  '.mark-note'
];
// The museum rooms and the agent surfaces added with the 3.0 language.
SELECTORS.push(
  '.sheet-block',
  '.hall-head',
  '.room-index',
  '.state-legend',
  '.agent-panel',
  '.observed-block',
  '.coverage-meter',
  '.registry-detail',
  '.family-card',
  '.family-variant',
);
// The Explore surfaces added with the wishlist and the research phases.
SELECTORS.push(
  '.wish-grid',
  '.wish-card',
  '.wish-state',
  '.wish-empty',
  '.gap-strip',
  '.gap-list',
  '.gap-head',
  '.gap-code',
  '.gap-name',
  '.gap-meta',
  '.gap-tools',
  '.agent-phases',
  '.phase-list',
  '.phase-name',
);
// The first-run cards on an empty archive.
SELECTORS.push(
  '.first-run',
  '.first-run-lead',
  '.first-run-card',
  '.first-run-card h3',
);
// The Atelier selectors are kept separate so adding them cannot change the
// recorded classic baselines; both sets are measured through one sampler.
const ATELIER_SELECTORS = [
  'body',
  '.app',
  'aside',
  '.brand',
  '#nav',
  '#nav a',
  '#nav a[aria-current=page]',
  '.identity',
  'main',
  'header',
  '#heading',
  '.tools',
  '.preference',
  '.notice',
  '#status',
  '#view',
  '.lounge',
  '.panorama',
  '.welcome',
  '.welcome h2',
  '.museum',
  '.museum .hall',
  '.copilot',
  '.composer',
  '.composer input',
  '.composer kbd',
  '.composer button[type=submit]',
  '.camera-tools',
  '.orb canvas',
  '.hint',
  '.boarding',
  '.panel',
  'button',
  'select',
  'input',
  'textarea'
];

// The public passport embed page.
SELECTORS.push(
  '.passport-avatar',
  '.passport-status',
  '.passport-verification',
  '.passport-months',
  '.passport-month',
  '.passport-issuer',
  '.passport-footer',
);
const PROPERTIES = [
  'color', 'backgroundColor', 'backgroundImage', 'borderColor', 'borderStyle', 'borderWidth',
  'borderRadius', 'fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing',
  'padding', 'margin', 'gap', 'boxShadow', 'outlineColor', 'outlineStyle', 'outlineWidth',
  'textDecorationLine', 'fill', 'stroke', 'strokeDasharray', 'strokeWidth', 'opacity',
  'display', 'minHeight', 'justifyContent'
];

const passportFixture = JSON.parse(await readFile('test/fixtures/passport/embed-v4.json', 'utf8'));
const source = await readFile('src/tokens.css', 'utf8');
const TOKEN_NAMES = [...new Set([...source.matchAll(/^\s*(--[\w-]+):/gm)].map(match => match[1]))];

// What the capture route shows for this device, read from the page itself: the
// capability through the product's own boarding-pass helper, the boarding-pass
// panel and its status line, every input of the route with its accept list, its
// accessible label and whether it is visible, and whether the manual paste path
// is usable. The capability decides what the gate expects; the presence of a
// control never does (#243).
async function captureState(page, locale) {
  const copy = captureCopy(locale);
  // The panel checks the device asynchronously, so a gate that measures before
  // it settles would measure the "checking" message instead of the answer. A
  // panel that never appears is reported by the state below, not by a timeout.
  await page.waitForFunction(({ title, checking }) => {
    const panel = [...document.querySelectorAll('#view section.panel')]
      .find(section => section.querySelector('h2')?.textContent === title);
    const status = panel?.querySelector('p[role=status]');
    return Boolean(status && status.textContent !== checking);
  }, { title: copy.title, checking: copy.checking }, { timeout: 15000 }).catch(() => {});
  return page.evaluate(async ({ title }) => {
    const mod = await import('/next/boarding-pass.mjs');
    let supported = [];
    try { supported = await mod.formats(); } catch { supported = []; }
    const visible = element => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
    };
    const panel = [...document.querySelectorAll('#view section.panel')]
      .find(section => section.querySelector('h2')?.textContent === title);
    const status = panel?.querySelector('p[role=status]');
    const manual = document.querySelector('#view textarea');
    return {
      supported,
      state: {
        panel: Boolean(panel),
        status: status ? status.textContent : null,
        controls: [...document.querySelectorAll('#view input')].map(element => ({
          accept: element.getAttribute('accept') || '',
          label: element.getAttribute('aria-label') || '',
          visible: visible(element),
        })),
        manualPath: Boolean(manual && !manual.disabled),
      },
    };
  }, { title: copy.title });
}

async function snapshot(page, name, selector = READY[name], selectors = SELECTORS, classic = true, exclude = []) {
  await page.locator(selector).first().waitFor({ state: 'visible' });
  if (classic && name === 'settings') await page.locator('#memory-panel').waitFor({ state: 'visible' });
  if (classic && name === 'gallery') await page.locator('#gallery-count').getByText(/个组件/).waitFor();
  // A click on a room leaves the pointer over that room, and the next page can
  // put a link under it: the cover map is a link, so its hover colour is
  // inherited by the map and by the land path inside it, and the snapshot would
  // record a difference that belongs to the pointer, not to the page. Park the
  // pointer in the corner of the header before every measurement.
  await page.mouse.move(0, 0);
  // Route changes set aria-current after load, so a link can still be inside a
  // colour transition here. Wait past the slowest token transition and measure
  // settled styles instead of a mid-animation frame. Web fonts settle first, so
  // a scroll-driven reveal is measured at the same progress on every run.
  await page.evaluate(() => document.fonts?.ready);
  await page.waitForTimeout(300);
  return page.evaluate(({ selectors, properties, tokenNames, exclude }) => {
    const root = getComputedStyle(document.documentElement);
    const tokens = {};
    for (const name of tokenNames) if (root.getPropertyValue(name).trim()) tokens[name] = root.getPropertyValue(name).trim();
    const styles = {};
    for (const selector of selectors) {
      const node = [...document.querySelectorAll(selector)]
        // A capability-scoped control is measured by its own gate rule, so the
        // generic entry keeps describing the element that is always there.
        .filter(element => !exclude.some(rule => element.matches(rule)))
        .find(element => {
          const style = getComputedStyle(element);
          const rect = element.getBoundingClientRect();
          return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
        });
      if (!node) continue;
      const style = getComputedStyle(node);
      const origin = location.origin + '/';
      const normalize = value => typeof value === 'string' ? value.replaceAll('url("' + origin, 'url("./') : value;
      const values = Object.fromEntries(properties.map(property => [property, normalize(style[property])]));
      // `.identity` closes the sidebar with `margin-top: auto`. Chromium
      // resolves that auto margin to the remaining free space in pixels, which
      // shifts by 1–2px with the runner's font metrics. Record the declared
      // auto margin instead of the layout-dependent pixel value so the same
      // baseline holds locally and in CI.
      if (selector === '.identity') values.margin = 'auto 0px 0px';
      // Chromium reports the initial `medium` outline width (3px) on some platforms and 0px on others; only the ring that is actually painted is meaningful.
      if (values.outlineStyle === 'none') values.outlineWidth = 'none';
      // Chromium builds serialize the authored flex-end alignment differently.
      if (values.justifyContent === 'flow-end') values.justifyContent = 'flex-end';
      styles[selector] = values;
    }
    return { tokens, styles };
  }, { selectors, properties: PROPERTIES, tokenNames: TOKEN_NAMES, exclude });
}

const server = spawn(process.execPath, ['scripts/serve.mjs'], {
  env: { ...process.env, PORT },
  stdio: 'ignore'
});
let browser;
let atelier;
try {
  for (let i = 0; i < 40; i++) {
    try { if ((await fetch(url)).ok) break; } catch {}
    await delay(100);
  }
  atelier = await startAtelierNode();
  browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
  // Computed styles are only comparable between the same browser build, so
  // the baseline records the build it was taken on and a run on another build
  // stops with an explanation instead of a wall of differences.
  const actual = { version: 2, browser: browser.version(), tokens: {}, pages: {} };
  // Capability-scoped measurements are kept out of `actual`, so `--update` can
  // never write them into the recorded baseline.
  const capability = {};
  if (NO_BARCODE) {
    console.log('visual: BarcodeDetector is removed before the page loads, so this run measures the path of a device that reads no barcode.');
  }

  // The tokens of both themes, read from the default edition.
  for (const theme of THEMES) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await page.emulateMedia({ colorScheme: theme });
    await page.goto(url + 'classic.html', { waitUntil: 'load' });
    await page.evaluate(theme => window.aerionSetTheme?.(theme), theme);
    await page.waitForFunction(() => !document.documentElement.hasAttribute('data-view-transition'));
    actual.tokens[theme] = (await snapshot(page, 'overview')).tokens;
    await context.close();
  }

  for (const width of VIEWPORTS) {
    for (const edition of EDITIONS) {
      const context = await browser.newContext({ viewport: { width, height: 900 } });
      await useEdition(context, edition);
      await context.addInitScript(({ key, value }) => {
        try { localStorage.setItem(key, value); } catch {}
      }, { key: PIN_STORAGE_KEY, value: JSON.stringify(passportFixture.pins) });
      const page = await context.newPage();
      await page.route(/\/passport\.json(\?.*)?$/, route => route.fulfill({
        contentType: 'application/json', body: JSON.stringify(passportFixture.passport),
      }));
      for (const theme of THEMES) {
        await page.emulateMedia({ colorScheme: theme });
        for (const [name, suffix] of pagesFor(edition)) {
          await page.goto(url + pagePath(name, suffix), { waitUntil: 'load' });
          await page.evaluate(theme => window.aerionSetTheme?.(theme), theme);
          await page.waitForFunction(() => !document.documentElement.hasAttribute('data-view-transition'));
          // A gate that photographs the wrong edition proves nothing.
          const worn = await page.evaluate(() => document.documentElement.dataset.edition);
          if (wearsEdition(name) && worn !== edition) throw new Error(`visual: expected the ${edition} edition, the page wears ${worn}`);
          actual.pages[pageKey(name, width, edition, theme)] = (await snapshot(page, name)).styles;
          if (name !== 'collections' || !roomViewports(edition).includes(width)) continue;
          // Every room of the Hangar, not only the one the page opens on.
          for (const room of ROOMS.slice(1)) {
            await page.locator(`.room-index [data-room="${room}"]`).click();
            await page.locator('#' + room).waitFor({ state: 'visible' });
            actual.pages[roomKey(room, width, edition, theme)] = (await snapshot(page, name, '#' + room)).styles;
          }
        }
      }
      await context.close();
    }
  }

  for (const locale of ATELIER_LOCALES) {
    for (const width of ATELIER_VIEWPORTS) {
      const context = await browser.newContext({
        viewport: { width, height: 900 },
        locale: locale === 'zh' ? 'zh-CN' : 'en-US',
        reducedMotion: 'reduce',
      });
      await useAtelier(context, locale);
      if (NO_BARCODE) {
        await context.addInitScript(() => {
          try {
            Object.defineProperty(globalThis, 'BarcodeDetector', { value: undefined, configurable: true, writable: true });
          } catch { /* a build that cannot be redefined keeps its own capability, and the gate then measures it */ }
        });
      }
      const page = await context.newPage();
      for (const theme of ATELIER_THEMES) {
        await page.emulateMedia({ colorScheme: theme });
        for (const [name, hash] of ATELIER_PAGES) {
          await page.goto(atelier.url + '/next.html' + hash, { waitUntil: 'load' });
          await page.waitForFunction(() => document.querySelector('#view')?.getAttribute('aria-busy') === 'false');
          await page.locator(ATELIER_READY[name]).first().waitFor({ state: 'visible' });
          // The signed identity is loaded after the static passport preview.
          if (name === 'passport') await page.locator('.passport-identity input').waitFor();
          const state = await page.evaluate(() => ({
            route: document.body.dataset.route,
            lang: document.documentElement.lang,
          }));
          if (state.route !== name) throw new Error(`visual: expected Atelier route ${name}, rendered ${state.route}`);
          if (state.lang !== locale) throw new Error(`visual: expected Atelier lang ${locale}, rendered ${state.lang}`);
          const key = atelierKey(name, width, theme, locale);
          if (name === 'capture') {
            // The boarding-pass control is measured on its own, so the generic
            // `input` entry keeps describing the input that is always there and
            // the recorded baseline stays valid on both kinds of device (#243).
            const run = await captureState(page, locale);
            actual.pages[key] = (
              await snapshot(page, 'atelier:' + name, ATELIER_READY[name], ATELIER_SELECTORS, false, [CAPTURE_INPUT_SELECTOR])
            ).styles;
            capability[key] = {
              locale,
              supported: run.supported,
              state: run.state,
              styles: (await snapshot(page, 'atelier:' + name, ATELIER_READY[name], [CAPTURE_INPUT_SELECTOR], false))
                .styles[CAPTURE_INPUT_SELECTOR] || null,
            };
            continue;
          }
          actual.pages[key] = (
            await snapshot(page, 'atelier:' + name, ATELIER_READY[name], ATELIER_SELECTORS, false)
          ).styles;
        }
      }
      await context.close();
    }
  }

  if (process.argv.includes('--print-capture')) {
    // What this device shows on the capture route, printed for a human to
    // review before a fixture is written. It writes no file: the supported
    // fixture is recorded on a device that reads barcodes and reviewed by hand.
    console.log(JSON.stringify({ browser: actual.browser, simulatedNoBarcode: NO_BARCODE, capability }, null, 2));
  } else if (process.argv.includes('--update')) {
    await mkdir(dirname(BASELINE), { recursive: true });
    await writeFile(BASELINE, JSON.stringify(actual, null, 2) + '\n');
    console.log(`visual: baseline written to ${BASELINE} (${Object.keys(actual.pages).length} snapshots, Chromium ${actual.browser})`);
    console.log(`visual: the boarding-pass control was not written; ${CAPTURE_FIXTURE} is recorded on a device that reads barcodes and reviewed by hand.`);
  } else {
    const baseline = JSON.parse(await readFile(BASELINE, 'utf8'));
    if (baseline.version !== actual.version) {
      console.error(`visual: FAIL — the baseline uses schema v${baseline.version} and this gate writes v${actual.version}. Re-record it on purpose: npm run test:visual -- --update`);
      process.exit(1);
    }
    if (baseline.browser !== actual.browser) {
      console.error(`visual: FAIL — the baseline was recorded on Chromium ${baseline.browser} and this run uses ${actual.browser}.`);
      console.error('Computed styles are compared between browser builds, so the two must be the same.');
      console.error('Install the build this repository pins (npx playwright install --only-shell chromium) or re-record the baseline on purpose: npm run test:visual -- --update');
      process.exit(1);
    }
    const differences = [];
    for (const theme of THEMES) {
      for (const key of compareStyles(actual.tokens[theme] || {}, baseline.tokens?.[theme] || {})) differences.push(`token/${theme}/${key}`);
    }
    for (const captured of Object.keys(actual.pages)) {
      const expected = baseline.pages?.[captured];
      if (!expected) { differences.push(`${captured} is new; run npm run test:visual -- --update`); continue; }
      for (const selector of compareStyles(actual.pages[captured], expected)) differences.push(`${captured}/${selector}`);
    }
    for (const recorded of Object.keys(baseline.pages || {})) {
      if (!actual.pages[recorded]) differences.push(`${recorded} is no longer captured; run npm run test:visual -- --update`);
    }
    // The boarding-pass control of the capture route is capability-scoped: it is
    // compared with the reviewed supported-device fixture on a device that
    // reads barcodes and must be absent on one that does not. The recorded
    // baseline never learns about it (#243).
    let captureFixture = null;
    if (Object.values(capability).some(run => run.supported.length)) {
      try {
        captureFixture = JSON.parse(await readFile(CAPTURE_FIXTURE, 'utf8'));
      } catch {
        console.error(`visual: FAIL — ${CAPTURE_FIXTURE} is missing and this device reads barcodes, so the boarding-pass control cannot be compared.`);
        console.error('Record it on a device that reads barcodes and review it by hand; --update never writes it.');
        process.exit(1);
      }
      if (captureFixture.browser !== actual.browser) {
        console.error(`visual: FAIL — ${CAPTURE_FIXTURE} was recorded on Chromium ${captureFixture.browser} and this run uses ${actual.browser}.`);
        console.error('Computed styles are compared between browser builds, so the two must be the same.');
        process.exit(1);
      }
    }
    for (const [key, run] of Object.entries(capability)) {
      for (const difference of captureDifferences({
        locale: run.locale,
        supported: run.supported,
        state: run.state,
        styles: run.styles,
        expected: run.supported.length ? captureFixture?.input : null,
      })) differences.push(`${key}/${difference}`);
    }
    if (differences.length) {
      console.error(`visual: FAIL (${differences.length} changed)`);
      for (const difference of differences.slice(0, 60)) console.error(`  - ${difference}`);
      if (differences.length > 60) console.error(`  … ${differences.length - 60} more`);
      process.exit(1);
    }
    console.log(`visual: PASS (${Object.keys(actual.pages).length} page snapshots on Chromium ${actual.browser}, ${TOKEN_NAMES.length} tokens × ${THEMES.length} themes${NO_BARCODE ? ', device capability simulated: no barcode' : ''})`);
  }

  if (process.argv.includes('--self-test')) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await page.goto(url + 'gallery.html', { waitUntil: 'load' });
    await page.locator('#gallery-count').getByText(/个组件/).waitFor();
    const before = await page.evaluate(() => {
      const style = getComputedStyle(document.documentElement);
      return { token: style.getPropertyValue('--color-bg').trim(), card: getComputedStyle(document.querySelector('.gallery-card')).padding };
    });
    await page.evaluate(() => document.documentElement.style.setProperty('--color-bg', '#010203'));
    const after = await page.evaluate(() => ({
      token: getComputedStyle(document.documentElement).getPropertyValue('--color-bg').trim(),
      body: getComputedStyle(document.body).backgroundColor
    }));
    if (after.token === before.token || after.body !== 'rgb(1, 2, 3)') {
      throw new Error('visual self-test: a token mutation did not reach computed styles');
    }
    await page.evaluate(() => {
      document.documentElement.style.setProperty('--color-bg', '');
      document.querySelector('#gallery-count').textContent += '（仅文案变化）';
    });
    const textEdit = await page.evaluate(() => getComputedStyle(document.querySelector('.gallery-card')).padding);
    if (textEdit !== before.card) throw new Error('visual self-test: unrelated text edit changed component styles');
    console.log('visual: self-test PASS (token mutation fails, text edit does not)');
    await context.close();
  }
} finally {
  await browser?.close();
  server.kill();
  await atelier?.close();
}
