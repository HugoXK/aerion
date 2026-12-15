import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const BASELINE = 'test/fixtures/design/visual-baseline.json';
const PORT = process.env.VISUAL_PORT || '4200';
const url = `http://127.0.0.1:${PORT}/`;
const PAGES = [
  ['overview', ''],
  ['atlas', '#/atlas'],
  ['ledger', '#/ledger'],
  ['collections', '#/collections'],
  ['coverage', '#/coverage'],
  ['profile', '#/profile'],
  ['annual', '#/annual'],
  ['knowledge', '#/knowledge'],
  ['research', '#/research'],
  ['circle', '#/circle'],
  ['billing', '#/billing'],
  ['settings', '#/settings'],
  ['gallery', 'gallery.html']
];
const VIEWPORTS = [390, 768, 1024, 1440, 1920];
const THEMES = ['light', 'dark'];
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
const PROPERTIES = [
  'color', 'backgroundColor', 'backgroundImage', 'borderColor', 'borderStyle', 'borderWidth',
  'borderRadius', 'fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing',
  'padding', 'margin', 'gap', 'boxShadow', 'outlineColor', 'outlineStyle', 'outlineWidth',
  'textDecorationLine', 'fill', 'stroke', 'strokeDasharray', 'strokeWidth', 'opacity',
  'display', 'minHeight', 'justifyContent'
];

const source = await readFile('src/tokens.css', 'utf8');
const TOKEN_NAMES = [...new Set([...source.matchAll(/^\s*(--[\w-]+):/gm)].map(match => match[1]))];

function compare(actual, expected) {
  const differences = [];
  const keys = new Set([...Object.keys(actual), ...Object.keys(expected)]);
  for (const key of [...keys].sort()) {
    const before = expected[key];
    const after = actual[key];
    if (JSON.stringify(after) === JSON.stringify(before)) continue;
    if (before && after && typeof before === 'object' && typeof after === 'object') {
      const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])]
        .filter(property => JSON.stringify(before[property]) !== JSON.stringify(after[property]));
      const sample = changed.slice(0, 4)
        .map(property => `${property}: ${JSON.stringify(before[property])} -> ${JSON.stringify(after[property])}`);
      if (changed.length > sample.length) sample.push(`+${changed.length - sample.length} properties`);
      differences.push(`${key} (${sample.join('; ')})`);
    } else {
      differences.push(`${key}: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
    }
  }
  return differences;
}

async function snapshot(page, name) {
  const ready = {
    overview: '#metrics .metric',
    atlas: '#atlas',
    ledger: '#ledger',
    collections: '#aircraft-hall',
    coverage: '#coverage',
    profile: '#profile',
    annual: '#annual-metrics .metric',
    knowledge: '#knowledge',
    research: '#research-form',
    circle: '#circle-passport',
    billing: '#billing-overview',
    settings: '#data-center',
    gallery: '#gallery-count'
  };
  await page.locator(ready[name]).first().waitFor({ state: 'visible' });
  if (name === 'gallery') await page.locator('#gallery-count').getByText(/个组件/).waitFor();
  // Route changes set aria-current after load, so a link can still be inside a
  // colour transition here. Wait past the slowest token transition and measure
  // settled styles instead of a mid-animation frame. Web fonts settle first, so
  // a scroll-driven reveal is measured at the same progress on every run.
  await page.evaluate(() => document.fonts?.ready);
  await page.waitForTimeout(300);
  return page.evaluate(({ selectors, properties, tokenNames }) => {
    const root = getComputedStyle(document.documentElement);
    const tokens = {};
    for (const name of tokenNames) if (root.getPropertyValue(name).trim()) tokens[name] = root.getPropertyValue(name).trim();
    const styles = {};
    for (const selector of selectors) {
      const node = [...document.querySelectorAll(selector)].find(element => {
        const style = getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
      });
      if (!node) continue;
      const style = getComputedStyle(node);
      const values = Object.fromEntries(properties.map(property => [property, style[property]]));
      // Chromium reports the initial `medium` outline width (3px) on some platforms and 0px on others; only the ring that is actually painted is meaningful.
      if (values.outlineStyle === 'none') values.outlineWidth = 'none';
      // Chromium builds serialize the authored flex-end alignment differently.
      if (values.justifyContent === 'flow-end') values.justifyContent = 'flex-end';
      styles[selector] = values;
    }
    return { tokens, styles };
  }, { selectors: SELECTORS, properties: PROPERTIES, tokenNames: TOKEN_NAMES });
}

const server = spawn(process.execPath, ['scripts/serve.mjs'], {
  env: { ...process.env, PORT },
  stdio: 'ignore'
});
let browser;
try {
  for (let i = 0; i < 40; i++) {
    try { if ((await fetch(url)).ok) break; } catch {}
    await delay(100);
  }
  browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
  const actual = { version: 1, tokens: {}, pages: {} };
  for (const theme of THEMES) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await page.emulateMedia({ colorScheme: theme });
    for (const [name, suffix] of PAGES) {
      await page.goto(url + suffix, { waitUntil: 'load' });
      await page.evaluate(theme => window.aerionSetTheme?.(theme), theme);
      await page.waitForFunction(() => !document.documentElement.hasAttribute('data-view-transition'));
      const shot = await snapshot(page, name);
      if (name === 'overview') actual.tokens[theme] = shot.tokens;
    }
    await context.close();
  }
  for (const width of VIEWPORTS) {
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    const page = await context.newPage();
    for (const theme of THEMES) {
      await page.emulateMedia({ colorScheme: theme });
      for (const [name, suffix] of PAGES) {
        await page.goto(url + suffix, { waitUntil: 'load' });
        await page.evaluate(theme => window.aerionSetTheme?.(theme), theme);
        await page.waitForFunction(() => !document.documentElement.hasAttribute('data-view-transition'));
        const shot = await snapshot(page, name);
        actual.pages[`${name}@${width}/${theme}`] = shot.styles;
      }
    }
    await context.close();
  }

  if (process.argv.includes('--update')) {
    await mkdir(dirname(BASELINE), { recursive: true });
    await writeFile(BASELINE, JSON.stringify(actual, null, 2) + '\n');
    console.log(`visual: baseline written to ${BASELINE}`);
  } else {
    const baseline = JSON.parse(await readFile(BASELINE, 'utf8'));
    const differences = [];
    for (const theme of THEMES) {
      for (const key of compare(actual.tokens[theme] || {}, baseline.tokens?.[theme] || {})) differences.push(`token/${theme}/${key}`);
    }
    for (const pageKey of Object.keys(actual.pages)) {
      const expected = baseline.pages?.[pageKey];
      if (!expected) { differences.push(`${pageKey} is new; run npm run test:visual -- --update`); continue; }
      for (const selector of compare(actual.pages[pageKey], expected)) differences.push(`${pageKey}/${selector}`);
    }
    if (differences.length) {
      console.error(`visual: FAIL (${differences.length} changed)`);
      for (const difference of differences.slice(0, 60)) console.error(`  - ${difference}`);
      if (differences.length > 60) console.error(`  … ${differences.length - 60} more`);
      process.exit(1);
    }
    console.log(`visual: PASS (${Object.keys(actual.pages).length} page snapshots, ${TOKEN_NAMES.length} tokens × ${THEMES.length} themes)`);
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
}
