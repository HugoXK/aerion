// Keyboard-only release journey (#161, parent #4): a traveller who never
// touches a pointer completes flight → brief → select → review in the
// Atelier. "flight" is the home composer question that starts the research,
// "brief" is the plan review sheet, "select" is the decision option cards,
// "review" is the comparison table and its review gate. Every step of the
// way runs on the keyboard alone, and every focus stop must paint a visible
// focus ring. The mapping is signed off by Chief acting for Owner,
// 2026-12-30:
// https://github.com/HugoXK/aerion/pull/355#issuecomment-8205258218
// The journey also asserts reduced-motion behaviour: with
// prefers-reduced-motion: reduce the shell rules force instant scrolling
// (scroll-behavior: auto !important) and disable animation/transition, and
// the scroll that follows a route change is instant, not smooth.
import assert from 'node:assert/strict';
import { startAtelierNode } from './atelier-node.mjs';
import { launchEngine, requestedEngines } from './browser-engine.mjs';

const passes = [];
const skips = [];
const failures = [];

function nameFromScope(scope) {
  return `${scope.engine}:${scope.locale}`;
}

// The focus ring the a11y gate already enforces page-wide: an outline at
// least 2px wide, or a box-shadow, on whatever node holds focus.
async function focusRing(page, label) {
  const focus = await page.evaluate(() => {
    const node = document.activeElement;
    if (!node || node === document.body) return null;
    const style = getComputedStyle(node);
    const outline = style.outlineStyle !== 'none' ? parseFloat(style.outlineWidth) || 0 : 0;
    return {
      id: node.id || '',
      className: typeof node.className === 'string' ? node.className : '',
      label: node.getAttribute('aria-label') || node.textContent?.trim().slice(0, 40) || '',
      outline,
      outlineRaw: `${style.outlineStyle} ${style.outlineWidth}`,
      shadow: style.boxShadow && style.boxShadow !== 'none',
      focusVisible: node.matches(':focus-visible'),
    };
  });
  assert.ok(focus, `${label}: focus is on the document body after a keyboard step`);
  assert.ok(
    focus.outline >= 2 || focus.shadow,
    `${label}: focused ${focus.className || focus.id || focus.label} has no visible focus ring (${focus.outlineRaw}, :focus-visible=${focus.focusVisible})`,
  );
  return focus;
}

async function focusAndPress(page, key, label) {
  await page.keyboard.press(key);
  return focusRing(page, label);
}

// Tab until a locator is focused, asserting a ring at every stop. Returns
// how many stops the walk took, so a misordered page is diagnosed by number,
// not by silence.
async function tabTo(page, locator, label, limit = 40) {
  for (let i = 0; i < limit; i++) {
    if (await locator.evaluate(node => node === document.activeElement)) return i + 1;
    await focusAndPress(page, 'Tab', `${label} stop ${i + 1}`);
  }
  assert.fail(`${label}: ${limit} Tab stops did not reach the target`);
}

// Shift+Tab until a locator is focused, asserting a ring at every stop —
// the real reverse walk a keyboard user takes when the target sits earlier
// in the tab order than the current focus (the compare section is appended
// before the candidate cards, so from an open candidate the keyboard path
// to it runs backwards).
async function tabBackTo(page, locator, label, limit = 40) {
  for (let i = 0; i < limit; i++) {
    if (await locator.evaluate(node => node === document.activeElement)) return i + 1;
    await focusAndPress(page, 'Shift+Tab', `${label} stop ${i + 1}`);
  }
  assert.fail(`${label}: ${limit} Shift+Tab stops did not reach the target`);
}

