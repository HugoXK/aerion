import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

import { ATELIER_LOCALES, ATELIER_PAGES, ATELIER_READY, ATELIER_THEMES, ATELIER_VIEWPORTS, READY, THEMES, atelierKey, useAtelier } from './design-matrix.mjs';
import { startAtelierNode } from './atelier-node.mjs';
import { launchEngine, requestedEngines } from './browser-engine.mjs';
import { PIN_STORAGE_KEY } from '../src/passport-view.mjs';
import { loadA11yExceptions, matchException, unusedExceptions, scopeRuleKey } from './a11y-exceptions.mjs';
const tokens = JSON.parse(await readFile('design/tokens.json', 'utf8'));
const passportFixture = JSON.parse(await readFile('test/fixtures/passport/embed-v4.json', 'utf8'));
const PORT = process.env.A11Y_PORT || '4199';

// The gate runs in two modes (#161):
// - full (default): it starts its own static server for the gallery and
//   passport pages and an isolated atelier node, and audits the full matrix;
// - --routes a,b,c [--base-url URL]: it audits the given Atelier hash routes.
//   With --base-url the routes are audited on an already-running node; the
//   CI browser matrix uses that form. Without --base-url the gate starts its
//   own isolated atelier node for the same routes. Both route forms audit
//   the Atelier surface only, one page per route, zh locale, dark theme.
const arguments_ = process.argv.slice(2);
const baseUrl = arguments_.includes('--base-url')
  ? arguments_[arguments_.indexOf('--base-url') + 1]
  : null;
const routes = arguments_.includes('--routes')
  ? arguments_[arguments_.indexOf('--routes') + 1]?.split(',').map(part => part.trim()).filter(Boolean) ?? []
  : null;
if (baseUrl && !routes?.length) {
  console.error('a11y: --base-url requires --routes (the routes to audit on that node)');
  process.exit(1);
}
const url = `http://127.0.0.1:${PORT}/`;

// The exception list is loaded once and consulted for every violation; every
// row that matched is remembered so stale rows fail the run.
const a11yExceptions = await loadA11yExceptions();
const matchedExceptions = new Set();

function flatten(paths, source) {
  const out = {};
  for (const [key, value] of Object.entries(source)) {
    if (value && typeof value === 'object') {
      for (const [inner, raw] of Object.entries(value)) out[`${paths}.${key}.${inner}`] = raw;
    } else {
      out[`${paths}.${key}`] = value;
    }
  }
  return out;
}

function resolved(theme) {
  const base = {
    ...flatten('color', tokens.color),
    ...flatten('surface', tokens.surface),
    ...flatten('status', tokens.status),
    ...flatten('map', tokens.map),
    ...flatten('viz', tokens.viz)
  };
  if (theme === 'light') return base;
  return {
    ...base,
    ...flatten('color', tokens.colorDark),
    ...flatten('surface', tokens.surfaceDark),
    ...flatten('status', tokens.statusDark),
    ...flatten('map', tokens.mapDark),
    ...flatten('viz', tokens.vizDark)
  };
}

function hex(value) {
  const text = String(value).trim();
  if (/^#[0-9a-f]{6}$/i.test(text)) return text;
  if (/^#[0-9a-f]{3}$/i.test(text)) return `#${text[1]}${text[1]}${text[2]}${text[2]}${text[3]}${text[3]}`;
  throw new Error(`contrast check expects a hex token, got ${value}`);
}

function luminance(value) {
  const [r, g, b] = hex(value).slice(1).match(/../g).map(part => parseInt(part, 16) / 255);
  const channel = raw => raw <= 0.03928 ? raw / 12.92 : ((raw + 0.055) / 1.055) ** 2.4;
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function ratio(a, b) {
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

const violations = [];
const exceptionScope = routes ? "atelier" : "static";
function fail(scope, message) {
  // A documented exception suppresses a violation; the row that matched is
  // remembered so the end-of-run stale check can fail on unused rows.
  const separator = message.indexOf(': ');
  const rule = separator === -1 ? message : message.slice(0, separator);
  const detail = separator === -1 ? '' : message.slice(separator + 2);
  const match = matchException(a11yExceptions, exceptionScope, rule, detail);
  if (match) {
    matchedExceptions.add(scopeRuleKey(match.scope, match.rule, match.selector));
    return;
  }
  violations.push(`${scope}: ${message}`);
}

for (const theme of THEMES) {
  const values = resolved(theme);
  for (const [foreground, background] of tokens.contrast.text) {
    const value = ratio(values[foreground], values[background]);
    if (value < 4.5) fail(`contrast/${theme}`, `${foreground} on ${background} is ${value.toFixed(2)}:1 (needs 4.5)`);
  }
  for (const [foreground, background] of tokens.contrast.graphics) {
    const value = ratio(values[foreground], values[background]);
    if (value < 3) fail(`contrast/${theme}`, `${foreground} on ${background} is ${value.toFixed(2)}:1 (needs 3 for graphics)`);
  }
}

// One audit of the page as it stands: the static checks first, then the
// keyboard walk. A room is audited exactly like a page, because a room is
// what the traveller is looking at when it is open.
async function audit(page, scope, width, expectedLang = 'zh-CN', textContrast = false) {
  audits++;
  await page.waitForTimeout(60);
  const result = await page.evaluate(({ expectedLang, textContrast }) => {
    const issues = [];
    const visible = node => {
      if (!node || !node.getBoundingClientRect) return false;
      const style = getComputedStyle(node);
      const rect = node.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
    };
    const name = node => (node.getAttribute('aria-label') || node.getAttribute('title') || node.textContent || '').trim();
    const report = (rule, detail) => issues.push(`${rule}: ${detail}`);

    if (document.documentElement.lang !== expectedLang) report('html-lang', `expected lang="${expectedLang}", found "${document.documentElement.lang}"`);
    if (document.querySelectorAll('main').length !== 1) report('landmark', `expected one main landmark, found ${document.querySelectorAll('main').length}`);
    if (!document.querySelector('[aria-live]')) report('live-region', 'no aria-live region for status updates');
    // Reflow: at every accepted width the document must fit the viewport,
    // so nothing is reachable only by scrolling sideways.
    const scrollWidth = document.documentElement.scrollWidth;
    if (scrollWidth > window.innerWidth + 1) {
      report('reflow', `document scrolls horizontally: ${scrollWidth}px in a ${window.innerWidth}px viewport`);
    }
    // Reflow inside a contract card: a sample may scroll inside its own
    // container, but nothing may paint over the neighbouring card.
    const describe = node => {
      const cls = typeof node.className === 'string' ? node.className : '';
      return node.tagName.toLowerCase() + (node.id ? '#' + node.id : '') + (cls ? '.' + cls.split(' ')[0] : '');
    };
    for (const card of document.querySelectorAll('.gallery-card')) {
      const box = card.getBoundingClientRect();
      const outside = node => {
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && (rect.right > box.right + 1 || rect.left < box.left - 1);
      };
      for (const node of card.querySelectorAll('*')) {
        if (!visible(node) || !outside(node)) continue;
        // Report the outermost offender only, and only when nothing
        // between it and the card clips it.
        if (node.parentElement && node.parentElement !== card && outside(node.parentElement)) continue;
        let clipped = false;
        for (let cur = node.parentElement; cur && cur !== document.body; cur = cur.parentElement) {
          if (getComputedStyle(cur).overflowX !== 'visible') { clipped = true; break; }
        }
        if (!clipped) {
          const rect = node.getBoundingClientRect();
          report('reflow', `${card.id || 'card'} > ${describe(node)} paints outside the card (${Math.round(rect.left)}..${Math.round(rect.right)} in ${Math.round(box.left)}..${Math.round(box.right)})`);
        }
      }
    }
    for (const nav of document.querySelectorAll('nav')) {
      if (!nav.getAttribute('aria-label') && !nav.getAttribute('aria-labelledby')) report('nav-name', 'nav without an accessible name');
    }
    for (const node of document.querySelectorAll('[tabindex]')) {
      if (Number(node.getAttribute('tabindex')) > 0) report('tabindex', `<${node.tagName.toLowerCase()}> has a positive tabindex`);
    }
    const skip = document.querySelector('.skip-link');
    if (!skip) report('skip-link', 'no skip link');
    else if (!document.querySelector(skip.getAttribute('href'))) report('skip-link', `skip link target ${skip.getAttribute('href')} does not resolve`);

    const headings = [...document.querySelectorAll('h1,h2,h3,h4,h5,h6')].filter(visible);
    const h1 = headings.filter(node => node.tagName === 'H1');
    if (h1.length !== 1) report('heading-one', `expected one visible h1, found ${h1.length}`);
    let previous = 0;
    for (const node of headings) {
      const level = Number(node.tagName[1]);
      if (previous && level > previous + 1) report('heading-order', `${node.tagName} follows H${previous}: ${node.textContent.trim().slice(0, 40)}`);
      previous = level;
    }

    const seen = new Map();
    for (const node of document.querySelectorAll('[id]')) {
      if (!node.id) continue;
      if (seen.has(node.id)) report('duplicate-id', `${node.id} on <${node.tagName.toLowerCase()}> and <${seen.get(node.id).tagName.toLowerCase()}>`);
      else seen.set(node.id, node);
    }

    for (const node of document.querySelectorAll('[aria-labelledby],[aria-describedby],[aria-controls]')) {
      for (const attribute of ['aria-labelledby', 'aria-describedby', 'aria-controls']) {
        for (const id of (node.getAttribute(attribute) || '').split(/\s+/).filter(Boolean)) {
          if (!document.getElementById(id)) report('aria-reference', `${attribute}="${id}" does not resolve`);
        }
      }
    }

    for (const node of document.querySelectorAll('input,select,textarea')) {
      if (node.type === 'hidden') continue;
      if (!visible(node)) continue;
      const labelled = node.labels?.length || node.getAttribute('aria-label') || node.getAttribute('aria-labelledby') || node.getAttribute('title');
      if (!labelled) report('form-label', '<' + node.tagName.toLowerCase() + ' name="' + (node.name || '') + '"> has no label');
    }

    for (const node of document.querySelectorAll('button,[role=button],a[href],summary')) {
      if (!visible(node)) continue;
      if (!name(node)) report('control-name', `<${node.tagName.toLowerCase()}> has no accessible name`);
    }

    for (const node of document.querySelectorAll('img')) {
      if (!node.hasAttribute('alt')) report('image-alt', node.getAttribute('src') || 'image without alt');
    }

    for (const node of document.querySelectorAll('[role=img]')) {
      if (!node.getAttribute('aria-label') && !node.getAttribute('aria-labelledby')) report('image-role-name', 'role="img" without a name');
    }

    // Atelier uses its own raw-hex palette rather than design tokens, so its
    // pages also measure text contrast from the painted styles. Text over a
    // gradient or image layer is left to visual review instead of guessing an
    // effective background.
    if (textContrast) {
      const parse = value => {
        const match = String(value).match(/rgba?\(([^)]+)\)/);
        if (!match) return null;
        const parts = match[1].split(',').map(part => parseFloat(part));
        return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
      };
      const luminance = ({ r, g, b }) => {
        const channel = raw => {
          const value = raw / 255;
          return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
        };
        return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
      };
      const contrastRatio = (a, b) => {
        const first = luminance(a), second = luminance(b);
        return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
      };
      const blend = (top, bottom) => ({
        r: top.r * top.a + bottom.r * (1 - top.a),
        g: top.g * top.a + bottom.g * (1 - top.a),
        b: top.b * top.a + bottom.b * (1 - top.a),
        a: 1,
      });
      const background = node => {
        const layers = [];
        for (let current = node; current; current = current.parentElement) {
          const style = getComputedStyle(current);
          if (style.backgroundImage && style.backgroundImage !== 'none') return null;
          const color = parse(style.backgroundColor);
          if (color && color.a > 0) {
            layers.push(color);
            if (color.a === 1) break;
          }
        }
        let result = { r: 255, g: 255, b: 255, a: 1 };
        for (const layer of layers.reverse()) result = blend(layer, result);
        return result;
      };
      const reported = new Set();
      for (const node of document.querySelectorAll('body *')) {
        if (node.closest('svg')) continue;
        const text = [...node.childNodes].filter(child => child.nodeType === 3 && child.textContent.trim()).map(child => child.textContent.trim()).join(' ');
        if (!text || !visible(node)) continue;
        const style = getComputedStyle(node);
        if (parseFloat(style.opacity) === 0) continue;
        const foreground = parse(style.color);
        const behind = background(node);
        if (!foreground || !behind) continue;
        const ratio = contrastRatio(foreground, behind);
        if (ratio >= 4.5) continue;
        const label = node.tagName.toLowerCase() + (node.id ? '#' + node.id : '') + ': ' + text.slice(0, 32);
        if (reported.has(label)) continue;
        reported.add(label);
        report('text-contrast', `${label} is ${ratio.toFixed(2)}:1 (needs 4.5)`);
      }
    }

    for (const node of document.querySelectorAll('button,select,textarea,summary,input:not([type=checkbox]):not([type=radio])')) {
      if (!visible(node) || node.disabled) continue;
      const rect = node.getBoundingClientRect();
      if (rect.width < 24 || rect.height < 24) report('target-size', `<${node.tagName.toLowerCase()}> is ${Math.round(rect.width)}×${Math.round(rect.height)}`);
    }
    for (const node of document.querySelectorAll('input[type=checkbox],input[type=radio]')) {
      if (!visible(node)) continue;
      const target = node.closest('label') || node.labels?.[0] || node;
      const rect = target.getBoundingClientRect();
      if (rect.width < 24 || rect.height < 24) report('target-size', `checkbox target is ${Math.round(rect.width)}×${Math.round(rect.height)}`);
    }
    return issues;
  }, { expectedLang, textContrast });
  for (const issue of result) fail(scope, issue);

  const tabs = width >= 768 ? 40 : 24;
  for (let i = 0; i < tabs; i++) {
    await page.keyboard.press('Tab');
    const focus = await page.evaluate(() => {
      const node = document.activeElement;
      if (!node || node === document.body || node.closest('svg')) return null;
      const style = getComputedStyle(node);
      const ring = style.outlineStyle !== 'none' ? parseFloat(style.outlineWidth) || 0 : 0;
      const id = node.id ? `#${node.id}` : '';
      const field = node.getAttribute('name') ? `[name=${node.getAttribute('name')}]` : '';
      const type = node.getAttribute('type') ? `[type=${node.getAttribute('type')}]` : '';
      return {
        tag: node.tagName.toLowerCase(),
        label: `${id}${field}${type}` || 'unnamed',
        name: (node.getAttribute('aria-label') || node.textContent || '').trim().slice(0, 40),
        outline: ring,
        outlineRaw: `${style.outlineStyle} ${style.outlineWidth}`,
        focusVisible: node.matches(':focus-visible'),
        shadow: style.boxShadow && style.boxShadow !== 'none'
      };
    });
    if (focus && focus.outline < 2 && !focus.shadow) {
      fail(scope, `focus/${focus.tag}${focus.label === 'unnamed' ? '' : focus.label}: ${focus.name || 'unnamed'} has no visible focus ring (${focus.outlineRaw}, :focus-visible=${focus.focusVisible})`);
    }
  }
}

const server = routes ? null : spawn(process.execPath, ["scripts/serve.mjs"], {
  env: { ...process.env, PORT },
  stdio: 'ignore'
});
let browser;
let atelier;
let audits = 0;
let skipNote = '';
const staticPages = Object.freeze([
  // The journal app was retired with the atelier-only release (#314): the
  // static server still ships the gallery and passport documents, so those
  // two are the remaining self-hosted audit surfaces alongside the Atelier.
  ['gallery', 'gallery.html'],
  ['passport', 'passport.html'],
]);

// The screen-reader pass: a page whose accessibility tree cannot be read
// fails, and one whose snapshot carries no text tells the same story to a
// screen reader as a blank page.
async function screenReaderPass(page, scope) {
  try {
    const snapshot = await page.locator('main').ariaSnapshot();
    if (!snapshot || !/\w|\p{Script=Han}/u.test(snapshot)) {
      fail(scope, 'aria-snapshot: the main landmark has no readable accessibility tree');
    }
  } catch (error) {
    fail(scope, `aria-snapshot: ${String(error && error.message || error).slice(0, 120)}`);
  }
}

// Reduced-motion pass: the stylesheets answer prefers-reduced-motion by
// forcing instant scrolling and suppressing animation and transition; a page
// that answers differently moves for a traveller who asked it not to.
async function reducedMotionPass(page, scope) {
  const motion = await page.evaluate(() => {
    const style = getComputedStyle(document.documentElement);
    return {
      scroll: style.scrollBehavior,
      animation: style.animationName,
      transition: style.transitionDuration,
    };
  });
  if (motion.scroll !== 'auto') fail(scope, `reduced-motion: scroll-behavior is ${motion.scroll}, expected auto`);
  if (motion.animation !== 'none') fail(scope, `reduced-motion: animation-name is ${motion.animation}, expected none`);
  // transition-duration may be a comma-separated list. The shipped stylesheet
  // (src/style.css:3687-3693) reduces motion with `transition-duration: 1ms
  // !important`, an intentional instant-completion pattern, so 0.001s is as
  // motionless as none. Every value in the list must parse as seconds or
  // milliseconds and be at most 0.001s; anything unparseable or longer still
  // fails with the measured value.
  const instant = motion.transition.split(',').every(part => {
    const match = part.trim().match(/^(\d+(?:\.\d+)?)(ms|s)$/);
    if (!match) return false;
    return Number(match[1]) <= (match[2] === 's' ? 0.001 : 1);
  });
  if (motion.transition !== 'none' && !instant) fail(scope, `reduced-motion: transition-duration is ${motion.transition}, expected none`);
}

async function runEngine(engineName) {
  let engineBrowser;
  try {
    engineBrowser = await launchEngine(engineName, { headless: true });
    if (!engineBrowser) return false;
    if (routes) {
      // Route mode: audit the given hash routes of an already-running
      // Atelier node, the way the merged atelier-only CI gate calls its
      // smoke scripts.
      for (const [name, hash] of ATELIER_PAGES) {
        const route = routes.find(candidate => candidate === name || ('#/' + candidate) === hash || candidate === hash);
        if (!route) continue;
        const scope = `route:${name}`;
        const context = await engineBrowser.newContext({ viewport: { width: 1024, height: 900 } });
        const page = await context.newPage();
        await useAtelier(context, 'zh');
        await page.goto((baseUrl || atelier.url) + "/next.html" + hash, { waitUntil: "load" });
        await page.waitForFunction(() => document.querySelector('#view')?.getAttribute('aria-busy') === 'false');
        await page.locator(ATELIER_READY[name]).first().waitFor({ state: 'visible' });
        const state = await page.evaluate(() => ({ route: document.body.dataset.route, lang: document.documentElement.lang }));
        if (state.route !== name) fail(scope, `route: expected ${name}, rendered ${state.route}`);
        if (state.lang !== 'zh') fail(scope, `lang: expected zh, rendered ${state.lang}`);
        await audit(page, scope, 1024, 'zh', true);
        await screenReaderPass(page, scope);
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await reducedMotionPass(page, scope);
        await context.close();
      }
      return true;
    }
    // Self-hosted mode: the static pages served from dist/.
    for (const theme of THEMES) {
      for (const [name, suffix] of staticPages) {
        const scope = `static:${name}@${theme}`;
        const context = await engineBrowser.newContext({ viewport: { width: 1024, height: 900 } });
        const page = await context.newPage();
        // Seed the pins before any page script runs, as the design-matrix
        // harness does for the in-app passport pages: without the stored pins
        // the passport document stops at unknown_issuer and never reaches
        // the READY state the audit waits for.
        await context.addInitScript(({ key, value }) => {
          try { localStorage.setItem(key, value); } catch {}
        }, { key: PIN_STORAGE_KEY, value: JSON.stringify(passportFixture.pins) });
        await page.route(/\/passport\.json(\?.*)?$/, route => route.fulfill({
          contentType: 'application/json', body: JSON.stringify(passportFixture.passport),
        }));
        await page.emulateMedia({ colorScheme: theme });
        await page.goto(url + suffix, { waitUntil: 'load' });
        await page.evaluate(theme => window.aerionSetTheme?.(theme), theme);
        await page.locator(READY[name]).first().waitFor({ state: 'visible' });
        if (name === 'gallery') await page.locator('#gallery-count').getByText(/个组件/).waitFor();
        await audit(page, scope, 1024);
        await screenReaderPass(page, scope);
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await reducedMotionPass(page, scope);
        await context.close();
      }
    }
    // Atelier is a separate built entry with its own routes, languages and
    // scene preference. It runs against an isolated local-single-user node so
    // every route mounts its real view instead of the browser-archive fallback.
    for (const locale of ATELIER_LOCALES) {
      for (const width of ATELIER_VIEWPORTS) {
        const context = await engineBrowser.newContext({
          viewport: { width, height: 900 },
          locale: locale === 'zh' ? 'zh-CN' : 'en-US',
        });
        await useAtelier(context, locale);
        const page = await context.newPage();
        for (const theme of ATELIER_THEMES) {
          await page.emulateMedia({ colorScheme: theme });
          for (const [name, hash] of ATELIER_PAGES) {
            const scope = atelierKey(name, width, theme, locale);
            await page.goto(atelier.url + '/next.html' + hash, { waitUntil: 'load' });
            await page.waitForFunction(() => document.querySelector('#view')?.getAttribute('aria-busy') === 'false');
            await page.locator(ATELIER_READY[name]).first().waitFor({ state: 'visible' });
            const state = await page.evaluate(() => ({
              route: document.body.dataset.route,
              lang: document.documentElement.lang,
            }));
            if (state.route !== name) fail(scope, `route: expected ${name}, rendered ${state.route}`);
            if (state.lang !== locale) fail(scope, `lang: expected ${locale}, rendered ${state.lang}`);
            await audit(page, scope, width, locale, true);
            await screenReaderPass(page, scope);
            await page.emulateMedia({ reducedMotion: 'reduce' });
            await reducedMotionPass(page, scope);
          }
        }
        await context.close();
      }
    }
    return true;
  } finally {
    await engineBrowser?.close();
  }
}

try {
  if (!routes) {
    for (let i = 0; i < 40; i++) {
      try { if ((await fetch(url)).ok) break; } catch {}
      await delay(100);
    }
  }
  // The route mode without --base-url and the full mode both start their own
  // isolated atelier node; only --base-url audits an already-running one.
  if (!baseUrl) atelier = await startAtelierNode();
  const ran = [];
  const skipped = [];
  for (const engineName of requestedEngines()) {
    const started = await runEngine(engineName);
    if (started) ran.push(engineName); else skipped.push(engineName);
  }
  if (!ran.length) {
    console.error(`a11y: FAIL (no engine ran: ${skipped.join(', ')})`);
    process.exit(1);
  }
  skipNote = skipped.length ? `; engines skipped (not installed): ${skipped.join(', ')}` : '';
} finally {
  await browser?.close();
  server?.kill();
  await atelier?.close();
}

// The stale check: an exception that matched nothing in a complete run is a
// row whose reason is gone, and it must be removed from the list.
const stale = unusedExceptions(a11yExceptions, matchedExceptions);
if (stale.length) {
  console.error(`a11y: FAIL (${stale.length} stale exceptions)`);
  for (const entry of stale) console.error(`  - ${entry.scope} | ${entry.rule} | ${entry.selector} | ${entry.reason} | ${entry.owner}`);
  process.exit(1);
}

if (violations.length) {
  console.error(`a11y: FAIL (${violations.length})`);
  for (const violation of violations.slice(0, 80)) console.error(`  - ${violation}`);
  if (violations.length > 80) console.error(`  … ${violations.length - 80} more`);
  process.exit(1);
}
console.log(`a11y: PASS (${audits} audits: ${routes
  ? `route mode (${routes.join(', ')}) on ${baseUrl || 'an isolated atelier node'}`
  : `${staticPages.length} static pages × ${THEMES.length} themes; ${ATELIER_PAGES.length} Atelier routes × ${ATELIER_VIEWPORTS.length} viewports × ${ATELIER_THEMES.length} theme × ${ATELIER_LOCALES.length} locales; token contrast, Atelier text contrast, keyboard focus, reflow, aria snapshot and reduced motion`}${skipNote})`);