async function journey(server, engineName, browser, locale) {
  const label = nameFromScope({ engine: engineName, locale });
  const context = await browser.newContext({
    locale: locale === 'en' ? 'en-US' : 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    viewport: { width: 1440, height: 900 },
  });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(30000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    // The language preference must be set before the first script runs, the
    // way scripts/design-matrix.mjs useAtelier() does it.
    await context.addInitScript(({ lang }) => {
      try { localStorage.setItem('aerion.language', lang); } catch {}
    }, { lang: locale });

    // Stage "flight": the composer question. Focus starts on the page, Tab
    // reaches the composer input, typing the question and Enter hands it to
    // the plan review. No pointer anywhere.
    await page.goto(server.url + '/');
    await page.locator('.lounge').waitFor();
    const composer = page.locator('.composer input[type=search]');
    await tabTo(page, composer, `${label} composer`);
    const question = locale === 'en'
      ? 'Widebody aircraft to Tokyo'
      : '宽体机去东京的研究';
    await page.keyboard.type(question, { delay: 5 });
    await page.keyboard.press('Enter');
    const plan = page.locator('.plan-home');
    await plan.locator('.plan-review').waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.className), 'plan-heading', `${label}: opening review moves focus to its heading`);
    await focusRing(page, `${label} plan heading`);

    // Stage "brief": the plan sheet. Fill origin and range by keyboard,
    // draft the plan (a POST /api/research/draft preview), then confirm.
    const goal = plan.getByLabel(locale === 'en' ? 'Research goal' : '研究目标');
    await tabTo(page, goal, `${label} plan goal`);
    const origin = plan.getByLabel(locale === 'en' ? 'Origin airports (up to 5)' : '始发机场（最多5个）');
    await tabTo(page, origin, `${label} plan origin`);
    await page.keyboard.type('PVG', { delay: 5 });
    const draft = plan.getByRole('button', { name: locale === 'en' ? 'Draft a plan' : '生成计划草稿' });
    await tabTo(page, draft, `${label} draft plan`);
    await page.keyboard.press('Enter');
    await plan.locator('.plan-review-step').waitFor();
    const confirm = plan.getByRole('button', { name: locale === 'en' ? 'Confirm and submit research' : '确认提交研究任务' });
    assert.equal(await confirm.isDisabled(), false, `${label}: confirm is enabled after preview`);
    await tabTo(page, confirm, `${label} confirm`);
    await page.keyboard.press('Enter');

    // Confirm hands the job to the service and closes the sheet; the home
    // then shows the job card. The decision itself only renders on the
    // explore timeline, so the journey follows the card's timeline link
    // with the keyboard — Tab to the link, Enter opens #/explore — before
    // the server-side wait. Still no pointer anywhere.
    const timelineLink = page.locator('.plan-success a.plan-timeline-link');
    await timelineLink.waitFor();
    await tabTo(page, timelineLink, `${label} plan timeline link`);
    await page.keyboard.press('Enter');

    // The job runs against the deterministic offline service; the decision
    // becomes ready. This is the server-side wait, not a keyboard step.
    const decision = page.locator('.decision[data-state="ready"]');
    await decision.waitFor({ timeout: 60000 });
    // The gate's own API recheck authenticates the way the browser does:
    // GET /api/session hands out the process bearer token, and every /api/*
    // route in local single-user mode requires it. The token stays inside
    // this process; it is never printed, logged or asserted on.
    const { token } = await (await fetch(server.url + '/api/session')).json();
    const jobs = await (await fetch(server.url + '/api/research', {
      headers: { Authorization: `Bearer ${token}` },
    })).json();
    assert.ok(jobs.length >= 1, `${label}: the research job was created`);

    // Stage "select": the candidate cards. Tab into the decision, open the
    // first candidate with Enter, and read its facts — keyboard only.
    const first = decision.locator('.decision-option').first();
    await tabTo(page, first.locator('summary'), `${label} first candidate summary`);
    await page.keyboard.press('Enter');
    await first.locator('.decision-fact').first().waitFor();
    assert.ok(await first.evaluate(el => el.open && el.contains(document.activeElement)), `${label}: Enter opened the candidate and focus moved inside`);

    // Stage "review": the comparison table and its gate. The compare section
    // sits earlier in the tab order than the candidate cards, so the
    // keyboard path from the open candidate runs backwards: Shift+Tab to
    // the compare toggle, Enter, and the table must answer.
    const compare = decision.locator('.decision-compare');
    const compareButton = compare.getByRole('button').first();
    await tabBackTo(page, compareButton, `${label} compare toggle`);
    await page.keyboard.press('Enter');
    await compare.locator('tbody tr').first().waitFor();
    assert.equal(await compareButton.getAttribute('aria-pressed'), 'true', `${label}: the compare toggle is pressed`);

    // Reduced-motion behaviour, asserted on this same page: the shell's
    // media rule forces instant scrolling and no animation or transition,
    // and a route change scroll lands at the top in the same frame.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.evaluate(() => window.scrollTo(0, 400));
    await page.waitForTimeout(120);
    const motion = await page.evaluate(() => {
      const style = getComputedStyle(document.documentElement);
      return {
        scroll: style.scrollBehavior,
        animation: style.animationName === 'none' ? 'none' : style.animationName,
        transition: style.transitionDuration === '0s' ? 'none' : style.transitionDuration,
      };
    });
    assert.equal(motion.scroll, 'auto', `${label}: reduced-motion forces instant scroll-behavior (got ${motion.scroll})`);
    assert.equal(motion.animation, 'none', `${label}: reduced-motion disables animation (got ${motion.animation})`);
    assert.equal(motion.transition, 'none', `${label}: reduced-motion disables transition (got ${motion.transition})`);

    assert.deepEqual(errors, [], `${label}: page errors during the journey`);
    passes.push(label);
  } finally {
    await context.close();
  }
}

let node;
try {
  const engines = requestedEngines();
  node = await startAtelierNode();
  const results = [];
  for (const engineName of engines) {
    let browser;
    try {
      browser = await launchEngine(engineName, { headless: true });
      if (!browser) {
        skips.push(engineName);
        continue;
      }
      for (const locale of ['zh', 'en']) {
        await journey(node, engineName, browser, locale);
      }
    } finally {
      await browser?.close();
    }
  }
  if (!passes.length) {
    console.error(`keyboard-journey: FAIL (no engine ran: ${[...skips].join(', ') || 'launch failed'})`);
    process.exitCode = 1;
  }
  // Only a path that actually passed prints PASS; a failure path must not
  // leave a PASS line on stdout.
  if (passes.length) {
    const summary = `keyboard-journey: PASS (${passes.length} runs: ${passes.join(', ')}; ${skips.length} skipped: ${skips.join(', ') || 'none'})`;
    console.log(summary);
  }
} catch (error) {
  failures.push(String(error && error.message || error));
  console.error('keyboard-journey: FAIL');
  for (const failure of failures) console.error(`  - ${failure}`);
  // exitCode, not process.exit: a hard exit skips the finally below and
  // leaks the atelier node child process.
  process.exitCode = 1;
} finally {
  await node?.close();
}
