// Real-node test. Run from repository root after npm run build.
// Uses only an isolated temporary local-single-user SQLite database.
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { sealSnapshot, validateSnapshot } from '../src/profile-schema.mjs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { startAtelierNode } from './atelier-node.mjs';
async function freePort() {
  const probe = createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}
const port = await freePort();
const temp = await mkdtemp(join(tmpdir(), 'aerion-next-'));
// Do not send user data or use a configured model from the environment.
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('AERION_')));
const server = spawn(
  'python3',
  ['server/service.py', '--port', String(port), '--db', join(temp, 'workspace.db')],
  { stdio: 'inherit', env },
);

// Deterministic timed legs for the #192 clock journeys. They are seeded into
// a separate disposable node below so the main journey node stays under the
// product's 240 requests / 60 s rate limit in CI.
const timedLegs = [
  { date: '2030-06-01', departureTime: '06:00', departureZone: 'Asia/Shanghai', from: 'PVG', to: 'HKG', status: 'scheduled', number: 'MU5100', airline: 'MU', operatingCarrier: 'MU', aircraftPlanned: 'B77W' },
  { date: '2030-06-01', departureTime: '08:00', departureZone: 'Asia/Shanghai', from: 'PVG', to: 'PEK', status: 'scheduled', number: 'MU5101', airline: 'MU', operatingCarrier: 'MU', aircraftPlanned: 'A359' },
  { date: '2030-06-01', departureTime: '12:00', departureZone: 'Asia/Shanghai', from: 'PEK', to: 'HKG', status: 'scheduled', number: 'CX3901', airline: 'CX', operatingCarrier: 'CX', aircraftPlanned: 'A339' },
  { date: '2030-06-01', departureTime: '18:00', departureZone: 'Asia/Shanghai', from: 'HKG', to: 'PVG', status: 'scheduled', number: 'MU5102', airline: 'MU', operatingCarrier: 'MU', aircraftPlanned: 'B789' },
  { date: '2030-06-02', from: 'PVG', to: 'HKG', status: 'scheduled', number: 'MU5103', airline: 'MU', operatingCarrier: 'MU', aircraftPlanned: 'B789' },
];

// F1 regression for #192: legs more than 2^31-1 ms (~24.85 days) ahead must
// keep the card, apron and camera focus, with every requested timer delay
// capped so neither Chromium nor Node fires the boundary timer immediately.
async function archiveImportJourney(browser, url) {
  const context = await browser.newContext({
    locale: 'en-US', serviceWorkers: 'block', viewport: { width: 390, height: 844 },
  });
  try {
    const page = await context.newPage();
    const documents = [];
    page.on('request', request => {
      if (request.resourceType() === 'document') documents.push(new URL(request.url()).pathname);
    });
    await page.route('**/healthz', route => route.fulfill({ status: 404, body: '' }));
    await page.goto(url + '/next.html#/today');
    const dialog = page.locator('dialog.archive-tools');
    const history = page.getByRole('button', { name: 'Import history' });
    await history.click();
    const download = page.waitForEvent('download');
    await dialog.getByRole('button', { name: 'Download blank CSV template' }).click();
    assert.match(await readFile(await (await download).path(), 'utf8'), /^\uFEFFdate,from,to,/);
    await dialog.getByText('Paste from spreadsheet').click();
    const sheet = dialog.locator('textarea');
    await sheet.fill('date\tfrom\tto\n2025-01-01\tPVG\tHKG');
    await dialog.getByRole('button', { name: 'Preview pasted rows' }).click();
    await dialog.getByText(/New 1.*Unconfirmed 1/).waitFor();
    await dialog.getByRole('button', { name: /Propose changes/ }).waitFor();
    await sheet.fill('date\tfrom\tto');
    assert.equal(await dialog.getByRole('button', { name: /Propose changes/ }).count(), 0);
    await dialog.getByRole('button', { name: 'Close' }).click();
    await page.locator('#nav a[href="#/flights"]').click();
    const open = page.getByRole('button', { name: 'Import or restore' });
    const upload = (name, mimeType, data) => dialog.locator('input[type=file]').setInputFiles({
      name, mimeType, buffer: Buffer.from(data),
    });
    await open.waitFor();
    const before = await page.evaluate(() => localStorage.getItem('aerion.v1'));
    await open.click();
    const flighty = await readFile('test/fixtures/flighty-synthetic.csv', 'utf8');
    await upload('history.csv', 'text/csv', flighty);
    await dialog.getByText(/MU123 W B-TEST 23:00 2025-01-02 01:30/).waitFor();
    await dialog.getByText(/Ignored columns.*PNR.*Extra/).waitFor();
    await upload('broken.csv', 'text/csv', flighty.replace('From', 'Origin'));
    await dialog.getByText('Missing required Flighty column From').waitFor();
    assert.equal(await dialog.getByRole('button', { name: /Propose changes/ }).count(), 0);
    assert.equal(await page.evaluate(() => localStorage.getItem('aerion.v1')), before);
    const lines = Array.from({ length: 21 }, (_, i) => '2025-01-01,PVG,HKG,CX' + i);
    await upload('flights.csv', 'text/csv', ['date,from,to,flightNumber', ...lines, lines[0]].join('\n'));
    await dialog.getByText(/New 21.*Duplicates 1/).waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem('aerion.v1')), before);
    await dialog.getByRole('button', { name: /Propose changes/ }).click();
    const queue = page.locator('section.panel').filter({ has: page.getByRole('heading', { name: 'Pending changes' }) });
    const approve = queue.getByRole('button', { name: 'Approve and save' });
    await approve.waitFor();
    assert.ok(await approve.isDisabled());
    await queue.getByRole('button', { name: 'Next', exact: true }).click();
    await queue.getByText(/Item 21/).waitFor();
    page.once('dialog', d => d.accept());
    await approve.click();
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('aerion.v1')).flights.length === 21);
    const saved = await page.evaluate(() => localStorage.getItem('aerion.v1'));
    await page.locator('#nav a[href="#/settings"]').click();
    await open.click();
    await upload('backup.json', 'application/json', saved);
    await dialog.getByText('flights · 21 → 21').waitFor();
    await dialog.getByRole('button', { name: 'Close' }).click();
    assert.equal(await page.evaluate(() => localStorage.getItem('aerion.v1')), saved);
    assert.ok(documents.every(path => path === '/next.html'), documents.join(', '));
  } finally {
    await context.close();
  }
}

async function nativeLedgerJourney(browser, url) {
  const context = await browser.newContext({
    locale: 'en-US', serviceWorkers: 'block', viewport: { width: 390, height: 844 },
  });
  try {
    const page = await context.newPage();
    // #305: a one-shot dialog handler registered before a click can be spent by
    // a dialog the journey did not expect, and a save the product refused used
    // to surface as a 30 s locator timeout on the row with none of the
    // product's own words in the log. Every dialog, page error and console
    // error is recorded here for the diagnosis below; a site that expects a
    // dialog states which one it expects, and an unexpected dialog is
    // dismissed — which is what Playwright does with no handler at all.
    const dialogs = [];
    const waiting = [];
    const errors = [];
    page.on('dialog', d => {
      dialogs.push({ type: d.type(), message: d.message() });
      const next = waiting.shift();
      const answer = next ? next(d) : d.dismiss();
      // A dialog that is answered while the context closes must not become an
      // unhandled rejection that ends the whole suite.
      answer.catch(error => errors.push('dialog: ' + error.message));
    });
    page.on('pageerror', e => errors.push('pageerror: ' + e.message));
    page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
    // A dialog that opens during a click blocks that click until it is
    // answered, so the handler answers it and the promise only reports what was
    // answered. Resolving the promise first and answering afterwards deadlocks
    // the click, and the journey then fails as a 30 s click timeout.
    const confirmThen = async (what, action) => {
      const asked = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(
          'no dialog within 10000 ms for ' + what + '; seen: ' + JSON.stringify(dialogs))), 10000);
        waiting.push(async d => {
          clearTimeout(timer);
          const seen = { type: d.type(), message: d.message() };
          if (seen.type !== 'confirm') {
            await d.dismiss();
            reject(new Error(what + ' expected a confirmation, got ' + seen.type + ': ' + seen.message));
            return;
          }
          await d.accept();
          resolve(seen);
        });
      });
      // A click that throws first must not leave this rejection unhandled.
      asked.catch(() => {});
      await action();
      return asked;
    };
    const diagnose = async (what, error) => {
      const stored = await page.evaluate(() => {
        const raw = localStorage.getItem('aerion.v1');
        if (!raw) return null;
        const state = JSON.parse(raw);
        const leg = (state.flights || []).find(f => f.flightNumber === 'CX123');
        return leg
          ? { aircraftActual: leg.aircraftActual, aircraftPlanned: leg.aircraftPlanned, status: leg.status,
            experience: leg.experience, revision: leg.revision }
          : { flights: (state.flights || []).length };
      }).catch(() => null);
      const matches = await row.getByText(/B789/).evaluateAll(els => els.map(el => ({
        tag: el.tagName, className: el.className, visible: el.getClientRects().length > 0,
      }))).catch(() => null);
      const shot = '.tmp/next-smoke-ledger-' + Date.now() + '.png';
      await mkdir('.tmp', { recursive: true }).catch(() => {});
      await page.screenshot({ path: shot }).catch(() => {});
      return [
        what + ': ' + error.message,
        'dialogs: ' + JSON.stringify(dialogs),
        'errors: ' + JSON.stringify(errors),
        'stored leg: ' + JSON.stringify(stored),
        'rows matching CX123: ' + (await row.count()),
        'row text: ' + JSON.stringify(await row.first().innerText().catch(() => null)),
        'B789 matches: ' + JSON.stringify(matches),
        'editor open: ' + (await dialog.count()),
        'editor problem: ' + JSON.stringify(await dialog.locator('[role=alert]').innerText().catch(() => null)),
        'status line: ' + JSON.stringify(await page.locator('#status').innerText().catch(() => null)),
        'screenshot: ' + shot,
      ].join('\n');
    };
    await page.route('**/healthz', route => route.fulfill({ status: 404, body: '' }));
    const documents = [];
    let editorRequests = 0;
    page.on('request', request => {
      if (new URL(request.url()).pathname.endsWith('/next/flight-editor.mjs')) editorRequests++;
      if (request.resourceType() === 'document') documents.push(new URL(request.url()).pathname);
    });
    await page.goto(url + '/next.html#/flights');
    const dialog = page.locator('dialog.leg-editor');
    const field = name => dialog.locator('[name="' + name + '"]');
    const save = dialog.getByRole('button', { name: 'Save flight' });
    const row = page.locator('#view .row').filter({ hasText: 'CX123' });
    const edit = row.getByRole('button', { name: 'Edit' });
    await page.getByRole('button', { name: 'Add flight' }).waitFor();
    assert.equal(editorRequests, 0, 'opening Flights should not fetch the editor');
    await page.getByRole('button', { name: 'Add flight' }).click();
    await dialog.locator('.flight-extras summary').click();
    assert.equal(editorRequests, 1, 'the first edit loads the editor once');
    for (const [name, value] of Object.entries({
      date: '2025-01-01', from: 'PVG', to: 'HKG', flightNumber: 'CX123', aircraftPlanned: 'A359',
      departureTime: '23:55', departureZone: 'Asia/Shanghai', arrivalDate: '2025-01-02',
      arrivalTime: '02:25', arrivalZone: 'Asia/Hong_Kong', seat: '2A',
    })) await field(name).fill(value);
    await dialog.locator('[name=from][role=combobox]').waitFor();
    await field('from').fill('Pudong');
    await dialog.locator('[role=option][data-code=PVG]').click();
    assert.equal(await field('from').inputValue(), 'PVG');
    await field('aircraftPlanned').fill('A359');
    await field('aircraftPlanned').press('ArrowDown');
    await field('aircraftPlanned').press('Enter');
    assert.equal(await field('aircraftPlanned').inputValue(), 'A359');
    assert.equal(await field('aircraftActual').inputValue(), '');
    await field('status').selectOption('scheduled');
    assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await save.click();
    await edit.waitFor();
    await page.reload();
    // #205 slice 1: one flight's read-only detail is a route. The deep link
    // survives a reload, offers no write control even in this writable
    // session, and Back from it returns to the list with the typed search.
    const legId = await page.evaluate(() => JSON.parse(localStorage.getItem('aerion.v1')).flights[0].id);
    await page.getByRole('button', { name: 'Add flight' }).click();
    const shortcuts = dialog.locator('.route-shortcuts');
    await shortcuts.locator('summary').click();
    await shortcuts.getByRole('button', { name:'Return HKG → PVG' }).click();
    assert.equal(await field('from').inputValue(), 'HKG');
    assert.equal(await field('to').inputValue(), 'PVG');
    for (const key of ['flightNumber', 'seat', 'aircraftPlanned', 'departureTime', 'arrivalDate'])
      assert.equal(await field(key).inputValue(), '');
    assert.equal(await field('status').inputValue(), 'unknown');
    await field('from').fill('');
    assert.ok(await shortcuts.isHidden());
    await field('to').fill('');
    await shortcuts.locator('summary').click();
    await shortcuts.getByRole('button', { name:'PVG → HKG', exact:true }).click();
    await dialog.locator('.flight-extras summary').click();
    for (const [name, value] of Object.entries({
      date: '2025-01-01', flightNumber: 'CX0123', seat: '9B', note: 'window view',
    })) await field(name).fill(value);
    await save.click();
    const review = dialog.locator('.duplicate-review');
    const apply = review.getByRole('button', { name:'Apply selected changes' });
    await apply.waitFor();
    assert.ok(await apply.isDisabled());
    await review.getByLabel(/Seat/).check();
    await field('note').fill('updated view');
    assert.ok(await review.isHidden());
    await save.click();
    await review.getByLabel(/Private note/).check();
    assert.equal(await review.getByLabel(/Seat/).isChecked(), false);
    await apply.click();
    await dialog.waitFor({state:'detached'});
    await page.reload();
    await edit.waitFor();
    const records = await page.evaluate(() => JSON.parse(localStorage.getItem('aerion.v1')).flights);
    assert.equal(records.length, 1);
    assert.equal(records[0].id, legId);
    assert.equal(records[0].seat, '2A');
    assert.equal(records[0].status, 'scheduled');
    assert.equal(records[0].note, 'updated view');
    const detailLink = '#/flights/' + encodeURIComponent(legId);
    const detail = page.locator('#view .flight-detail');
    await page.goto(url + '/next.html' + detailLink);
    await detail.waitFor();
    assert.equal(await detail.locator('h2').innerText(), 'PVG → HKG');
    assert.match(await detail.innerText(), /Read-only view: this page offers no edit or delete\./);
    assert.equal(await detail.locator('button, input, select, textarea, form').count(), 0, 'the detail offers no write control');
    assert.equal(await detail.locator('dt').count(), 21, 'eighteen fields and three record facts');
    await page.reload();
    await detail.waitFor();
    assert.equal(await detail.locator('h2').innerText(), 'PVG → HKG', 'the deep link survives a reload');
    for (const width of [390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      assert.ok(await detail.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'no overflow at ' + width);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    // An id that matches no flight shows the way back instead of a blank page,
    // and the link works from the keyboard.
    await page.goto(url + '/next.html#/flights/not-a-flight');
    const missing = page.locator('#view .flight-detail.is-not-found');
    await missing.waitFor();
    assert.equal(await missing.locator('h2').innerText(), 'Flight not found');
    await missing.getByRole('link', { name: 'Back to Flights' }).focus();
    await page.keyboard.press('Enter');
    await edit.waitFor();
    // The list keeps its search: enter the route from the list, then go Back.
    const search = page.locator('#view input[type=search]');
    await search.fill('CX123');
    await page.evaluate(hash => { location.hash = hash; }, detailLink);
    await detail.waitFor();
    assert.equal(await detail.getByRole('link', { name: 'Back to Flights' }).getAttribute('href'), '#/flights');
    await page.goBack();
    await edit.waitFor();
    assert.equal(await search.inputValue(), 'CX123', 'Back from the detail restores the list with its search');
    // The same archive in a zh-CN browser: the page's own words are Chinese.
    const storage = await page.evaluate(() => Object.fromEntries(Object.entries(localStorage)));
    const zh = await browser.newContext({ locale: 'zh-CN', serviceWorkers: 'block', viewport: { width: 768, height: 900 } });
    try {
      await zh.addInitScript(entries => {
        if (!localStorage.getItem('aerion.v1')) for (const [key, value] of Object.entries(entries)) localStorage.setItem(key, value);
      }, storage);
      const zhPage = await zh.newPage();
      await zhPage.route('**/healthz', route => route.fulfill({ status: 404, body: '' }));
      await zhPage.goto(url + '/next.html' + detailLink);
      const zhDetail = zhPage.locator('#view .flight-detail');
      await zhDetail.waitFor();
      assert.equal(await zhDetail.locator('h2').innerText(), 'PVG → HKG');
      assert.match(await zhDetail.innerText(), /只读详情：此页面不提供编辑或删除。/);
      assert.equal(await zhDetail.getByRole('link', { name: '返回飞行档案' }).count(), 1);
      await zhPage.goto(url + '/next.html#/flights/not-a-flight');
      await zhPage.locator('#view .flight-detail.is-not-found').waitFor();
      assert.equal(await zhPage.locator('#view .flight-detail h2').innerText(), '找不到这个航班');
    } finally {
      await zh.close();
    }
    await edit.click();
    assert.equal(await field('arrivalDate').inputValue(), '2025-01-02');
    assert.equal(await field('arrivalZone').inputValue(), 'Asia/Hong_Kong');
    await field('aircraftActual').fill('B789');
    await field('status').selectOption('flown');
    // The status changes from scheduled to flown, so the editor asks the
    // traveller to confirm the flight before it writes.
    await confirmThen('a leg that becomes flown', () => save.click());
    // A save the product refuses keeps the editor open and states why, so the
    // row would never show the aircraft. Both waits fail here, with the
    // product's own words, instead of as a bare locator timeout.
    try {
      await dialog.waitFor({ state: 'detached', timeout: 10000 });
      await row.getByText(/B789/).filter({ visible: true }).first().waitFor({ timeout: 30000 });
    } catch (error) {
      throw new Error(await diagnose('the row never showed the saved aircraft', error));
    }
    const files = row.getByRole('button', { name: 'Files', exact: true });
    const payload = Buffer.from('%PDF-1.4\n%%EOF');
    await files.click();
    await dialog.locator('input[type=file]').setInputFiles({ name: 'pass.pdf', mimeType: 'application/pdf', buffer: payload });
    await dialog.getByRole('button', { name: 'Add file' }).click();
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('aerion.v1')).artifacts.length === 1);
    await page.getByRole('button', { name: 'Import or restore' }).click();
    const download = async name => {
      const ready = page.waitForEvent('download');
      await dialog.getByRole('button', { name, exact: true }).click();
      return readFile(await (await ready).path());
    };
    const zip = await download('Export private ZIP with files');
    await dialog.locator('input[type=file]').setInputFiles({ name: 'archive.zip', mimeType: 'application/zip', buffer: zip });
    await dialog.getByText('Verified files 1').waitFor();
    const oldId = await page.evaluate(() => JSON.parse(localStorage.getItem('aerion.v1')).artifacts[0].id);
    await confirmThen('replacing the browser archive', () =>
      dialog.getByRole('button', { name: 'Replace browser archive' }).click());
    await page.waitForFunction(id => JSON.parse(localStorage.getItem('aerion.v1')).artifacts[0].id !== id, oldId);
    await page.reload();
    await row.getByRole('button', { name: 'Files (1)', exact: true }).click();
    assert.deepEqual(await download('Download'), payload);
    await confirmThen('removing a file from the device', () =>
      dialog.getByRole('button', { name: 'Remove' }).click());
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('aerion.v1')).artifacts.length === 0);
    await page.goto(url + '/next.html#/today');
    await page.locator('.composer input[type=search]').fill('PVG HKG');
    await page.locator('input[type=file][accept*="application/pdf"]').first().setInputFiles({
      name: 'ticket.pdf', mimeType: 'application/pdf', buffer: payload,
    });
    await page.getByRole('button', { name: 'Attach to flight', exact: true }).click();
    await dialog.locator('input[type=search]').fill('cx123 2025-01-01');
    const pick = dialog.locator('select');
    assert.equal(await pick.inputValue(), '');
    await pick.selectOption({ index: 1 });
    await dialog.getByRole('button', { name: 'Save attachment' }).click();
    await dialog.waitFor({ state: 'detached' });
    assert.equal(await page.locator('.composer input[type=search]').inputValue(), 'PVG HKG');
    await page.goto(url + '/next.html#/flights');
    await page.reload();
    await row.getByRole('button', { name: 'Files (1)', exact: true }).click();
    assert.deepEqual(await download('Download'), payload);
    await confirmThen('removing the linked file', () => dialog.getByRole('button', { name: 'Remove' }).click());
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('aerion.v1')).artifacts.length === 0);
    await edit.click();
    assert.equal(await field('seat').inputValue(), '2A');
    assert.equal(await field('aircraftPlanned').inputValue(), 'A359');
    await confirmThen('deleting a flight', () =>
      dialog.getByRole('button', { name: 'Delete flight' }).click());
    await row.waitFor({ state: 'detached' });
    await page.reload();
    await page.getByRole('button', { name: 'Add flight' }).waitFor();
    assert.equal(await row.count(), 0);
    assert.ok(documents.every(path => path === '/next.html'), documents.join(', '));
  } finally {
    await context.close();
  }
}

async function nextFlightLongHorizonJourney(browser, url) {
  const errors = [];
  const ledger = await browser.newPage({ locale: 'zh-CN' });
  ledger.setDefaultTimeout(10000);
  await ledger.goto(url + '/classic.html#/ledger');
  const form = ledger.locator('#flight-form');
  await form.waitFor();
  const legs = [
    { date: '2030-07-15', from: 'PVG', to: 'HKG', status: 'scheduled', number: 'MU5201', airline: 'MU', operatingCarrier: 'MU', aircraftPlanned: 'B789' },
    { date: '2030-08-15', departureTime: '12:00', departureZone: 'Asia/Shanghai', from: 'HKG', to: 'PEK', status: 'scheduled', number: 'CX5202', airline: 'CX', operatingCarrier: 'CX', aircraftPlanned: 'A339' },
  ];
  for (const leg of legs) {
    for (const [field, value] of Object.entries(leg)) {
      if (field === 'status') continue;
      await form.locator('[name=' + field + ']').fill(value);
    }
    await form.locator('[name=status]').selectOption('scheduled');
    const saved = ledger.waitForResponse((r) => r.url() === url + '/api/state' && r.request().method() === 'POST');
    await form.locator('button[type=submit]').click();
    assert.ok((await saved).ok());
    await ledger.waitForFunction(() => document.querySelector('#flight-form [name=date]').value === '');
  }
  await ledger.close();
  const open = async (time, tag) => {
    const context = await browser.newContext({ locale: 'zh-CN', timezoneId: 'Asia/Shanghai', viewport: { width: 1440, height: 1000 } });
    const page = await context.newPage();
    page.on('pageerror', (e) => errors.push(tag + ': ' + e.message));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(tag + ': ' + m.text());
    });
    await page.clock.install({ time: new Date(time) });
    await page.addInitScript(() => {
      window.__scheduledDelays = [];
      const original = window.setTimeout;
      window.setTimeout = function (fn, delay, ...args) {
        window.__scheduledDelays.push(Number(delay) || 0);
        return original.call(this, fn, delay, ...args);
      };
    });
    await page.goto(url + '/');
    await page.locator('.lounge').waitFor();
    await page.locator('.boarding').waitFor();
    return { context, page };
  };
  // 2030-06-03 00:05 +08:00: the 2030-07-15 date-only leg is 42 days away.
  const day = await open('2030-06-03T00:05:00+08:00', 'long-day-only');
  let page = day.page;
  await page.locator('.boarding').filter({ hasText: 'MU5201' }).waitFor();
  assert.equal(await page.locator('.boarding .flight-precision').innerText(), '仅日期 · 起飞时间未记录');
  assert.match(await page.locator('.boarding').innerText(), /B789/);
  await page.locator('.apron canvas[data-finish="MU"]').waitFor();
  let globe = page.locator('.orb canvas');
  assert.equal(await globe.getAttribute('data-focus'), 'PVG');
  assert.equal(await globe.getAttribute('data-focus-source'), 'next-flight');
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.match(await page.locator('.boarding').innerText(), /MU5201/, '42-day date-only leg survives immediate timer firing');
  assert.equal(await page.locator('.apron').evaluate((el) => el.hidden), false);
  let delays = await page.evaluate(() => window.__scheduledDelays);
  assert.ok(delays.length > 0);
  assert.ok(delays.every((d) => d <= 2147483647), 'all delays capped: ' + delays.join(','));
  assert.ok(delays.includes(2147483647), '42-day boundary uses the capped delay: ' + delays.join(','));
  // The same scheduled leg is searchable in the archive but cannot count as flown.
  await page.goto(url + '/#/flights');
  const archiveSearch = page.locator('#view input[type="search"]');
  await archiveSearch.fill('pvg-hkg');
  const archiveSummary = page.locator('#view [role="status"]').filter({ hasText: 'PVG → HKG' });
  // This node also contains the earlier clock journey's timedLegs.
  const archiveRows = page.locator('#view .row');
  assert.match(await archiveSummary.innerText(), /已确认乘坐 0 \/ 3/);
  assert.equal(await archiveRows.count(), 3);
  for (const [number, planned] of [['MU5201', 'B789'], ['MU5103', 'B789'], ['MU5100', 'B77W']]) {
    const row = await archiveRows.filter({ hasText: number }).innerText();
    assert.ok(row.includes('计划机型 ' + planned));
    assert.ok(row.includes('实际机型未知'));
  }
  await page.getByRole('button', { name: '查看反向航线' }).click();
  assert.equal(await archiveSearch.inputValue(), 'HKG → PVG');
  assert.match(await page.locator('#view [role="status"]').filter({ hasText: 'HKG → PVG' }).innerText(), /已确认乘坐 0 \/ 1/);
  assert.match(await archiveRows.innerText(), /MU5102/);
  await archiveSearch.fill('PVG-LAX');
  assert.equal(await archiveRows.count(), 0);
  assert.match(await page.locator('#view').innerText(), /档案中没有此方向的记录/);
  await archiveSearch.fill('CX5202');
  assert.match(await page.locator('#view .row').innerText(), /HKG → PEK/);
  await day.context.close();
  // 2030-07-16 00:05 +08:00: the date-only leg expired at local midnight;
  // the 2030-08-15 12:00 timed leg is 30.5 days away.
  const timed = await open('2030-07-16T00:05:00+08:00', 'long-timed');
  page = timed.page;
  await page.locator('.boarding').filter({ hasText: 'CX5202' }).waitFor();
  assert.equal(await page.locator('.boarding .flight-precision').count(), 0);
  assert.match(await page.locator('.boarding').innerText(), /A339/);
  await page.locator('.apron canvas[data-finish="CX"]').waitFor();
  globe = page.locator('.orb canvas');
  assert.equal(await globe.getAttribute('data-focus'), 'HKG');
  assert.equal(await globe.getAttribute('data-focus-source'), 'next-flight');
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.match(await page.locator('.boarding').innerText(), /CX5202/, '30-day timed leg survives immediate timer firing');
  assert.equal(await page.locator('.apron').evaluate((el) => el.hidden), false);
  delays = await page.evaluate(() => window.__scheduledDelays);
  assert.ok(delays.length > 0);
  assert.ok(delays.every((d) => d <= 2147483647), 'all delays capped: ' + delays.join(','));
  assert.ok(delays.includes(2147483647), '30-day boundary uses the capped delay: ' + delays.join(','));
  await page.goto(url + '/#/flights');
  const board = page.locator('.departure-board');
  await board.waitFor();
  assert.equal(await board.locator('details').count(), 1);
  assert.match(await board.innerText(), /CX5202/);
  assert.match(await board.innerText(), /计划起飞还有/);
  await board.locator('summary').click();
  assert.match(await board.innerText(), /Asia\/Shanghai/);
  for (const width of [390, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    assert.ok(await board.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  }
  await board.getByRole('button', { name: '搜索档案' }).click();
  const query = page.locator('#view input[type=search]');
  assert.ok(await query.evaluate(el => el === document.activeElement));
  await query.fill('CX5202');
  assert.ok(await board.isHidden());
  await query.fill('');
  await board.waitFor();
  await page.clock.setSystemTime(new Date('2030-08-16T00:05:00+08:00'));
  await page.clock.fastForward(61000);
  await board.waitFor({ state: 'hidden' });
  await page.goto(url + '/#/favorites');
  await page.setViewportSize({ width: 390, height: 844 });
  const compare = page.locator('.booking-compare');
  await compare.locator('summary').click();
  await compare.locator('[name=operatingCarrier0]').selectOption('MU');
  await compare.locator('[name=aircraftPlanned0]').selectOption('B789');
  await compare.locator('[name=operatingCarrier1]').selectOption('CX');
  await compare.locator('[type=submit]').click();
  assert.equal(await compare.locator('.booking-result').count(), 2);
  assert.match(await compare.locator('.booking-result').first().innerText(), /MU \/ B789/);
  assert.match(await compare.locator('.booking-result').last().innerText(), /待核对/);
  assert.ok(await compare.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await compare.locator('[name=aircraftPlanned1]').selectOption('A359');
  assert.equal(await compare.locator('.booking-result').count(), 0);
  await compare.locator('[type=reset]').click();
  assert.equal(await compare.locator('[name=operatingCarrier0]').inputValue(), '');
  await timed.context.close();
  assert.deepEqual(errors, []);
  console.log('PASS next-flight long-horizon (42-day date-only, 30-day timed, capped timers)');
}


// #184: one labelled home research composer, native form/keyboard paths and
// the shortcut lifecycle across route changes on an isolated disposable node.
async function homeComposerJourney(browser, url) {
  const errors = [];
  const posts = [];
  const context = await browser.newContext({ locale: 'zh-CN', timezoneId: 'Asia/Shanghai', viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('request', (r) => {
    if (r.method() === 'POST') posts.push(new URL(r.url()).pathname);
  });
  try {
    await page.goto(url + '/');
    await page.locator('.lounge').waitFor();
    await page.locator('.composer').waitFor();
    assert.equal(await page.locator('.ask').count(), 0, 'no duplicate Ask bar on home');
    assert.equal(await page.locator('.composer').evaluate((el) => el.tagName), 'FORM', 'composer is a form');
    assert.equal(await page.locator('.composer').getAttribute('aria-label'), '航空助手');
    assert.equal(await page.locator('.composer input').count(), 1);
    const input = page.locator('.composer input');
    assert.equal(await input.getAttribute('type'), 'search');
    assert.equal(await input.getAttribute('aria-label'), '航空研究问题');
    assert.equal(await input.getAttribute('maxlength'), '160');
    assert.equal(await page.locator('.composer button[type=submit]').count(), 1);
    assert.equal(await page.locator('.composer button[type=button]').count(), 3);
    assert.deepEqual(
      await page.locator('.composer button[type=button]').evaluateAll((nodes) => nodes.map((n) => n.getAttribute('aria-label'))),
      ['选择图片', '选择文档', '语音输入'],
    );
    const voice = page.locator('.composer button[aria-haspopup=dialog]');
    await input.fill('PVG');
    await voice.click();
    assert.equal(await page.locator('.dictation .record-toggle svg').count(), 1);
    assert.equal(await page.locator('.dictation .record-toggle').getAttribute('aria-pressed'), 'false');
    const review = page.locator('dialog.dictation textarea');
    assert.equal(await review.inputValue(), 'PVG');
    await review.fill('PVG HKG');
    await page.keyboard.press('Escape');
    assert.equal(await input.inputValue(), 'PVG');
    await voice.click();
    await review.fill('PVG HKG');
    await page.locator('dialog.dictation').getByText('填入文字').click();
    assert.equal(await input.inputValue(), 'PVG HKG');
    assert.equal(await page.locator('dialog.dictation').count(), 0);
    // Feed a short Web Audio signal to the real browser codec without
    // granting access to a person's microphone or contacting an ASR service.
    await page.evaluate(async () => {
      const { mountRecorder } = await import('./next/recorder.mjs');
      const audio = new AudioContext();
      await audio.resume();
      const sink = audio.createMediaStreamDestination();
      const tone = audio.createOscillator();
      tone.connect(sink);
      tone.start();
      const host = document.createElement('section');
      host.id = 'codec-test';
      document.body.append(host);
      const recorder = mountRecorder({
        host, mic: document.createElement('span'), say: (_, en) => en,
        make(tag, text) {
          const node = document.createElement(tag);
          if (text) node.textContent = text;
          return node;
        },
        blocked: () => false, onBusy() {}, acquire: async () => sink.stream,
      });
      window.releaseCodecTest = () => {
        recorder.clear();
        tone.stop();
        audio.close();
        host.remove();
        return sink.stream.getTracks().every(track => track.readyState === 'ended');
      };
    });
    const codec = page.locator('#codec-test');
    await codec.getByText('Record', { exact: true }).click();
    await codec.getByText('Recording 0:01').waitFor();
    await codec.getByText('Stop recording').click();
    const download = page.waitForEvent('download');
    await codec.getByText('Download', { exact: true }).click();
    assert.ok((await readFile(await (await download).path())).length > 0);
    await codec.getByText('Play', { exact: true }).click();
    await codec.getByText('Stop playback').waitFor();
    await codec.getByText('Play', { exact: true }).waitFor();
    await codec.getByText('Delete').click();
    assert.equal(await codec.getByText('Download', { exact: true }).isVisible(), false);
    assert.ok(await page.evaluate(() => window.releaseCodecTest()));
    await input.fill('');
    assert.equal(await page.locator('.composer button .glyph').count(), 4);
    assert.equal(await page.locator('.composer kbd').isVisible(), true, 'shortcut hint on desktop');
    // Geometry at the issue widths: the first row is the panorama (no empty
    // top strip), the welcome heading is not clipped, and brand/preferences
    // never intersect it.
    for (const [width, height] of [[390, 844], [768, 1024], [1024, 900], [1440, 900], [1366, 768]]) {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(60);
      const geo = await page.evaluate(() => {
        const box = (node) => node.getBoundingClientRect();
        const overlap = (a, b) => !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom);
        const h2 = document.querySelector('.welcome h2');
        const welcome = box(h2);
        return {
          first: document.querySelector('.lounge > :first-child').className,
          topGap: box(document.querySelector('.panorama')).top - box(document.querySelector('.lounge')).top,
          clipped: h2.scrollWidth > h2.clientWidth + 1 || welcome.right > innerWidth + 1,
          brand: overlap(welcome, box(document.querySelector('.brand'))),
          preferences: [...document.querySelectorAll('.tools .preference')].some((node) => overlap(welcome, box(node))),
          overflow: document.documentElement.scrollWidth > innerWidth + 1,
        };
      });
      assert.match(geo.first, /panorama/, 'panorama is the first home row at ' + width);
      assert.ok(geo.topGap <= 24, 'no empty top strip at ' + width + ': ' + geo.topGap);
      assert.equal(geo.clipped, false, 'welcome heading clipped at ' + width);
      assert.equal(geo.brand, false, 'brand intersects welcome heading at ' + width);
      assert.equal(geo.preferences, false, 'preferences intersect welcome heading at ' + width);
      assert.equal(geo.overflow, false, 'horizontal overflow at ' + width);
      if (width <= 940) assert.equal(await page.locator('.composer kbd').isVisible(), false, 'shortcut hint hidden on narrow screens');
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    // Shortcut modifiers/composition/repeat/key and unrelated editable guards.
    const focusBrand = () => page.locator('.brand').focus();
    await focusBrand();
    await page.keyboard.press('Control+K');
    assert.equal(await input.evaluate((el) => el === document.activeElement), true, 'Ctrl+K focuses the field');
    assert.equal(await input.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth;
    }), true, 'shortcut scrolls the field into view');
    await focusBrand();
    await page.keyboard.press('Meta+K');
    assert.equal(await input.evaluate((el) => el === document.activeElement), true, 'Cmd+K focuses the field');
    for (const patch of [
      { repeat: true },
      { isComposing: true },
      { shiftKey: true },
      { altKey: true },
      { metaKey: true, ctrlKey: true },
      { key: 'j' },
    ]) {
      await focusBrand();
      await page.evaluate((extra) => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true, ...extra }));
      }, patch);
      assert.equal(await input.evaluate((el) => el === document.activeElement), false, 'ignored shortcut: ' + JSON.stringify(patch));
    }
    await page.evaluate(() => {
      const other = document.createElement('input');
      other.id = 'unrelated-editable';
      document.body.append(other);
      other.focus();
    });
    await page.keyboard.press('Control+K');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'unrelated-editable', 'shortcut ignores unrelated editable');
    await page.evaluate(() => document.getElementById('unrelated-editable')?.remove());
    await page.locator('#scene-trigger').click();
    await page.locator('#scene-choices').waitFor({ state: 'visible' });
    await page.keyboard.press('Control+K');
    assert.equal(await input.evaluate((el) => el === document.activeElement), false, 'shortcut ignored while popover open');
    assert.equal(await page.locator('#scene-choices').evaluate((el) => el.matches(':popover-open')), true, 'popover stays open');
    await page.keyboard.press('Escape');
    await page.locator('#scene-choices').waitFor({ state: 'hidden' });
    await page.evaluate(() => {
      const dialog = document.createElement('dialog');
      dialog.id = 'shortcut-test-dialog';
      dialog.innerHTML = '<p>dialog</p><button type="button">inside</button>';
      document.body.append(dialog);
      dialog.showModal();
    });
    await page.locator('#shortcut-test-dialog button').focus();
    await page.keyboard.press('Control+K');
    assert.equal(await page.evaluate(() => document.activeElement?.closest('#shortcut-test-dialog') !== null), true, 'shortcut ignored while dialog open');
    await page.evaluate(() => {
      const dialog = document.getElementById('shortcut-test-dialog');
      dialog.close();
      dialog.remove();
    });
    // Whitespace keeps focus and does not navigate; IME composition does not submit.
    const beforeUrl = page.url();
    await input.fill('   ');
    await input.press('Enter');
    await page.waitForTimeout(80);
    assert.equal(page.url(), beforeUrl, 'whitespace does not navigate');
    assert.equal(await input.evaluate((el) => el === document.activeElement), true, 'whitespace keeps focus');
    await input.fill('');
    await input.press('Enter');
    assert.equal(page.url(), beforeUrl);
    assert.equal(await input.evaluate((el) => el === document.activeElement), true);
    const draft = '上海到伦敦宽体机旅行';
    await input.fill(draft);
    await page.evaluate(() => {
      document.querySelector('.composer input').dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
    });
    await input.press('Enter');
    await page.waitForTimeout(80);
    assert.equal(page.url(), beforeUrl, 'Enter during IME composition must not submit');
    await page.evaluate(() => {
      document.querySelector('.composer input').dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '上海到伦敦宽体机旅行' }));
    });
    const session = await (await fetch(url + '/api/session')).json();
    const auth = { Authorization: 'Bearer ' + session.token };
    const researchJobs = async () => (await fetch(url + '/api/research', { headers: auth })).json();
    const researchEvents = async (jobs) => {
      const all = {};
      for (const job of jobs) {
        const data = await (
          await fetch(url + '/api/research/' + job.id + '/events?limit=50', { headers: auth })
        ).json();
        all[job.id] = data.events.map((event) => [event.seq, event.kind, event.at]);
      }
      return all;
    };
    const jobsBefore = await researchJobs();
    const eventsBefore = await researchEvents(jobsBefore);
    // Language switch keeps the exact draft; one Enter opens the inline plan
    // editor on home with the exact draft text and no navigation or POST.
    await page.locator('#language-trigger').click();
    await page.locator('#language-choices button[data-value="en"]').click();
    await page.locator('#language-choices').waitFor({ state: 'hidden' });
    await page.getByLabel('Research question').waitFor();
    assert.equal(await page.locator('.composer input').inputValue(), draft, 'draft survives language render');
    assert.equal(await page.locator('.composer').getAttribute('aria-label'), 'Aerion Agent');
    const homeUrl = page.url();
    await page.evaluate(() => {
      window.__hashChanges = 0;
      addEventListener('hashchange', () => window.__hashChanges++);
    });
    await page.locator('.composer input').press('Enter');
    const homeReview = page.locator('.plan-home');
    await homeReview.locator('.plan-review').waitFor();
    assert.equal(page.url(), homeUrl, 'opening review stays on home');
    assert.equal(await page.evaluate(() => window.__hashChanges), 0, 'opening review does not navigate');
    assert.equal(await homeReview.getByLabel('Research goal').inputValue(), draft, 'draft handed to the inline editor exactly');
    assert.equal(await homeReview.getByLabel('Origin airports').inputValue(), '');
    assert.equal(await homeReview.getByLabel('Range (km)').inputValue(), '5000');
    assert.equal(await homeReview.locator('.plan-review-step').isHidden(), true, 'no review step before preview');
    assert.equal(await homeReview.locator('.plan-confirm').isDisabled(), true, 'confirm is disabled before preview');
    assert.equal(await page.evaluate(() => document.activeElement?.className), 'plan-heading', 'opening review moves focus to its heading');
    assert.deepEqual(posts, [], 'opening review makes no request');
    await homeReview.getByRole('button', { name: 'Cancel' }).click();
    await homeReview.locator('.plan-review').waitFor({ state: 'hidden' });
    assert.equal(page.url(), homeUrl, 'cancelling review stays on home');
    assert.equal(await page.locator('.composer input').inputValue(), draft, 'cancelling review keeps the question');
    assert.deepEqual(posts, [], 'cancelling review creates no job');
    await page.locator('.composer input').press('Enter');
    await homeReview.locator('.plan-review').waitFor();
    await homeReview.getByRole('button', { name: 'Draft a plan' }).click();
    await homeReview
      .locator('.plan-feedback')
      .filter({ hasText: 'Enter at least one departure airport.' })
      .waitFor();
    assert.equal(
      await homeReview.getByLabel('Origin airports').evaluate((node) => node === document.activeElement),
      true,
      'missing origin focuses its input',
    );
    assert.deepEqual(posts, [], 'validation makes no request');
    await homeReview.getByLabel('Origin airports').fill('HGH');
    const previewResponse = page.waitForResponse(
      (r) => r.url() === url + '/api/research/draft' && r.request().method() === 'POST',
    );
    await homeReview.getByRole('button', { name: 'Draft a plan' }).click();
    assert.ok((await previewResponse).ok());
    await homeReview.locator('.plan-review-step').waitFor();
    const confirm = homeReview.getByRole('button', { name: 'Confirm and submit research' });
    assert.equal(await confirm.isDisabled(), false);
    const summaryText = await homeReview.locator('.plan-summary').innerText();
    assert.match(summaryText, /HGH/);
    assert.equal(summaryText.includes('"origins"'), false, 'primary summary is human readable, not raw JSON');
    assert.equal(await homeReview.locator('details.plan-structured pre').count(), 1);
    assert.ok((await homeReview.locator('.plan-structured-body').textContent()).includes('"origins"'));
    assert.ok((await homeReview.locator('.plan-unknowns').innerText()).includes('No unknowns reported'));
    assert.deepEqual(posts.filter((path) => path === '/api/research'), [], 'preview alone creates no job');
    await homeReview.getByLabel('Research goal').fill(draft + ' revised');
    await homeReview.locator('.plan-review-step').waitFor({ state: 'hidden' });
    assert.equal(await homeReview.locator('.plan-summary').innerText(), '', 'editing clears stale results');
    assert.equal(await homeReview.locator('.plan-confirm').isDisabled(), true, 'editing after preview invalidates confirm');
    await homeReview.getByLabel('Research goal').fill(draft);
    const previewAgain = page.waitForResponse(
      (r) => r.url() === url + '/api/research/draft' && r.request().method() === 'POST',
    );
    await homeReview.getByRole('button', { name: 'Draft a plan' }).click();
    assert.ok((await previewAgain).ok());
    await homeReview.locator('.plan-review-step').waitFor();
    await confirm.focus();
    const createResponse = page.waitForResponse(
      (r) => r.url() === url + '/api/research' && r.request().method() === 'POST',
    );
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    const created = await createResponse;
    assert.ok(created.ok());
    const job = await created.json();
    await page.waitForTimeout(200);
    await homeReview.locator('.plan-success').waitFor();
    assert.equal(await homeReview.locator('.plan-success').getAttribute('data-job-id'), job.id);
    assert.equal(await homeReview.locator('.plan-success').getAttribute('data-status'), job.status);
    assert.ok((await homeReview.locator('.plan-success').innerText()).includes(job.id));
    assert.equal(posts.filter((path) => path === '/api/research').length, 1, 'double Enter creates exactly one job');
    const jobsAfter = await researchJobs();
    assert.equal(jobsAfter.length, jobsBefore.length + 1, 'one new job in the real list');
    assert.equal(jobsAfter.filter((row) => row.id === job.id).length, 1);
    const eventsAfter = await researchEvents(jobsAfter);
    for (const oldJob of jobsBefore) {
      assert.deepEqual(eventsAfter[oldJob.id], eventsBefore[oldJob.id], 'existing job events are unchanged');
    }
    assert.equal(eventsAfter[job.id][0][1], 'research.enqueued');
    const timelineLink = homeReview.locator('.plan-success .plan-timeline-link');
    assert.equal(await timelineLink.getAttribute('href'), '#/explore');
    await timelineLink.click();
    await page.waitForFunction(() => location.hash === '#/explore');
    await page.locator('.event-kind').first().waitFor();
    // The badge is the readable name for the server's kind; the row also
    // carries the trigger and interval from the event payload.
    assert.equal(await page.locator('.event-kind').first().innerText(), 'Enqueued');
    const enqueuedRow = await page
      .locator('.event-kind')
      .first()
      .evaluate((node) => node.parentElement.innerText);
    assert.ok(enqueuedRow.includes('manual'), 'enqueued event renders its payload detail');
    assert.equal(page.url() === homeUrl, false, 'timeline link opens Explore');
    // Direct history runs only on explicit submit, outside the itinerary shortlist.
    const historyPanel = page.locator('details.panel').filter({ has: page.locator('.plan-history-results') });
    await historyPanel.locator('summary').first().click();
    for (const [name, value] of Object.entries({
      origin: 'PVG', destination: 'LAX', dateFrom: '2027-02-01', dateTo: '2027-02-28',
    })) await historyPanel.locator('[name="' + name + '"]').fill(value);
    await historyPanel.locator('button').click();
    const records = historyPanel.locator('.plan-history-results');
    await records.getByText(/bts-t100-intl:.*:PVG:LAX:/).first().waitFor();
    assert.ok((await records.innerText()).includes('2027-02-01'));
    const previousSize = page.viewportSize();
    for (const width of [390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      assert.ok(await historyPanel.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'history fits ' + width);
    }
    await page.setViewportSize(previousSize);
    await historyPanel.locator('[name="destination"]').fill('ICN');
    assert.equal(await records.innerText(), '');
    await historyPanel.locator('button').click();
    await historyPanel.getByText(/美国以外|outside the US/).waitFor();
    assert.equal(await records.locator('details').count(), 0);
    await page.locator('#nav a[href="#/today"]').click();
    await page.locator('.lounge').waitFor();
    assert.equal(await page.locator('.composer input').inputValue(), draft, 'returning home keeps the question');
    assert.equal(await page.locator('.plan-home').isHidden(), true);
    // Three home/Atlas round trips: one shortcut focuses exactly one field.
    for (let trip = 0; trip < 3; trip++) {
      await page.locator('#nav a[href="#/today"]').click();
      await page.locator('.lounge').waitFor();
      await page.locator('#nav a[href="#/atlas"]').click();
      await page.locator('#view .panel').waitFor();
    }
    await page.locator('#nav a[href="#/today"]').click();
    await page.locator('.lounge').waitFor();
    assert.equal(await page.locator('.composer input').count(), 1);
    assert.equal(await page.locator('.ask').count(), 0);
    await page.evaluate(() => {
      window.__focusCalls = 0;
      const original = HTMLInputElement.prototype.focus;
      HTMLInputElement.prototype.focus = function (...args) {
        if (this.matches('.composer input')) window.__focusCalls++;
        return original.apply(this, args);
      };
    });
    await page.locator('.brand').focus();
    await page.keyboard.press('Control+K');
    assert.equal(await page.locator('.composer input').evaluate((el) => el === document.activeElement), true);
    assert.equal(await page.evaluate(() => window.__focusCalls), 1, 'one shortcut focuses one field after round trips');
    // The send button uses the same single form handler; attachment controls
    // are non-submitting type=button controls.
    await page.getByLabel('Research question').fill('PVG to LHR widebody');
    await page.evaluate(() => {
      window.__hashChanges = 0;
    });
    await page.locator('.composer button[type=submit]').click();
    await homeReview.locator('.plan-review').waitFor();
    assert.equal(await homeReview.getByLabel('Research goal').inputValue(), 'PVG to LHR widebody');
    assert.equal(await page.evaluate(() => window.__hashChanges), 0, 'send opens the inline editor without navigating');
    await homeReview.getByRole('button', { name: 'Cancel' }).click();
    await homeReview.locator('.plan-review').waitFor({ state: 'hidden' });
    assert.equal(await page.locator('.composer-paste').getAttribute('href'), '#/capture');
    await page.locator('.composer-paste').click();
    await page.locator('.itinerary textarea').fill('2024-03-01 PVG → HKG MU501');
    await page.locator('.itinerary').getByText('Preview', { exact: true }).click();
    const reviewed = await page.locator('.itinerary dl').innerText();
    await page.locator('.itinerary a.capture-review-more').click();
    await page.waitForFunction(() => location.hash === '#/capture');
    assert.equal(await page.locator('#view .capture-review dl').innerText(), reviewed);
    assert.match(await page.locator('#view textarea').first().inputValue(), /MU501/);
    assert.equal(
      posts.filter((path) => path === '/api/research').length,
      1,
      'only the one intentional confirmation created a research job',
    );
    assert.deepEqual(errors, []);
    console.log('PASS home composer: one form, native submit, IME/blank guards, dialog/popover shortcut guards, inline review preview/confirm/cancel, round trips');
  } finally {
    await context.close();
  }
}

// Scoped journey for #74: .ics and .pkpass files import as drafts with
// evidence on the device, no account and no network POST, and voice reports
// not-configured in a browser without speech support. Mailbox capture does
// not exist yet and must not appear either.
async function captureFileJourney(browser, url) {
  const errors = [];
  const posts = [];
  const context = await browser.newContext({ locale: 'zh-CN', timezoneId: 'Asia/Shanghai', viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  // This journey's premise is a browser WITHOUT speech support, but headless
  // Chromium can expose a configured SpeechRecognition (the engine-present
  // branch of src/next/dictation.mjs:99-101), which made the earlier
  // not-configured check always pass on this machine. Remove the engine
  // before page scripts run so the not-ready branch is reached
  // deterministically; the assertion below then tests exactly that branch.
  await page.addInitScript(() => {
    delete window.SpeechRecognition;
    delete window.webkitSpeechRecognition;
  });
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('request', (r) => {
    if (r.method() === 'POST') posts.push(new URL(r.url()).pathname);
  });
  try {
    await page.goto(url + '/next.html#/capture');
    await page.locator('.capture-file-input').waitFor();
    // Voice answers not-configured in this browser: the dictation engine is
    // gated behind a local speech pack that is not installed here. The
    // recorder's own note is a separate status; the dictation status is the
    // dialog's direct child. Only the not-ready texts count: the
    // engine-present texts ("Start to use the microphone", :100-101) are what
    // a configured browser shows, so accepting them here made the check
    // always pass. In the not-ready branch the start control is hidden
    // (src/next/dictation.mjs:93); assert that too, so a future regression
    // to the engine-present branch fails on the control, not only the text.
    // The start button is the dialog's own direct-child action row; the
    // recorder clip inside the dialog has action-row buttons of its own.
    const voice = page.locator('.action-row button[aria-haspopup=dialog]');
    await voice.click();
    await page.locator('dialog.dictation').waitFor();
    await page.waitForFunction(() => {
      const nodes = [...document.querySelectorAll('dialog.dictation > [role=status]')];
      const start = document.querySelector('dialog.dictation > .action-row button');
      return nodes.length === 1 && /^本机听写未就绪|^On-device dictation unavailable/.test(nodes[0].textContent)
        && start && start.hidden;
    });
    await page.keyboard.press('Escape');
    // Mailbox capture does not exist yet: no OAuth, no mail button.
    assert.equal(await page.getByText(/mailbox|邮箱授权|OAuth/).count(), 0, 'no mailbox capture surface exists');
    // An .ics file: choose with a real input event, no network POST.
    const ics = [
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Smoke//EN',
      'BEGIN:VEVENT',
      'SUMMARY:Flight MU 583',
      'DTSTART;TZID=Asia/Shanghai:20260301T0930',
      'DTEND;TZID=America/Los_Angeles:20260301T1630',
      'LOCATION:PVG to LAX',
      'DESCRIPTION:MU 583 Seat 12A Cabin Business',
      'STATUS:CONFIRMED',
      'END:VEVENT', 'END:VCALENDAR', '',
    ].join('\r\n');
    await page.locator('.capture-file-input').setInputFiles({ name: 'trip.ics', mimeType: 'text/calendar', buffer: Buffer.from(ics, 'utf8') });
    await page.locator('#view .capture-review').waitFor();
    const icsReview = await page.locator('#view .capture-review').innerText();
    assert.match(icsReview, /PVG/);
    assert.match(icsReview, /LAX/);
    assert.match(icsReview, /MU/);
    // Spans quote the uploaded file behind the disclosure.
    await page.locator('#view .capture-review details summary').first().click();
    assert.match(await page.locator('#view .capture-review').innerText(), /2026-03-01/);
    await page.locator('#view button', { hasText: '清除文件预览' }).click();
    // A .pkpass file: a real archive with a passenger name that must never
    // appear anywhere in the rendered review.
    const passJson = JSON.stringify({
      formatVersion: 1,
      relevantDate: '2026-03-01T09:30:00+08:00',
      boardingPass: {
        transitType: 'Air',
        headerFields: [{ key: 'flight', label: 'Flight', value: 'MU 583' }],
        primaryFields: [
          { key: 'origin', label: 'From', value: 'PVG' },
          { key: 'destination', label: 'To', value: 'LAX' },
        ],
        secondaryFields: [
          { key: 'date', label: 'Date', value: '2026-03-01' },
          { key: 'passenger-name', label: 'Passenger', value: 'ZHANG SAN' },
        ],
        auxiliaryFields: [
          { key: 'seat', label: 'Seat', value: '12A' },
          { key: 'cabin', label: 'Cabin', value: 'Business' },
        ],
      },
    }, null, 2);
    // The pkpass bytes are built with the product's own zip writer here in
    // Node (the node serves dist/, not src/): a real archive with the same
    // shape Apple Wallet writes.
    const { writeZip } = await import('../src/zip.mjs');
    const pkpass = writeZip([
      { name: 'pass.json', data: Buffer.from(passJson, 'utf8') },
      { name: 'manifest.json', data: Buffer.from('{}', 'utf8') },
    ]);
    await page.locator('.capture-file-input').setInputFiles({ name: 'pass.pkpass', mimeType: 'application/vnd.apple.pkpass', buffer: Buffer.from(pkpass) });
    await page.locator('#view .capture-review').waitFor();
    const view = await page.locator('#view').innerText();
    const review = await page.locator('#view .capture-review').innerText();
    assert.match(review, /PVG/);
    assert.match(review, /LAX/);
    assert.match(review, /MU/);
    assert.doesNotMatch(view, /ZHANG SAN/, 'the passenger name never reaches the view');
    assert.match(view, /登机牌 pass 文件|Boarding pass file/);
    // Filing proposes one change set via the existing pipeline (one POST to
    // /api/state); nothing leaves the device before the explicit save.
    const statePosts = posts.filter((path) => path === '/api/state').length;
    await page.locator('#view button', { hasText: /保存草稿|Save drafts/ }).click();
    await page.waitForFunction(() => !document.querySelector('#view .capture-review'));
    assert.equal(posts.filter((path) => path === '/api/state').length, statePosts + 1, 'saving files exactly one proposal');
    // An over-limit file is refused before it is read into memory: the
    // arrayBuffer() call is counted through a prototype patch, and an
    // oversized upload must leave the counter at zero.
    const oversized = Buffer.alloc(6 * 1024 * 1024, 0x20);
    await page.evaluate(() => {
      window.__captureReads = 0;
      const original = File.prototype.arrayBuffer;
      window.__restoreCaptureFileReads = () => { File.prototype.arrayBuffer = original; };
      File.prototype.arrayBuffer = function () {
        window.__captureReads += 1;
        return original.call(this);
      };
    });
    try {
      await page.locator('.capture-file-input').setInputFiles({ name: 'big.ics', mimeType: 'text/calendar', buffer: oversized });
      await page.waitForFunction(() => /文件超过 5 MB|exceeds the 5 MB/.test(document.body.textContent));
      assert.equal(await page.evaluate(() => window.__captureReads), 0, 'the oversized file was never read into memory');
    } finally {
      await page.evaluate(() => window.__restoreCaptureFileReads());
    }
    assert.equal(posts.filter((path) => path === '/api/state').length, statePosts + 1, 'the refusal files nothing');
    assert.deepEqual(errors, []);
    console.log('PASS capture files: .ics and .pkpass import on device, spans quote the file, passenger redacted, voice not configured, no mailbox, oversized upload refused before reading');
  } finally {
    await context.close();
  }
}
// Scoped journey for #183: the floating hint is hidden at rest, follows canvas
// hover/focus/touch state, never covers the flight card and leaves one Atlas
// action in the camera controls. Geometry and computed styles are asserted,
// not just text.
async function globeGuidanceJourney(browser, url) {
  const collect = (page, errors) => {
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
  };
  const waitHidden = (page) =>
    page.waitForFunction(() => {
      const node = document.querySelector('.hint');
      return !node || getComputedStyle(node).visibility === 'hidden';
    });
  const waitVisible = (page) =>
    page.waitForFunction(() => {
      const node = document.querySelector('.hint');
      return (
        node &&
        getComputedStyle(node).visibility === 'visible' &&
        Number(getComputedStyle(node).opacity) > 0
      );
    });
  const state = (page) =>
    page.locator('.hint').evaluate((node) => {
      const style = getComputedStyle(node);
      const rect = node.getBoundingClientRect();
      const globe = document.querySelector('.orb canvas').getBoundingClientRect();
      const card = document.querySelector('.boarding').getBoundingClientRect();
      const inside = (a, b) =>
        a.left >= b.left - 1 &&
        a.right <= b.right + 1 &&
        a.top >= b.top - 1 &&
        a.bottom <= b.bottom + 1;
      const overlap = !(
        rect.right <= card.left ||
        rect.left >= card.right ||
        rect.bottom <= card.top ||
        rect.top >= card.bottom
      );
      return {
        id: node.id,
        guidance: document.querySelector('.orb').dataset.guidance,
        visibility: style.visibility,
        opacity: Number(style.opacity),
        pointerEvents: style.pointerEvents,
        transition: style.transitionDuration,
        text: node.textContent.trim(),
        links: node.querySelectorAll('a').length,
        describedBy: document.querySelector('.orb canvas').getAttribute('aria-describedby'),
        insideGlobe: inside(rect, globe),
        overlapsCard: overlap,
      };
    });
  const boxes = (page) =>
    page.evaluate(() => {
      const box = (selector) => {
        const rect = document.querySelector(selector).getBoundingClientRect();
        return [rect.left, rect.top, rect.width, rect.height];
      };
      return { globe: box('.orb canvas'), collection: box('.museum') };
    });
  const centre = async (page) => {
    const box = await page.locator('.orb canvas').boundingBox();
    return { x: box.x + box.width / 2, y: box.y + box.height * 0.42 };
  };
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  collect(page, errors);
  try {
    await page.goto(url + '/');
    await page.locator('.lounge').waitFor();
    await page.locator('.orb canvas[data-surface="texture"]').waitFor();
    assert.equal(await page.locator('.camera-tools').getByRole('link', { name: '航空地图' }).count(), 1);
    assert.equal(await page.locator('.camera-tools a[href="#/atlas"]').count(), 1);
    assert.equal(await page.locator('.camera-tools').getByRole('link').count(), 1);
    assert.equal(await page.locator('.hint a').count(), 0);
    assert.equal(await page.locator('.ask').count(), 0, 'no duplicate Ask bar');
    assert.equal(await page.locator('form.composer').count(), 1);
    assert.equal(await page.locator('.camera-tools').getByRole('button', { name: '重置视角' }).count(), 1);
    assert.equal(await page.locator('.camera-tools').getByRole('button', { name: '放大' }).count(), 1);
    assert.equal(await page.locator('.camera-tools').getByRole('button', { name: '缩小' }).count(), 1);
    const layer = page.locator('.camera-tools').getByRole('button', { name: /机场图层/ });
    assert.equal(await layer.count(), 1);
    assert.equal(await layer.getAttribute('aria-pressed'), 'true');
    for (const width of [390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 950 });
      await page.evaluate(() => {
        document.activeElement?.blur();
        window.scrollTo(0, 0);
      });
      await page.mouse.move(4, 4);
      await waitHidden(page);
      assert.equal(await page.locator('.hint:visible').count(), 0, 'rest hint visible at ' + width);
      const rest = await state(page);
      assert.equal(rest.guidance, 'hidden');
      assert.equal(rest.visibility, 'hidden');
      assert.equal(rest.opacity, 0);
      assert.equal(rest.pointerEvents, 'none');
      assert.equal(rest.links, 0);
      assert.equal(rest.describedBy, rest.id);
      assert.match(rest.id, /^globe-guidance-\d+$/);
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
    const card = await page.locator('.boarding').boundingBox();
    await page.mouse.move(card.x + card.width / 2, card.y + card.height / 2);
    await page.waitForTimeout(300);
    assert.equal(await page.locator('.hint:visible').count(), 0, 'flight card hover revealed hint');
    const before = await boxes(page);
    const point = await centre(page);
    await page.mouse.move(point.x, point.y);
    await waitVisible(page);
    assert.equal(await page.locator('.hint:visible').count(), 1);
    let current = await state(page);
    assert.equal(current.guidance, 'visible');
    assert.equal(current.text, '点击地球启用滚轮缩放');
    assert.equal(current.insideGlobe, true);
    assert.equal(current.overlapsCard, false);
    assert.match(current.transition, /0\.18s/);
    assert.deepEqual(await boxes(page), before);
    await page.mouse.move(card.x + card.width / 2, card.y + card.height / 2);
    await waitHidden(page);
    assert.equal(await page.locator('.hint:visible').count(), 0, 'leaving canvas kept hint visible');
    await page.mouse.move(4, 4);
    await page.locator('.tools .preference').last().focus();
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'CANVAS');
    await waitVisible(page);
    assert.equal(await page.locator('.hint:visible').count(), 1);
    current = await state(page);
    assert.equal(current.guidance, 'visible');
    assert.match(current.text, /方向键旋转/);
    assert.match(current.text, /\+ \/ -/);
    assert.match(current.text, /Home/);
    assert.equal(current.insideGlobe, true);
    await page.keyboard.press('Escape');
    await waitHidden(page);
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'CANVAS');
    assert.equal(await page.locator('.hint:visible').count(), 0);
    await page.locator('.tools .preference').last().focus();
    await page.keyboard.press('Tab');
    await waitVisible(page);
    assert.equal(await page.locator('.hint:visible').count(), 1, 'Escape did not clear on refocus');
    await page.keyboard.press('Escape');
    await waitHidden(page);
    await page.evaluate(() => {
      document.activeElement?.blur();
      window.scrollTo(0, 0);
    });
    const wheelPoint = await centre(page);
    await page.mouse.move(wheelPoint.x, wheelPoint.y);
    await waitVisible(page);
    await page.evaluate(() => {
      window.__guidancePixels = document.querySelector('.orb canvas').toDataURL();
    });
    await page.mouse.wheel(0, -200);
    await page.waitForTimeout(300);
    assert.equal(
      await page.evaluate(() => window.__guidancePixels === document.querySelector('.orb canvas').toDataURL()),
      true,
      'wheel before focus changed the camera',
    );
    await page.evaluate(() => window.scrollTo(0, 0));
    const clickPoint = await centre(page);
    await page.mouse.move(clickPoint.x, clickPoint.y);
    await page.mouse.click(clickPoint.x, clickPoint.y);
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'CANVAS');
    await waitVisible(page);
    current = await state(page);
    assert.equal(current.text, '拖动旋转 · 滚轮缩放');
    await page.evaluate(() => {
      window.__guidancePixels = document.querySelector('.orb canvas').toDataURL();
    });
    await page.mouse.wheel(0, -240);
    await page.waitForFunction(
      () => window.__guidancePixels !== document.querySelector('.orb canvas').toDataURL(),
    );
    await page.mouse.move(card.x + card.width / 2, card.y + card.height / 2);
    await waitHidden(page);
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'CANVAS');
    assert.equal(await page.locator('.hint:visible').count(), 0, 'mouse focus kept hint open');
    current = await state(page);
    const firstId = current.id;
    const atlas = page.locator('.camera-tools').getByRole('link', { name: '航空地图' });
    await atlas.click();
    await page.locator('#nav a[aria-current="page"][href="#/atlas"]').waitFor();
    assert.equal(await page.evaluate(() => location.hash), '#/atlas');
    assert.equal(await page.locator('.lounge').count(), 0);
    assert.equal(await page.locator('.hint').count(), 0);
    await page.goBack();
    await page.locator('.lounge').waitFor();
    await page.waitForFunction(
      (id) => {
        const node = document.querySelector('.hint');
        return node && node.id !== id && node.id.startsWith('globe-guidance-');
      },
      firstId,
    );
    const returned = await state(page);
    assert.notEqual(returned.id, firstId);
    assert.equal(returned.describedBy, returned.id);
    assert.equal(returned.guidance, 'hidden');
    assert.equal(returned.visibility, 'hidden');
    await page.locator('.camera-tools').getByRole('link', { name: '航空地图' }).click();
    await page.locator('#nav a[aria-current="page"][href="#/atlas"]').waitFor();
    await page.goBack();
    await page.locator('.lounge').waitFor();
    assert.equal(await page.locator('.orb canvas').count(), 1);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const reduced = await state(page);
    assert.equal(reduced.transition, '0s');
    const reducedPoint = await centre(page);
    await page.mouse.move(reducedPoint.x, reducedPoint.y);
    await waitVisible(page);
    assert.equal((await state(page)).guidance, 'visible');
    assert.deepEqual(errors, []);
    console.log('PASS globe guidance hover, keyboard, Escape, wheel focus and Atlas back');
  } finally {
    await context.close();
  }
  const english = await browser.newContext({ locale: 'en-US', viewport: { width: 1440, height: 1000 } });
  const en = await english.newPage();
  const enErrors = [];
  collect(en, enErrors);
  try {
    await en.goto(url + '/');
    await en.locator('.lounge').waitFor();
    await en.locator('.orb canvas[data-surface="texture"]').waitFor();
    for (const width of [390, 768, 1024, 1440]) {
      await en.setViewportSize({ width, height: 950 });
      await en.evaluate(() => {
        document.activeElement?.blur();
        window.scrollTo(0, 0);
      });
      await en.mouse.move(4, 4);
      await waitHidden(en);
      assert.equal(await en.locator('.hint:visible').count(), 0, 'en rest hint visible at ' + width);
      assert.match(await en.locator('html').getAttribute('lang'), /^en/);
      const point = await centre(en);
      await en.mouse.move(point.x, point.y);
      await waitVisible(en);
      const current = await state(en);
      assert.equal(current.text, 'Click the globe to enable wheel zoom');
      assert.equal(current.insideGlobe, true);
      assert.equal(current.overlapsCard, false);
      assert.equal(current.guidance, 'visible');
      await en.mouse.move(4, 4);
      await waitHidden(en);
    }
    assert.deepEqual(enErrors, []);
  } finally {
    await english.close();
  }
  const touchContext = await browser.newContext({
    locale: 'zh-CN',
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  const touch = await touchContext.newPage();
  const touchErrors = [];
  collect(touch, touchErrors);
  try {
    await touch.goto(url + '/');
    await touch.locator('.lounge').waitFor();
    await touch.locator('.orb canvas[data-surface="texture"]').waitFor();
    assert.equal(await touch.locator('.hint:visible').count(), 0);
    await touch.locator('.tools .preference').last().focus();
    await touch.keyboard.press('Tab');
    assert.equal(await touch.evaluate(() => document.activeElement?.tagName), 'CANVAS');
    await waitVisible(touch);
    const keyboardOnTouch = await state(touch);
    assert.match(keyboardOnTouch.text, /方向键旋转/);
    assert.doesNotMatch(keyboardOnTouch.text, /滚轮|wheel|scroll/i);
    await touch.keyboard.press('Escape');
    await waitHidden(touch);
    assert.equal(await touch.evaluate(() => document.activeElement?.tagName), 'CANVAS');
    await touch.evaluate(() => document.activeElement?.blur());
    const tap = async () => {
      const point = await centre(touch);
      await touch.touchscreen.tap(point.x, point.y);
    };
    await tap();
    await waitVisible(touch);
    const tip = await state(touch);
    assert.doesNotMatch(tip.text, /滚轮|wheel|scroll/i);
    assert.match(tip.text, /拖动/);
    assert.match(tip.text, /\+ \/ -/);
    assert.equal(tip.pointerEvents, 'none');
    assert.equal(tip.insideGlobe, true);
    assert.equal(tip.overlapsCard, false);
    await touch.waitForTimeout(2700);
    await waitHidden(touch);
    assert.equal(await touch.locator('.hint:visible').count(), 0, 'touch tip did not time out');
    await tap();
    await touch.waitForTimeout(300);
    assert.equal(await touch.locator('.hint:visible').count(), 0, 'touch tip repeated');
    await touch.locator('#nav a[href="#/atlas"]').click();
    await touch.locator('#nav a[aria-current="page"][href="#/atlas"]').waitFor();
    await touch.locator('#nav a[href="#/today"]').click();
    await touch.locator('.lounge').waitFor();
    await touch.locator('.orb canvas[data-surface="texture"]').waitFor();
    await tap();
    await waitVisible(touch);
    await touch.locator('#nav a[href="#/atlas"]').click();
    await touch.locator('#nav a[aria-current="page"][href="#/atlas"]').waitFor();
    await touch.waitForTimeout(2700);
    assert.equal(await touch.locator('.hint').count(), 0, 'stale hint after route switch');
    assert.equal(await touch.locator('.lounge').count(), 0);
    assert.deepEqual(touchErrors, []);
    console.log('PASS globe guidance touch tip, timeout, route switch and English widths');
  } finally {
    await touchContext.close();
  }
}

// Scoped journey for #193: the globe owns one pointer, stays scroll-safe on
// touch, keeps browser zoom and keyboard zoom usable, cancels on lifecycle
// loss and leaves no frame or listener behind when the route remounts.
async function globeScrollSafeJourney(browser, url) {
  const errors = [];
  const collect = (page, tag) => {
    page.on('pageerror', (error) => errors.push(tag + ': ' + error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(tag + ': ' + message.text());
    });
  };
  const stateOf = (page) =>
    page.locator('canvas[data-globe]').evaluate((canvas) => ({
      lon: canvas.dataset.longitude,
      zoom: canvas.dataset.zoom,
      focus: canvas.dataset.focus,
      source: canvas.dataset.focusSource,
      leg: canvas.dataset.focusLeg,
      touchAction: getComputedStyle(canvas).touchAction,
      scrollY: window.scrollY,
    }));
  const centre = async (page) => {
    const box = await page.locator('canvas[data-globe]').boundingBox();
    return { x: box.x + box.width / 2, y: box.y + box.height * 0.42, box };
  };
  const waitLonChange = (page, previous) =>
    page.waitForFunction((prev) => {
      const canvas = document.querySelector('canvas[data-globe]');
      return canvas && canvas.dataset.longitude !== prev;
    }, previous);
  const waitZoom = (page, zoom) =>
    page.waitForFunction((value) => {
      const canvas = document.querySelector('canvas[data-globe]');
      return canvas && canvas.dataset.zoom === value;
    }, zoom);
  const waitHome = (page, home) =>
    page.waitForFunction((value) => {
      const canvas = document.querySelector('canvas[data-globe]');
      return canvas && canvas.dataset.longitude === value.lon && canvas.dataset.zoom === value.zoom;
    }, home);

  // Desktop: wheel, keyboard, pointer lifecycle, route remount and frame
  // disposal. A route change is fired synchronously here so the pending globe
  // animation frame is still pending when dispose() runs.
  const desktop = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 1000 } });
  const page = await desktop.newPage();
  collect(page, 'desktop');
  page.setDefaultTimeout(10000);
  await page.addInitScript(() => {
    const pending = new Set();
    const raf = window.requestAnimationFrame.bind(window);
    const caf = window.cancelAnimationFrame.bind(window);
    let cancelled = 0;
    let executed = 0;
    window.requestAnimationFrame = (callback) => {
      const id = raf((time) => {
        pending.delete(id);
        executed++;
        callback(time);
      });
      pending.add(id);
      return id;
    };
    window.cancelAnimationFrame = (id) => {
      if (pending.delete(id)) cancelled++;
      caf(id);
    };
    window.__rafInfo = () => ({ pending: pending.size, cancelled, executed });
  });
  try {
    await page.goto(url + '/');
    await page.locator('.lounge').waitFor();
    await page.locator('canvas[data-globe][data-surface="texture"]').waitFor();
    await page.waitForFunction(() => window.__rafInfo().pending === 0);
    const homeState = await stateOf(page);
    const cdp = await desktop.newCDPSession(page);
    const listenersOf = async (expression) => {
      const { result } = await cdp.send('Runtime.evaluate', { expression, objectGroup: 'globe-listeners' });
      const { listeners } = await cdp.send('DOMDebugger.getEventListeners', { objectId: result.objectId });
      await cdp.send('Runtime.releaseObjectGroup', { objectGroup: 'globe-listeners' });
      return listeners.map((listener) => listener.type).sort();
    };
    const snapshot = async () => ({
      canvas: await listenersOf("document.querySelector('canvas[data-globe]')"),
      window: await listenersOf('window'),
      document: await listenersOf('document'),
      selection: await page.locator('canvas[data-globe]').evaluate((canvas) => ({
        focus: canvas.dataset.focus,
        source: canvas.dataset.focusSource,
        leg: canvas.dataset.focusLeg,
      })),
    });

    // Unfocused wheel scrolls a scrollable page and does not move the globe.
    // The desktop home fits the viewport, so use the narrow layout for this
    // assertion, then restore the desktop width for the remaining checks.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => {
      document.activeElement?.blur();
      window.scrollTo(0, 0);
    });
    const wheelPoint = await centre(page);
    const beforeScroll = await stateOf(page);
    await page.mouse.move(wheelPoint.x, wheelPoint.y);
    await page.mouse.wheel(0, 300);
    await page.waitForFunction(() => window.scrollY > 0);
    const scrolled = await stateOf(page);
    assert.equal(scrolled.lon, beforeScroll.lon, 'unfocused wheel rotated the globe');
    assert.equal(scrolled.zoom, beforeScroll.zoom, 'unfocused wheel zoomed the globe');
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.waitForTimeout(100);
    await page.waitForFunction(() => window.__rafInfo().pending === 0);

    // Focused wheel zooms, but Ctrl/Meta+wheel is left to the browser.
    const clickPoint = await centre(page);
    await page.mouse.move(clickPoint.x, clickPoint.y);
    await page.mouse.click(clickPoint.x, clickPoint.y);
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'CANVAS');
    const beforeWheelZoom = await stateOf(page);
    await page.mouse.wheel(0, -240);
    await page.waitForFunction((zoom) => {
      const canvas = document.querySelector('canvas[data-globe]');
      return canvas && canvas.dataset.zoom !== zoom;
    }, beforeWheelZoom.zoom);
    const afterWheelZoom = await stateOf(page);
    assert.ok(parseFloat(afterWheelZoom.zoom) > parseFloat(beforeWheelZoom.zoom), 'focused wheel did not zoom');
    const ctrlMeta = await page.evaluate(() => {
      const canvas = document.querySelector('canvas[data-globe]');
      const before = canvas.dataset.zoom;
      const ctrl = new WheelEvent('wheel', { deltaY: -200, ctrlKey: true, bubbles: true, cancelable: true });
      const ctrlOk = canvas.dispatchEvent(ctrl);
      const meta = new WheelEvent('wheel', { deltaY: -200, metaKey: true, bubbles: true, cancelable: true });
      const metaOk = canvas.dispatchEvent(meta);
      return {
        ctrlOk,
        metaOk,
        ctrlPrevented: ctrl.defaultPrevented,
        metaPrevented: meta.defaultPrevented,
        before,
        after: canvas.dataset.zoom,
      };
    });
    assert.equal(ctrlMeta.ctrlPrevented, false, 'Ctrl+wheel was intercepted');
    assert.equal(ctrlMeta.metaPrevented, false, 'Meta+wheel was intercepted');
    assert.equal(ctrlMeta.ctrlOk, true);
    assert.equal(ctrlMeta.metaOk, true);
    assert.equal(ctrlMeta.after, ctrlMeta.before, 'Ctrl/Meta+wheel changed zoom');

    // Keyboard rotates, zooms and resets; zoom clamps at both ends; Tab leaves.
    await page.locator('.tools .preference').last().focus();
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'CANVAS');
    await page.keyboard.press('Home');
    await waitHome(page, homeState);
    await page.keyboard.press('ArrowRight');
    await waitLonChange(page, homeState.lon);
    await page.keyboard.press('Home');
    await waitHome(page, homeState);
    const plus = page.locator('.camera-tools').getByRole('button', { name: '放大' });
    const minus = page.locator('.camera-tools').getByRole('button', { name: '缩小' });
    await plus.click();
    await page.waitForFunction((zoom) => parseFloat(document.querySelector('canvas[data-globe]')?.dataset.zoom || '0') > zoom, parseFloat(homeState.zoom));
    await page.locator('canvas[data-globe]').focus();
    await page.keyboard.press('Home');
    await waitHome(page, homeState);
    await page.keyboard.press('+');
    await page.waitForFunction((zoom) => parseFloat(document.querySelector('canvas[data-globe]')?.dataset.zoom || '0') > zoom, parseFloat(homeState.zoom));
    await page.keyboard.press('Home');
    await waitHome(page, homeState);
    for (let i = 0; i < 12; i++) await page.keyboard.press('+');
    await waitZoom(page, '1.6');
    await page.keyboard.press('Home');
    await waitHome(page, homeState);
    for (let i = 0; i < 12; i++) await page.keyboard.press('-');
    await waitZoom(page, '0.7');
    await page.keyboard.press('Home');
    await waitHome(page, homeState);
    await page.locator('canvas[data-globe]').focus();
    await page.keyboard.press('Tab');
    assert.notEqual(await page.evaluate(() => document.activeElement?.tagName), 'CANVAS', 'Tab did not leave the globe');
    assert.notEqual(await page.evaluate(() => document.activeElement?.tagName), 'BODY');

    // Pointer lifecycle: lost capture, canvas/window blur and a hidden tab
    // each stop the active drag; the next drag still works.
    const dragUntilMove = async () => {
      await page.evaluate(() => {
        window.scrollTo(0, 0);
        const canvas = document.querySelector('canvas[data-globe]');
        canvas.addEventListener('pointerdown', (event) => {
          window.__lastPointerId = event.pointerId;
        }, { once: true });
      });
      const point = await centre(page);
      const start = await stateOf(page);
      await page.mouse.move(point.x, point.y);
      await page.mouse.down();
      await page.mouse.move(point.x + 52, point.y + 8, { steps: 4 });
      await waitLonChange(page, start.lon);
      return { point, lon: (await stateOf(page)).lon };
    };
    const assertDragFrozen = async (point, lon, label) => {
      await page.mouse.move(point.x + 150, point.y + 16, { steps: 4 });
      await page.waitForTimeout(100);
      assert.equal((await stateOf(page)).lon, lon, label);
    };
    let drag = await dragUntilMove();
    assert.equal(
      await page.evaluate(() => document.querySelector('canvas[data-globe]').hasPointerCapture(window.__lastPointerId)),
      true,
      'mouse drag uses pointer capture',
    );
    await page.evaluate(() => document.querySelector('canvas[data-globe]').releasePointerCapture(window.__lastPointerId));
    await page.waitForTimeout(50);
    const lostLon = (await stateOf(page)).lon;
    await assertDragFrozen(drag.point, lostLon, 'lostpointercapture did not cancel the drag');
    await page.mouse.up();
    let nextDrag = await dragUntilMove();
    assert.notEqual(nextDrag.lon, lostLon, 'drag after lostpointercapture did not work');
    await page.mouse.up();

    drag = await dragUntilMove();
    const blurLon = (await stateOf(page)).lon;
    await page.locator('.brand').focus();
    await page.waitForTimeout(50);
    await assertDragFrozen(drag.point, blurLon, 'canvas blur did not cancel the drag');
    await page.mouse.up();

    drag = await dragUntilMove();
    const windowBlurLon = (await stateOf(page)).lon;
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await page.waitForTimeout(50);
    await assertDragFrozen(drag.point, windowBlurLon, 'window blur did not cancel the drag');
    await page.mouse.up();

    drag = await dragUntilMove();
    const hiddenLon = (await stateOf(page)).lon;
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.waitForTimeout(50);
    await assertDragFrozen(drag.point, hiddenLon, 'hidden tab did not cancel the drag');
    await page.evaluate(() => {
      delete document.hidden;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    assert.equal(await page.evaluate(() => document.hidden), false);
    await page.mouse.up();

    await page.locator('.camera-tools').getByRole('button', { name: '重置视角' }).click();
    await waitHome(page, homeState);
    await page.waitForFunction(() => window.__rafInfo().pending === 0);
    const baseline = await snapshot();
    assert.ok(baseline.selection.focus, 'saved scheduled leg focuses the globe');
    assert.equal(baseline.selection.source, 'next-flight');
    assert.ok(baseline.selection.leg);
    assert.ok(baseline.canvas.includes('pointerdown'));
    assert.ok(baseline.canvas.includes('pointermove'));
    assert.ok(baseline.canvas.includes('pointerup'));
    assert.ok(baseline.canvas.includes('pointercancel'));
    assert.ok(baseline.canvas.includes('lostpointercapture'));
    assert.ok(baseline.window.includes('blur'));

    const navigateMidDrag = async (hash) => {
      await page.evaluate(() => window.scrollTo(0, 0));
      const point = await centre(page);
      const before = await stateOf(page);
      await page.mouse.move(point.x, point.y);
      await page.mouse.down();
      await page.mouse.move(point.x + 32, point.y + 5, { steps: 3 });
      await waitLonChange(page, before.lon);
      const transition = await page.evaluate((nextHash) => {
        const beforeRaf = window.__rafInfo();
        document.querySelector('canvas[data-globe]').dispatchEvent(new Event('toggle-airports'));
        const scheduled = window.__rafInfo().pending;
        history.replaceState(null, '', nextHash);
        window.dispatchEvent(new HashChangeEvent('hashchange'));
        return { scheduled, before: beforeRaf, after: window.__rafInfo() };
      }, hash);
      assert.ok(transition.scheduled >= 1, 'drag did not schedule a globe frame');
      assert.ok(transition.after.cancelled > transition.before.cancelled, 'dispose did not cancel the pending frame');
      await page.mouse.up();
    };

    await navigateMidDrag('#/atlas');
    await page.locator('#nav a[aria-current="page"][href="#/atlas"]').waitFor();
    await page.locator('canvas[data-globe][data-surface="texture"]').waitFor();
    await page.waitForFunction(() => window.__rafInfo().pending === 0);
    const atlasSnapshot = await snapshot();
    assert.deepEqual(atlasSnapshot.selection, baseline.selection, 'Atlas did not preserve the globe selection');
    for (const type of [
      'pointerdown',
      'pointermove',
      'pointerup',
      'pointercancel',
      'lostpointercapture',
      'blur',
      'keydown',
      'wheel',
      'toggle-airports',
    ]) {
      assert.ok(atlasSnapshot.canvas.includes(type), 'Atlas canvas listener missing: ' + type);
    }
    assert.equal(
      atlasSnapshot.canvas.filter((type) => type === 'pointerdown').length,
      1,
      'Atlas canvas has duplicate pointerdown listeners',
    );
    assert.ok(atlasSnapshot.window.includes('blur'));

    await navigateMidDrag('#/today');
    await page.locator('.lounge').waitFor();
    await page.locator('canvas[data-globe][data-surface="texture"]').waitFor();
    await page.waitForFunction(() => window.__rafInfo().pending === 0);
    const returned = await snapshot();
    assert.deepEqual(returned.selection, baseline.selection, 'returning home did not preserve the globe selection');
    assert.deepEqual(returned.canvas, baseline.canvas, 'home canvas listener set drifted');
    assert.deepEqual(returned.window, baseline.window, 'window listener set drifted on return');
    assert.deepEqual(returned.document, baseline.document, 'document listener set drifted on return');

    // Reduced motion keeps keyboard rotation and reset working.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.locator('canvas[data-globe]').focus();
    const beforeReduced = await stateOf(page);
    await page.keyboard.press('ArrowLeft');
    await waitLonChange(page, beforeReduced.lon);
    await page.keyboard.press('Home');
    await waitHome(page, homeState);
    assert.deepEqual(errors, []);
    console.log('PASS globe scroll-safe desktop: wheel, keyboard, zoom clamp, lifecycle, rAF dispose, remount listeners and selection');
  } finally {
    await desktop.close();
  }

  // Touch: a real Chromium touch context drives vertical scroll, horizontal
  // rotation, tap, a second pointer cancel, device rotation, Atlas and pinch.
  const touchContext = await browser.newContext({
    locale: 'zh-CN',
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  const touch = await touchContext.newPage();
  collect(touch, 'touch');
  try {
    await touch.goto(url + '/');
    await touch.locator('.lounge').waitFor();
    await touch.locator('canvas[data-globe][data-surface="texture"]').waitFor();
    await touch.waitForFunction(() => document.querySelector('canvas[data-globe]')?.dataset.zoom === '1');
    // Let the saved leg's apron, fonts, images and the entrance animation
    // finish before any scroll baseline, so no late layout change can move the
    // page while the gesture assertions run.
    await touch.locator('.panorama .apron canvas[data-finish=MU]').waitFor();
    await touch.evaluate(async () => {
      await document.fonts.ready;
      await Promise.all(
        [...document.images]
          .filter((img) => img.loading !== 'lazy')
          .map((img) =>
            img.complete
              ? null
              : new Promise((resolve) => {
                  img.addEventListener('load', resolve, { once: true });
                  img.addEventListener('error', resolve, { once: true });
                }),
          ),
      );
      await Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => {})));
    });
    const cdp = await touchContext.newCDPSession(touch);
    const dispatchTouch = (type, touchPoints = []) =>
      cdp.send('Input.dispatchTouchEvent', { type, touchPoints });
    const touchSwipe = async ({ from, to, steps = 8, id = 1 }) => {
      await dispatchTouch('touchStart', [{ id, x: from.x, y: from.y }]);
      for (let i = 1; i <= steps; i++) {
        await dispatchTouch('touchMove', [{
          id,
          x: from.x + ((to.x - from.x) * i) / steps,
          y: from.y + ((to.y - from.y) * i) / steps,
        }]);
        await touch.waitForTimeout(16);
      }
      // Hold the final point before release so the synthetic swipe ends with
      // zero velocity and leaves no inertial scroll animation behind.
      await touch.waitForTimeout(120);
      await dispatchTouch('touchEnd', []);
    };
    const settleFrames = () =>
      touch.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
      );
    // Scroll back to the top and wait for the scroll offset to stay at 0 for
    // several frames, so the baseline is independent of any settling scroll.
    const settleTop = async () => {
      let stable = 0;
      for (let i = 0; i < 40; i++) {
        await touch.evaluate(() => window.scrollTo(0, 0));
        await touch.waitForTimeout(50);
        if ((await touch.evaluate(() => window.scrollY)) === 0) stable += 1;
        else stable = 0;
        if (stable >= 4) return;
      }
      throw new Error('page did not settle at the top');
    };
    const orbBox = () => touch.locator('canvas[data-globe]').boundingBox();
    const initial = await stateOf(touch);
    assert.equal(initial.touchAction, 'pan-y pinch-zoom');
    assert.equal(initial.scrollY, 0);
    assert.equal(initial.zoom, '1');

    // A tap never moves the camera.
    let box = await orbBox();
    await touch.touchscreen.tap(box.x + box.width / 2, box.y + box.height * 0.45);
    await touch.waitForTimeout(100);
    let state = await stateOf(touch);
    assert.equal(state.lon, initial.lon, 'tap rotated the globe');
    assert.equal(state.zoom, initial.zoom, 'tap zoomed the globe');

    // A vertical swipe starting on the globe scrolls to the collections.
    box = await orbBox();
    const verticalStart = {
      x: box.x + box.width / 2,
      y: Math.min(box.y + box.height * 0.7, box.y + box.height - 16),
    };
    await touchSwipe({ from: verticalStart, to: { x: verticalStart.x, y: 30 }, steps: 12 });
    await touch.waitForTimeout(350);
    state = await stateOf(touch);
    assert.ok(state.scrollY > 100, 'vertical swipe from the globe did not scroll: ' + state.scrollY);
    assert.equal(state.lon, initial.lon, 'vertical swipe rotated the globe');
    assert.equal(state.zoom, initial.zoom, 'vertical swipe zoomed the globe');
    assert.equal(
      await touch.locator('.museum').evaluate((node) => {
        const rect = node.getBoundingClientRect();
        return rect.top < innerHeight && rect.bottom > 0;
      }),
      true,
      'one vertical swipe from the globe did not reach the collections',
    );
    await settleTop();

    // A horizontal swipe rotates the longitude without scrolling.
    box = await orbBox();
    const beforeHorizontal = await stateOf(touch);
    assert.equal(beforeHorizontal.scrollY, 0, 'page was not at the top before the horizontal swipe');
    const horizontalY = box.y + box.height * 0.45;
    await touchSwipe({
      from: { x: box.x + box.width * 0.3, y: horizontalY },
      to: { x: box.x + box.width * 0.3 + 110, y: horizontalY },
      steps: 8,
    });
    await waitLonChange(touch, beforeHorizontal.lon);
    await settleFrames();
    await touch.waitForTimeout(80);
    const afterHorizontal = await stateOf(touch);
    assert.notEqual(afterHorizontal.lon, beforeHorizontal.lon, 'horizontal touch swipe did not rotate');
    assert.equal(afterHorizontal.zoom, beforeHorizontal.zoom);
    assert.equal(afterHorizontal.scrollY, beforeHorizontal.scrollY, 'horizontal swipe scrolled the page');

    // A second pointer is ignored; cancel clears both and the next swipe works.
    const beforeMulti = await stateOf(touch);
    const p1 = { x: box.x + box.width * 0.35, y: horizontalY };
    await dispatchTouch('touchStart', [{ id: 1, x: p1.x, y: p1.y }]);
    await dispatchTouch('touchMove', [{ id: 1, x: p1.x + 40, y: p1.y }]);
    await touch.waitForTimeout(80);
    const afterFirstPointer = await stateOf(touch);
    assert.notEqual(afterFirstPointer.lon, beforeMulti.lon, 'first pointer did not rotate');
    await dispatchTouch('touchStart', [
      { id: 1, x: p1.x + 40, y: p1.y },
      { id: 2, x: p1.x + 100, y: p1.y + 40 },
    ]);
    await dispatchTouch('touchMove', [
      { id: 1, x: p1.x + 40, y: p1.y },
      { id: 2, x: p1.x + 150, y: p1.y + 40 },
    ]);
    await touch.waitForTimeout(80);
    assert.equal((await stateOf(touch)).lon, afterFirstPointer.lon, 'second pointer moved the globe');
    await dispatchTouch('touchCancel', []);
    await touch.waitForTimeout(80);
    assert.equal((await stateOf(touch)).lon, afterFirstPointer.lon, 'touch cancel moved the globe');
    if ((await touch.evaluate(() => visualViewport.scale)) !== 1) {
      await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1 });
      await touch.waitForTimeout(80);
    }
    await touchSwipe({
      from: { x: box.x + box.width * 0.3, y: horizontalY },
      to: { x: box.x + box.width * 0.3 + 100, y: horizontalY },
      steps: 8,
    });
    await waitLonChange(touch, afterFirstPointer.lon);

    // Device rotation: the landscape viewport keeps the globe interactive.
    await touch.setViewportSize({ width: 844, height: 390 });
    await touch.waitForTimeout(150);
    assert.deepEqual(await touch.evaluate(() => [innerWidth, innerHeight]), [844, 390]);
    await touch.locator('canvas[data-globe]').scrollIntoViewIfNeeded();
    box = await orbBox();
    assert.ok(box.width > 50 && box.height > 50 && box.y < 390 && box.y + box.height > 0, 'rotated globe is not visible');
    const beforeRotated = await stateOf(touch);
    assert.equal(beforeRotated.touchAction, 'pan-y pinch-zoom');
    const rotatedY = box.y + box.height * 0.45;
    await touchSwipe({
      from: { x: box.x + box.width * 0.3, y: rotatedY },
      to: { x: box.x + box.width * 0.3 + 90, y: rotatedY },
      steps: 8,
    });
    await waitLonChange(touch, beforeRotated.lon);
    const afterRotated = await stateOf(touch);
    assert.notEqual(afterRotated.lon, beforeRotated.lon, 'rotation broke horizontal globe drag');
    assert.equal(afterRotated.zoom, beforeRotated.zoom);
    await touch.setViewportSize({ width: 390, height: 844 });
    await touch.waitForTimeout(150);

    // Atlas uses the same scroll-safe globe.
    await touch.locator('#nav a[href="#/atlas"]').click();
    await touch.locator('#nav a[aria-current="page"][href="#/atlas"]').waitFor();
    await touch.locator('canvas[data-globe][data-surface="texture"]').waitFor();
    assert.equal(await touch.evaluate(() => location.hash), '#/atlas');
    await touch.locator('canvas[data-globe]').scrollIntoViewIfNeeded();
    box = await orbBox();
    const atlasBefore = await stateOf(touch);
    assert.equal(atlasBefore.touchAction, 'pan-y pinch-zoom');
    const atlasY = box.y + box.height * 0.45;
    await touchSwipe({
      from: { x: box.x + box.width * 0.3, y: atlasY },
      to: { x: box.x + box.width * 0.3 + 90, y: atlasY },
      steps: 8,
    });
    await waitLonChange(touch, atlasBefore.lon);
    assert.notEqual((await stateOf(touch)).lon, atlasBefore.lon, 'Atlas touch drag did not rotate');

    // Browser pinch zoom remains available on the globe.
    await touch.locator('#nav a[href="#/today"]').click();
    await touch.locator('.lounge').waitFor();
    await touch.locator('canvas[data-globe][data-surface="texture"]').waitFor();
    await settleTop();
    box = await orbBox();
    const pinch = { x: box.x + box.width / 2, y: box.y + box.height * 0.45 };
    const scaleBefore = await touch.evaluate(() => visualViewport.scale);
    await dispatchTouch('touchStart', [
      { id: 1, x: pinch.x - 30, y: pinch.y },
      { id: 2, x: pinch.x + 30, y: pinch.y },
    ]);
    for (let i = 1; i <= 6; i++) {
      await dispatchTouch('touchMove', [
        { id: 1, x: pinch.x - 30 - 8 * i, y: pinch.y },
        { id: 2, x: pinch.x + 30 + 8 * i, y: pinch.y },
      ]);
      await touch.waitForTimeout(16);
    }
    await dispatchTouch('touchEnd', []);
    await touch.waitForTimeout(120);
    const scaleAfter = await touch.evaluate(() => visualViewport.scale);
    assert.ok(scaleAfter > scaleBefore + 0.05, 'browser pinch zoom was not available on the globe');
    assert.deepEqual(errors, []);
    console.log('PASS globe scroll-safe touch: scroll, rotate, tap, two pointers/cancel, rotation, Atlas and pinch');
  } finally {
    await touchContext.close();
  }

  const englishTouchContext = await browser.newContext({
    locale: 'en-US',
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  const englishTouch = await englishTouchContext.newPage();
  collect(englishTouch, 'en-touch');
  try {
    await englishTouch.goto(url + '/');
    await englishTouch.locator('.lounge').waitFor();
    await englishTouch.locator('canvas[data-globe][data-surface="texture"]').waitFor();
    await englishTouch.waitForFunction(() => document.querySelector('canvas[data-globe]')?.dataset.zoom === '1');
    assert.match(await englishTouch.locator('html').getAttribute('lang'), /^en/);
    const box = await englishTouch.locator('canvas[data-globe]').boundingBox();
    await englishTouch.touchscreen.tap(box.x + box.width / 2, box.y + box.height * 0.45);
    await englishTouch.waitForFunction(() => {
      const node = document.querySelector('.hint');
      return (
        document.querySelector('.orb')?.dataset.guidance === 'visible' &&
        node &&
        getComputedStyle(node).visibility === 'visible'
      );
    });
    assert.equal(
      (await englishTouch.locator('.hint').innerText()).trim(),
      'Drag horizontally to rotate · Zoom with + / -',
    );
    const state = await stateOf(englishTouch);
    assert.equal(state.touchAction, 'pan-y pinch-zoom');
    assert.equal(state.zoom, '1');
    assert.deepEqual(errors, []);
    console.log('PASS globe scroll-safe English touch tip');
  } finally {
    await englishTouchContext.close();
  }
}

// Scoped journey for #192: deterministic injected clock, a hidden-tab resume
// after a departure boundary, local date rollover and two browser time zones
// against the real isolated node. No state POST or reload is expected.
async function nextFlightSyncJourney(browser, url) {
  const errors = [];
  if (process.env.NEXT_FLIGHT_RECORD) await mkdir('.tmp/next-flight-192', { recursive: true });
  const capture = async (page, locale, state) => {
    for (const width of [390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.waitForTimeout(60);
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1),
        false,
        `no horizontal overflow: ${locale} ${state} ${width}`,
      );
      if (process.env.NEXT_FLIGHT_RECORD)
        await page.screenshot({
          path: `.tmp/next-flight-192/${locale}-${state}-${width}.png`,
          fullPage: true,
        });
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
  };
  const open = async ({ locale, timezoneId, time, tag }) => {
    const context = await browser.newContext({
      locale,
      timezoneId,
      viewport: { width: 1440, height: 1000 },
    });
    const page = await context.newPage();
    page.on('pageerror', (e) => errors.push(tag + ': ' + e.message));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(tag + ': ' + m.text());
    });
    const posts = [];
    page.on('request', (r) => {
      if (r.method() === 'POST' && r.url() === url + '/api/state') posts.push(r.url());
    });
    await page.clock.install({ time: new Date(time) });
    await page.goto(url + '/');
    await page.locator('.lounge').waitFor();
    await page.locator('.boarding').waitFor();
    return { context, page, posts };
  };

  // A scheduled leg whose planned type has no shipped profile stays visible
  // and explains the absent apron image instead of hiding the flight.
  const missingAsset = await open({
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    time: '2030-06-01T05:00:00+08:00',
    tag: 'zh-missing-asset',
  });
  const missingPage = missingAsset.page;
  await missingPage.locator('.boarding').filter({ hasText: 'MU5100' }).waitFor();
  assert.match(await missingPage.locator('.boarding').innerText(), /B77W/);
  assert.equal(
    await missingPage.locator('.apron').evaluate((el) => el.hidden && el.childElementCount === 0),
    true,
  );
  await missingPage
    .locator('.boarding .equipment-status')
    .filter({ hasText: '该机型暂无可用侧视图' })
    .waitFor();
  await capture(missingPage, 'zh', 'missing-asset');
  await missingAsset.context.close();

  // 11:59 in Asia/Shanghai: the 08:00 leg is past, CX3901 at 12:00 is next.
  const shanghai = await open({
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    time: '2030-06-01T11:59:00+08:00',
    tag: 'zh',
  });
  let page = shanghai.page;
  await page.locator('.boarding').filter({ hasText: 'CX3901' }).waitFor();
  assert.match(await page.locator('.boarding').innerText(), /A339/);
  assert.equal(await page.locator('.boarding .flight-precision').count(), 0);
  const globe = page.locator('.orb canvas');
  assert.equal(await globe.getAttribute('data-focus'), 'PEK');
  assert.equal(await globe.getAttribute('data-focus-source'), 'next-flight');
  await page.locator('.apron canvas[data-finish="CX"]').waitFor();
  assert.match(await page.locator('.apron').innerText(), /A339/);
  await capture(page, 'zh', 'normal');
  const baselinePosts = shanghai.posts.length;
  // Hidden tab after the 12:00 boundary while typing: the visibility return
  // updates the card, apron and camera without reloading or losing the input.
  const question = page.getByLabel('航空研究问题');
  await question.fill('东京周末航空展');
  await question.focus();
  await page.evaluate(() =>
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }),
  );
  await page.clock.setSystemTime(new Date('2030-06-01T12:01:00+08:00'));
  assert.match(
    await page.locator('.boarding').innerText(),
    /CX3901/,
    'hidden tab keeps the previous selection until resume',
  );
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.locator('.boarding').filter({ hasText: 'MU5102' }).waitFor();
  assert.equal(await question.inputValue(), '东京周末航空展');
  assert.equal(await question.evaluate((el) => el === document.activeElement), true, 'focus preserved');
  assert.equal(await globe.getAttribute('data-focus'), 'HKG');
  assert.equal(await globe.getAttribute('data-focus-source'), 'next-flight');
  await page.locator('.apron canvas[data-finish="MU"]').waitFor();
  assert.match(await page.locator('.apron').innerText(), /B789/);
  // The globe keeps its keyboard interaction after the in-place swap.
  const home = await globe.getAttribute('data-home');
  await globe.focus();
  await globe.press('ArrowRight');
  await page.waitForFunction(
    () =>
      document.querySelector('.orb canvas').dataset.longitude !==
      document.querySelector('.orb canvas').dataset.home,
  );
  await globe.press('Home');
  await page.waitForFunction(
    () =>
      document.querySelector('.orb canvas').dataset.longitude ===
      document.querySelector('.orb canvas').dataset.home,
  );
  assert.equal(await globe.getAttribute('data-home'), home);
  assert.equal(shanghai.posts.length, baselinePosts, 'clock rollover and resume write no state');
  // 18:00 local expires the last timed leg; only the date-only 2030-06-02 leg
  // remains and its imprecision must be visible on the card.
  await page.clock.fastForward(6 * 60 * 60 * 1000);
  await page.locator('.boarding').filter({ hasText: 'MU5103' }).waitFor();
  assert.equal(
    await page.locator('.boarding .flight-precision').innerText(),
    '仅日期 · 起飞时间未记录',
  );
  assert.equal(await globe.getAttribute('data-focus'), 'PVG');
  await capture(page, 'zh', 'date-only');
  // Local midnight rollover expires the date-only leg: empty apron and no
  // next-flight camera focus.
  await page.clock.fastForward(30 * 60 * 60 * 1000 + 30000);
  await page.locator('.boarding').filter({ hasText: '下一站，去哪里？' }).waitFor();
  assert.match(await page.locator('.boarding').innerText(), /还没有计划中的航班/);
  assert.equal(
    await page.locator('.apron').evaluate((el) => el.hidden && el.childElementCount === 0),
    true,
  );
  assert.notEqual(await globe.getAttribute('data-focus-source'), 'next-flight');
  assert.equal(shanghai.posts.length, baselinePosts, 'date rollover writes no state');
  await capture(page, 'zh', 'empty');
  await shanghai.context.close();

  // America/Los_Angeles with English at the same absolute instants selects the
  // same legs, falls across the same boundaries and shows no Chinese text.
  const la = await open({
    locale: 'en-US',
    timezoneId: 'America/Los_Angeles',
    time: '2030-06-01T03:00:00Z',
    tag: 'en',
  });
  page = la.page;
  await page.locator('.boarding').filter({ hasText: 'CX3901' }).waitFor();
  assert.equal(await page.locator('.boarding .flight-precision').count(), 0);
  assert.equal(await page.locator('.orb canvas').getAttribute('data-focus'), 'PEK');
  assert.doesNotMatch(await page.locator('body').innerText(), /[一-龥]/);
  await page.locator('.apron canvas[data-finish="CX"]').waitFor();
  await capture(page, 'en', 'normal');
  const enPosts = la.posts.length;
  await page.clock.fastForward(60 * 60 * 1000);
  await page.locator('.boarding').filter({ hasText: 'MU5102' }).waitFor();
  assert.equal(await page.locator('.orb canvas').getAttribute('data-focus'), 'HKG');
  assert.doesNotMatch(await page.locator('body').innerText(), /[一-龥]/);
  await page.clock.fastForward(6 * 60 * 60 * 1000);
  await page.locator('.boarding').filter({ hasText: 'MU5103' }).waitFor();
  assert.equal(
    await page.locator('.boarding .flight-precision').innerText(),
    'Date only · departure time not recorded',
  );
  assert.equal(await page.locator('.orb canvas').getAttribute('data-focus'), 'PVG');
  assert.doesNotMatch(await page.locator('body').innerText(), /[一-龥]/);
  assert.equal(la.posts.length, enPosts, 'English timezone journey writes no state');
  await capture(page, 'en', 'date-only');
  await la.context.close();

  // Loading and error states of the overview shell (unchanged by #192, but
  // the affected page must still explain both states before any card exists).
  for (const [locale, tag] of [
    ['zh-CN', 'zh'],
    ['en-US', 'en'],
  ]) {
    const loadingContext = await browser.newContext({
      locale,
      timezoneId: 'Asia/Shanghai',
      viewport: { width: 1440, height: 1000 },
    });
    const loadingPage = await loadingContext.newPage();
    loadingPage.on('pageerror', (e) => errors.push(tag + ' loading: ' + e.message));
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    await loadingPage.route('**/api/state', async (route) => {
      await gate;
      await route.continue();
    });
    const navigation = loadingPage.goto(url + '/');
    await loadingPage
      .locator('#view')
      .filter({ hasText: locale === 'zh-CN' ? '正在连接…' : 'Connecting…' })
      .waitFor();
    assert.equal(await loadingPage.locator('.boarding').count(), 0);
    if (locale === 'en-US')
      assert.doesNotMatch(await loadingPage.locator('body').innerText(), /[一-龥]/);
    await capture(loadingPage, tag, 'loading');
    release();
    await navigation;
    await loadingPage.locator('.lounge').waitFor();
    await loadingPage.locator('.boarding').waitFor();
    await loadingContext.close();

    const errorContext = await browser.newContext({
      locale,
      timezoneId: 'Asia/Shanghai',
      viewport: { width: 1440, height: 1000 },
    });
    const errorPage = await errorContext.newPage();
    errorPage.on('pageerror', (e) => errors.push(tag + ' error: ' + e.message));
    await errorPage.route('**/api/state', (route) =>
      route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Unavailable for the smoke error state' }),
      }),
    );
    await errorPage.goto(url + '/');
    await errorPage.locator('#recovery:not([hidden])').waitFor();
    await errorPage.locator('#status[data-error="true"]').waitFor();
    assert.equal(await errorPage.locator('#view').isVisible(), false, 'a failed state load never shows an empty archive');
    assert.equal(await errorPage.locator('#recovery-actions button').count(), 1);
    assert.equal(await errorPage.locator('#recovery-actions button').isEnabled(), true);
    assert.ok((await errorPage.locator('#status').innerText()).trim().length > 0);
    assert.equal(await errorPage.locator('.boarding').count(), 0);
    if (locale === 'en-US')
      assert.doesNotMatch(await errorPage.locator('body').innerText(), /[一-龥]/);
    await capture(errorPage, tag, 'error');
    await errorContext.close();
  }

  assert.deepEqual(errors, []);
  console.log(
    'PASS: next flight card, apron and camera stay in sync across clock, hidden tab, rollover and two time zones',
  );
}

// Scoped journey for #195: real scheduled-ledger legs drive the scheduled
// card, details dialog, provenance, focus and live selection changes.
async function nextFlightDetailsJourney(browser, url) {
  const errors = [];
  if (process.env.NEXT_FLIGHT_RECORD) await mkdir('.tmp/next-flight-195', { recursive: true });
  const seedLeg = async (ledger, leg) => {
    const form = ledger.locator('#flight-form');
    await form.waitFor();
    for (const [field, value] of Object.entries(leg)) {
      if (field === 'status') continue;
      const input = form.locator('[name=' + field + ']');
      if (field === 'cabin') await input.selectOption(value);
      else await input.fill(value);
    }
    await form.locator('[name=status]').selectOption('scheduled');
    const saved = ledger.waitForResponse(
      (r) => r.url() === url + '/api/state' && r.request().method() === 'POST',
    );
    await form.locator('button[type=submit]').click();
    assert.ok((await saved).ok());
    await ledger.waitForFunction(
      () => document.querySelector('#flight-form [name=date]').value === '',
    );
  };
  const ledger = await browser.newPage({ locale: 'zh-CN' });
  ledger.setDefaultTimeout(10000);
  await ledger.goto(url + '/classic.html#/ledger');
  await seedLeg(ledger, {
    date: '2030-06-10',
    departureTime: '23:40',
    arrivalTime: '01:05',
    arrivalDate: '2030-06-11',
    departureZone: 'Asia/Shanghai',
    arrivalZone: 'Asia/Hong_Kong',
    from: 'PVG',
    to: 'HKG',
    number: 'MU5301',
    airline: 'MU',
    operatingCarrier: 'CX',
    aircraftPlanned: 'B789',
    cabin: 'Y',
  });
  await seedLeg(ledger, {
    date: '2030-06-11',
    departureTime: '14:00',
    arrivalTime: '16:20',
    departureZone: 'Asia/Shanghai',
    arrivalZone: 'Asia/Hong_Kong',
    from: 'PVG',
    to: 'HKG',
    number: 'MU5302',
    airline: 'MU',
    aircraftPlanned: 'A359',
    cabin: 'J',
  });
  await seedLeg(ledger, {
    date: '2030-06-12',
    from: 'HKG',
    to: 'PVG',
    number: 'MU5303',
    airline: 'MU',
  });
  await ledger.close();
  const session = await (await fetch(url + '/api/session')).json();
  const auth = { Authorization: 'Bearer ' + session.token };
  const serverState = await (await fetch(url + '/api/state', { headers: auth })).json();
  const ids = serverState.state.flights.map((flight) => flight.id);
  assert.ok(ids.length >= 3, 'seeded scheduled legs must have stable ids');
  const open = async ({ locale, time, tag }) => {
    const context = await browser.newContext({
      locale,
      timezoneId: 'Asia/Shanghai',
      viewport: { width: 1440, height: 1000 },
    });
    const page = await context.newPage();
    const thirdParty = [];
    page.on('pageerror', (e) => errors.push(tag + ': ' + e.message));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(tag + ': ' + m.text());
    });
    page.on('request', (request) => {
      const target = new URL(request.url());
      if (
        ['http:', 'https:'].includes(target.protocol) &&
        target.origin !== new URL(url).origin
      )
        thirdParty.push(request.url());
    });
    await page.clock.install({ time: new Date(time) });
    await page.goto(url + '/');
    await page.locator('.lounge').waitFor();
    await page.locator('.boarding').waitFor();
    return { context, page, thirdParty };
  };
  const capture = async (page, locale, state) => {
    for (const width of [390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.waitForTimeout(60);
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1),
        false,
        `no horizontal overflow: ${locale} ${state} ${width}`,
      );
      assert.equal(
        await page.locator('.boarding').evaluate((el) => el.scrollWidth > el.clientWidth + 1),
        false,
        `card text fits: ${locale} ${state} ${width}`,
      );
      if (process.env.NEXT_FLIGHT_RECORD)
        await page.screenshot({
          path: `.tmp/next-flight-195/${locale}-${state}-${width}.png`,
          fullPage: true,
        });
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
  };
  const noAbsentServices = async (page) => {
    const pattern = /值机|选座|办理登机|check-in|seat selection/i;
    assert.equal(await page.getByRole('button', { name: pattern }).count(), 0);
    assert.equal(await page.getByRole('link', { name: pattern }).count(), 0);
  };

  const zh = await open({
    locale: 'zh-CN',
    time: '2030-06-10T20:00:00+08:00',
    tag: 'zh-details',
  });
  let page = zh.page;
  const card = page.locator('.boarding');
  await card.filter({ hasText: 'MU5301' }).waitFor();
  const textA = await card.innerText();
  for (const part of [
    'MU5301',
    'PVG',
    'HKG',
    '2030-06-10',
    '23:40',
    '01:05',
    '2030-06-11 (+1)',
    'Asia/Shanghai',
    'Asia/Hong_Kong',
    'B789',
    '经济舱',
    '实际承运: CX',
  ])
    assert.ok(textA.includes(part), `scheduled card should include ${part}: ${textA}`);
  await page.locator('.apron canvas[data-finish="CX"]').waitFor();
  assert.equal(await page.locator('.apron').getAttribute('data-art'), 'operator');
  assert.match(await page.locator('.apron figcaption').innerText(), /航司配色示意/);
  await noAbsentServices(page);
  const detailsButton = page.getByRole('button', { name: '查看详情' });
  assert.equal(await detailsButton.count(), 1);
  await detailsButton.focus();
  await page.keyboard.press('Enter');
  const dialog = page.locator('dialog.flight-details');
  await dialog.waitFor();
  assert.equal(await dialog.locator('h2').innerText(), 'MU5301');
  const brief = dialog.locator('.collection-brief');
  assert.equal(await brief.locator('.brief-fact').count(), 3);
  assert.match(await brief.innerText(), /CX \/ B789/);
  assert.doesNotMatch(await brief.innerText(), /MU5301/);
  assert.equal(await brief.locator('[data-state=empty]').count(), 3);
  assert.ok(await brief.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  const detailA = await dialog.innerText();
  for (const part of [
    '计划',
    'PVG → HKG',
    '2030-06-10',
    '实际承运',
    'CX',
    '23:40',
    '2030-06-11 (+1)',
    'Asia/Shanghai',
    'Asia/Hong_Kong',
    '经济舱',
    'B789',
    '航司配色示意',
    '不代表机队或实际执飞涂装',
    '手动录入',
    '飞行档案',
  ])
    assert.ok(detailA.includes(part), `details should include ${part}: ${detailA}`);
  assert.match(
    await dialog.getByRole('link', { name: /飞行档案/ }).getAttribute('href'),
    /#\/flights$/,
  );
  for (const id of ids) assert.equal(page.url().includes(id), false, 'no flight id in the URL');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('dialog.flight-details'));
  await page.waitForFunction(() =>
    document.activeElement?.classList.contains('flight-details-action'),
  );
  await detailsButton.click();
  await dialog.waitFor();
  await dialog.getByRole('button', { name: '关闭' }).click();
  await page.waitForFunction(
    () =>
      !document.querySelector('dialog.flight-details') &&
      document.activeElement?.classList.contains('flight-details-action'),
  );
  await capture(page, 'zh', 'scheduled');
  // Low-height check: the final action must be reachable and the card must
  // not overlap the next section.
  await page.setViewportSize({ width: 1366, height: 600 });
  await page.waitForTimeout(60);
  const reach = await page.evaluate(() => {
    const action = document.querySelector('.flight-actions > :last-child');
    action.scrollIntoView({ block: 'center' });
    const box = action.getBoundingClientRect();
    const board = document.querySelector('.boarding').getBoundingClientRect();
    const museum = document.querySelector('.museum').getBoundingClientRect();
    return {
      top: box.top,
      bottom: box.bottom,
      viewport: innerHeight,
      boardBottom: board.bottom,
      museumTop: museum.top,
    };
  });
  assert.ok(
    reach.top >= 0 && reach.bottom <= reach.viewport,
    'last action reachable on low height: ' + JSON.stringify(reach),
  );
  assert.ok(
    reach.boardBottom <= reach.museumTop + 1,
    'card does not overlap the next section: ' + JSON.stringify(reach),
  );
  await page.setViewportSize({ width: 1440, height: 1000 });
  // Leave details open while the featured leg changes to the next same-route id.
  await detailsButton.click();
  await dialog.waitFor();
  await page.clock.fastForward(4 * 60 * 60 * 1000);
  await card.filter({ hasText: 'MU5302' }).waitFor();
  await page.waitForFunction(() => !document.querySelector('dialog.flight-details'));
  assert.match(
    await page.locator('#status').innerText(),
    /该航班已变更或移除，详情已关闭。/,
  );
  await page.waitForFunction(() =>
    document.activeElement?.classList.contains('flight-details-action'),
  );
  assert.equal(await page.locator('dialog.flight-details').count(), 0);
  const textB = await card.innerText();
  for (const part of ['MU5302', '2030-06-11', '14:00', '16:20', 'A359', '商务舱'])
    assert.ok(textB.includes(part), `next same-route leg should include ${part}: ${textB}`);
  assert.doesNotMatch(textB, /MU5301/);
  await page.locator('.apron img').waitFor();
  assert.equal(await page.locator('.apron').getAttribute('data-art'), 'factory');
  assert.match(await page.locator('.apron figcaption').innerText(), /原厂侧视图/);
  await page.getByRole('button', { name: '查看详情' }).click();
  await dialog.waitFor();
  assert.equal(await dialog.locator('h2').innerText(), 'MU5302');
  assert.equal(await brief.locator('[data-state=missing]').count(), 1);
  assert.doesNotMatch(await brief.innerText(), /CX \/ B789/);
  const detailB = await dialog.innerText();
  assert.match(detailB, /原厂侧视图/);
  assert.doesNotMatch(detailB, /MU5301/);
  assert.doesNotMatch(detailB, /实际承运/);
  assert.doesNotMatch(detailB, /航司配色示意/);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('dialog.flight-details'));
  // Date-only leg with unknown equipment and missing cabin.
  await page.clock.fastForward(15 * 60 * 60 * 1000);
  await card.filter({ hasText: 'MU5303' }).waitFor();
  assert.equal(
    await page.locator('.boarding .flight-precision').innerText(),
    '仅日期 · 起飞时间未记录',
  );
  assert.equal(
    await page.locator('.apron').evaluate((el) => el.hidden && el.childElementCount === 0),
    true,
  );
  assert.match(await card.innerText(), /机型待确认/);
  assert.equal(await page.locator('.boarding .flight-clocks').count(), 0);
  await page.getByRole('button', { name: '查看详情' }).click();
  await dialog.waitFor();
  const detailC = await dialog.innerText();
  assert.match(detailC, /MU5303/);
  assert.match(detailC, /机型待确认/);
  assert.equal((detailC.match(/时间未记录/g) || []).length >= 2, true);
  assert.doesNotMatch(detailC, /实际承运/);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('dialog.flight-details'));
  // Empty state offers Record or import and Explore with an empty apron.
  await page.clock.fastForward(33 * 60 * 60 * 1000 + 30000);
  await card.filter({ hasText: '下一站，去哪里？' }).waitFor();
  assert.match(await card.innerText(), /还没有计划中的航班/);
  assert.deepEqual(
    await page
      .locator('.boarding .flight-actions a')
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('aria-label'))),
    ['录入或导入', '探索航线'],
  );
  assert.equal(await page.locator('.boarding .flight-details-action').count(), 0);
  assert.equal(
    await page.locator('.apron').evaluate((el) => el.hidden && el.childElementCount === 0),
    true,
  );
  await noAbsentServices(page);
  await capture(page, 'zh', 'empty');
  assert.deepEqual(zh.thirdParty, []);
  await zh.context.close();

  const en = await open({
    locale: 'en-US',
    time: '2030-06-10T20:00:00+08:00',
    tag: 'en-details',
  });
  page = en.page;
  const enCard = page.locator('.boarding');
  await enCard.filter({ hasText: 'MU5301' }).waitFor();
  const enText = await enCard.innerText();
  for (const part of [
    'MU5301',
    'DEPARTURE',
    'ARRIVAL',
    'Operating carrier',
    'Economy',
    '2030-06-11 (+1)',
  ])
    assert.ok(enText.includes(part), `English card should include ${part}: ${enText}`);
  assert.doesNotMatch(await page.locator('body').innerText(), /[一-龥]/);
  await page.getByRole('button', { name: 'View details' }).click();
  const enDialog = page.locator('dialog.flight-details');
  await enDialog.waitFor();
  assert.match(await enDialog.locator('.collection-brief').innerText(), /No confirmed history/);
  const enDetail = await enDialog.innerText();
  for (const part of [
    'Scheduled',
    'Route',
    'Operating carrier',
    'Cabin',
    'Planned type',
    'Side-view provenance',
    'Operator colour study',
    'Does not establish fleet membership or the actual paint scheme',
    'Source',
    'Manual entry',
    'Flights',
  ])
    assert.ok(enDetail.includes(part), `English details should include ${part}: ${enDetail}`);
  assert.doesNotMatch(enDetail, /[一-龥]/);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('dialog.flight-details'));
  await page.waitForFunction(() =>
    document.activeElement?.classList.contains('flight-details-action'),
  );
  await capture(page, 'en', 'scheduled');
  await page.clock.fastForward(60 * 60 * 60 * 1000);
  await enCard.filter({ hasText: 'Where to next?' }).waitFor();
  assert.match(await enCard.innerText(), /No upcoming flights yet/);
  assert.doesNotMatch(await page.locator('body').innerText(), /[一-龥]/);
  await capture(page, 'en', 'empty');
  await noAbsentServices(page);
  assert.deepEqual(en.thirdParty, []);
  await en.context.close();
  assert.deepEqual(errors, []);
  console.log(
    'PASS: next-flight details, provenance, focus, live selection and bilingual card',
  );
}

// Scoped journey for #200: route ownership, aliases, history, entity-detail
// bridges and the classic fallback run on their own disposable node so their
// API requests do not share the capture journey node's 240 requests / 60 s
// rate-limit budget in CI.
async function passportJourney(browser, url) {
  for (const locale of ['zh-CN', 'en-US']) {
    const page = await browser.newPage({ locale, serviceWorkers: 'block' });
    const classic = [];
    page.on('request', r => {
      if (r.resourceType() === 'document' && r.url().includes('classic.html')) classic.push(r.url());
    });
    try {
      await page.goto(url + '/next.html#/today');
      await page.locator('.lounge').waitFor();
      assert.equal(await page.evaluate(() => performance.getEntriesByType('resource')
        .filter(r => r.name.endsWith('/next/passport.mjs')).length), 0);
      await page.locator('#nav a[href="#/passport"]').click();
      const preview = page.locator('.passport-preview');
      await preview.locator('summary').press('Enter');
      for (const width of [390, 768, 1024, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        assert.ok(await preview.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
      }
      const ready = page.waitForEvent('download');
      await preview.locator('button').click();
      const download = await ready;
      const dto = validateSnapshot(JSON.parse(await readFile(await download.path(), 'utf8')));
      assert.equal(await preview.locator('code').innerText(), dto.signature);
      for (const [key, value] of Object.entries(dto.aggregates)) {
        assert.equal(await preview.locator('[data-aggregate="' + key + '"] strong').innerText(), value.toLocaleString(locale));
      }
      assert.equal(dto.aggregates.flights, 0, 'the only leg is scheduled');
      assert.doesNotMatch(JSON.stringify(dto), /PVG|HKG|B789/);
      await page.reload();
      await preview.waitFor();
      assert.equal(await preview.evaluate(el => el.open), false);
      await page.goBack();
      await page.locator('.lounge').waitFor();
      assert.deepEqual(classic, []);
    } finally {
      await page.close();
    }
  }
  console.log('PASS passport: lazy route, keyboard, public file parity and scheduled leg privacy in two languages');
}

// #216 Scope 2: native Atelier management of the signed-v4 Circle passport.
// Runs on its own disposable node so it does not share the capture journey's
// request budget, with zh-CN and en-US locales and no classic document loads.
async function atelierPassportJourney(browser, url) {
  const session = await (await fetch(url + '/api/session')).json();
  const auth = { Authorization: 'Bearer ' + session.token };
  const write = async (path, body) => fetch(url + path, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  let seeded = await write('/api/circle/identity', { handle: 'northwind', displayName: 'North Wind', avatarTone: 'sky' });
  assert.ok(seeded.ok, 'passport identity seeded');
  seeded = await write('/api/state', {
    revision: 0,
    state: {
      version: 2,
      flights: [
        { id: 'f1', date: '2025-03-01', from: 'SFO', to: 'PVG', status: 'flown',
          marketingCarrier: 'MU', flightNumber: 'MU588', aircraftActual: 'B77W',
          seat: '12A', registration: 'B-2022', note: 'private-seat-note-216' },
        { id: 'f2', date: '2030-06-01', from: 'PVG', to: 'HKG', status: 'scheduled',
          marketingCarrier: 'MU', flightNumber: 'MU5100', aircraftPlanned: 'B789' },
      ],
      missions: [],
      audit: [],
    },
  });
  assert.ok(seeded.ok, 'passport archive seeded');

  const context = await browser.newContext({
    locale: 'zh-CN', timezoneId: 'Asia/Shanghai', viewport: { width: 1440, height: 900 }, serviceWorkers: 'block',
  });
  const page = await context.newPage();
  const errors = [];
  const requests = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (request) => {
    requests.push({
      method: request.method(),
      path: new URL(request.url()).pathname,
      type: request.resourceType(),
      url: request.url(),
    });
  });
  const classicDocuments = () => requests.filter((r) => r.type === 'document' && r.url.includes('classic.html'));
  const profileRequests = () => requests.filter((r) => r.path.startsWith('/api/profile'));
  const passportWrites = (kind) => requests.filter((r) => r.method === 'POST' && r.path === '/api/circle/passport/' + kind);
  const resourceLoaded = (suffix) => page.evaluate(
    (name) => performance.getEntriesByType('resource').some((r) => r.name.endsWith(name)), suffix,
  );
  try {
    await page.goto(url + '/next.html#/today');
    await page.locator('.lounge').waitFor();
    assert.equal(await resourceLoaded('/next/passport.mjs'), false, 'cold route loads no passport module');
    assert.equal(await resourceLoaded('/next/circle-passport.mjs'), false, 'cold route loads no signed passport module');
    await page.locator('#nav a[href="#/passport"]').click();
    await page.locator('.passport-preview').waitFor();
    await page.locator('.passport-signed').waitFor();
    assert.equal(await resourceLoaded('/next/passport.mjs'), true);
    assert.equal(await resourceLoaded('/next/circle-passport.mjs'), true);
    assert.equal(await page.locator('.passport-signed').getAttribute('data-state'), 'unpublished');
    assert.equal(await page.locator('.passport-status strong').innerText(), '未发布');
    assert.equal(await page.locator('.passport-publish').isEnabled(), true);
    assert.equal(await page.locator('.passport-download').isDisabled(), true);
    assert.equal(await page.locator('.passport-verify').isDisabled(), true);
    assert.equal(await page.locator('.passport-revoke').isDisabled(), true);
    assert.equal(await page.locator('.passport-verify-result').getAttribute('data-verification-state'), 'unpublished');
    assert.equal(await page.locator('.passport-identity input').count(), 1);
    assert.equal(await page.locator('a[href*="classic.html"]').count(), 0);
    assert.match(await page.locator('.passport-preview').evaluate((el) => el.textContent), /内容一致性哈希（不验证身份）/);

    // Explicit publish confirmation: public fields, exclusions, key loss,
    // Escape cancel and button cancel with no POST.
    await page.locator('.passport-publish').click();
    const confirm = page.locator('.passport-confirm[data-kind="publish"]');
    await confirm.waitFor();
    assert.equal(await confirm.locator('.passport-confirm-title').innerText(), '发布公开护照？');
    assert.equal(await confirm.locator('.passport-public-fields li').count(), 7);
    const zhFields = await confirm.locator('.passport-public-fields').innerText();
    for (const label of ['用户名', '显示名', '头像色调', '按月聚合的飞行次数与估算 KM', '汇总统计', '目录覆盖进度', '机型和航司代码列表']) {
      assert.ok(zhFields.includes(label), 'publish confirmation lists ' + label);
    }
    assert.match(await confirm.locator('.passport-key-loss').innerText(), /Ed25519/);
    assert.match(await confirm.locator('.passport-key-loss').innerText(), /无法恢复/);
    assert.equal(await confirm.locator('.passport-confirm-title').evaluate((el) => el === document.activeElement), true);
    for (const width of [390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      assert.ok(await confirm.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), 'publish confirmation fits at ' + width);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.keyboard.press('Escape');
    await confirm.waitFor({ state: 'detached' });
    assert.equal(passportWrites('publish').length, 0, 'Escape cancel sends no POST');
    assert.equal(await page.locator('.passport-publish').evaluate((el) => el === document.activeElement), true);
    await page.locator('.passport-publish').click();
    await page.locator('.passport-confirm .passport-cancel').click();
    await confirm.waitFor({ state: 'detached' });
    assert.equal(passportWrites('publish').length, 0, 'Cancel sends no POST');
    assert.equal(await page.locator('.passport-publish').evaluate((el) => el === document.activeElement), true);

    // Confirm publishes exactly one signed v4 passport and derives the state
    // from the node's answer.
    const published = page.waitForResponse((r) => r.url() === url + '/api/circle/passport/publish' && r.request().method() === 'POST');
    await page.locator('.passport-publish').click();
    await page.locator('.passport-confirm .passport-confirm-action').click();
    assert.equal((await published).status(), 200);
    await page.locator('.passport-signed[data-state="published-v4"]').waitFor();
    assert.equal(passportWrites('publish').length, 1, 'one publish POST per confirmation');
    assert.equal(await page.locator('.passport-status strong').innerText(), '已发布 · Ed25519 签名');
    assert.match(await page.locator('.passport-notice').innerText(), /护照已发布/);
    assert.match(await page.locator('.passport-notice').innerText(), /\/passport\.json 已更新/);
    assert.equal(await page.locator('.passport-download').isEnabled(), true);
    assert.equal(await page.locator('.passport-verify').isEnabled(), true);
    assert.equal(await page.locator('.passport-revoke').isEnabled(), true);

    const ownDocument = await (await fetch(url + '/api/circle/passport', { headers: auth })).json();
    const publicDocument = await (await fetch(url + '/passport.json')).json();
    assert.deepEqual(publicDocument, ownDocument, '/passport.json matches the own document');
    assert.deepEqual(
      Object.keys(publicDocument).sort(),
      ['avatar', 'displayName', 'format', 'handle', 'issuer', 'months', 'passportId', 'passportVersion', 'publishedAt', 'revokedAt', 'signature', 'snapshot'],
      'only allow-listed passport fields are published',
    );
    assert.deepEqual(Object.keys(publicDocument.issuer).sort(), ['algorithm', 'keyId', 'publicKey']);
    assert.equal(publicDocument.format, 'aerion-passport-v4');
    assert.equal(publicDocument.passportVersion, 4);
    assert.match(publicDocument.signature, /^[0-9a-f]{128}$/);
    assert.equal(publicDocument.revokedAt, null);
    assert.equal(publicDocument.handle, 'northwind');
    assert.equal(publicDocument.months.length, 1, 'scheduled leg is excluded from monthly totals');
    assert.equal(publicDocument.months[0].month, '2025-03');
    const validated = validateSnapshot(publicDocument.snapshot);
    assert.equal(validated.aggregates.flights, 1);
    const publicText = JSON.stringify(publicDocument);
    for (const privateValue of ['SFO', 'PVG', 'HKG', '12A', 'B-2022', 'private-seat-note-216', '2025-03-01', 'MU588', 'B789']) {
      assert.equal(publicText.includes(privateValue), false, 'published passport leaks ' + privateValue);
    }
    assert.ok(publicText.includes('B77W'), 'allow-listed flown aircraft code remains public');
    assert.deepEqual(requests.filter((r) => r.path === '/api/profile' || r.path.startsWith('/api/profile/')), []);

    const identityStatus = await (await fetch(url + '/api/circle/status', { headers: auth })).json();
    const fingerprint = identityStatus.identity.key.fingerprint;
    const statusText = await page.locator('.passport-status').innerText();
    assert.ok(statusText.includes(publicDocument.publishedAt), 'published time comes from node identity');
    assert.ok(statusText.includes(publicDocument.signature.slice(0, 12)), 'signature prefix shown');
    assert.ok(statusText.includes(identityStatus.identity.key.keyId.replace(/^pk_/, '').slice(0, 10)), 'key id prefix shown');
    assert.ok(statusText.includes(fingerprint.slice(0, 12)), 'fingerprint prefix shown');
    await page.locator('.passport-verify-result[data-verification-state="valid"]').waitFor();
    assert.equal(await page.locator('.passport-verify-label').innerText(), '护照签名有效');
    assert.match(await page.locator('.passport-travel-scope').innerText(), /不能证明持有人身份或本人乘机/);
    const verifyText = await page.locator('.passport-verify-result').innerText();
    assert.ok(verifyText.includes(fingerprint), 'verify row shows the full issuer fingerprint');
    assert.ok(verifyText.includes(identityStatus.identity.key.keyId), 'verify row shows the issuer key id');

    const downloadReady = page.waitForEvent('download');
    await page.locator('.passport-download').click();
    const downloaded = await downloadReady;
    assert.equal(downloaded.suggestedFilename(), 'aerion-passport-northwind.json');
    assert.deepEqual(JSON.parse(await readFile(await downloaded.path(), 'utf8')), ownDocument, 'download matches /api/circle/passport');
    const verifyResponse = page.waitForResponse((r) => r.url() === url + '/api/circle/passport' && r.request().method() === 'GET');
    await page.locator('.passport-verify').click();
    assert.equal((await verifyResponse).status(), 200);
    await page.locator('.passport-notice').filter({ hasText: '已重新核验公开护照' }).waitFor();
    await page.locator('.passport-verify-result[data-verification-state="valid"]').waitFor();

    for (const width of [390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      assert.ok(await page.locator('.passport-signed').evaluate((el) => el.scrollWidth <= el.clientWidth + 1), 'signed panel fits at ' + width);
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    await page.reload();
    await page.locator('.passport-signed[data-state="published-v4"]').waitFor();
    assert.equal(await page.locator('.passport-status strong').innerText(), '已发布 · Ed25519 签名');
    assert.ok((await page.locator('.passport-status').innerText()).includes(publicDocument.publishedAt), 'reload state comes from node GET');

    // Revoke confirmation: accurate ADR-0032 §6 qualification, cancel sends
    // no POST, failed revoke keeps published state, Retry succeeds once.
    await page.locator('.passport-revoke').click();
    const revokeConfirm = page.locator('.passport-confirm[data-kind="revoke"]');
    await revokeConfirm.waitFor();
    const revokeCopy = await revokeConfirm.locator('.passport-revoke-copy').innerText();
    assert.match(revokeCopy, /只有在对方看到撤销后才会被拒绝/);
    assert.match(revokeCopy, /关注关系会失效/);
    assert.match(revokeCopy, /本节点的 \/passport\.json 和嵌入页会立即显示已撤销/);
    await revokeConfirm.locator('.passport-cancel').click();
    await revokeConfirm.waitFor({ state: 'detached' });
    assert.equal(passportWrites('revoke').length, 0, 'revoke Cancel sends no POST');
    assert.equal(await page.locator('.passport-revoke').evaluate((el) => el === document.activeElement), true);

    await page.locator('.passport-revoke').click();
    await page.locator('.passport-confirm[data-kind="revoke"] .passport-confirm-action').waitFor();
    const failRevoke = (route) => route.fulfill({
      status: 409, contentType: 'application/json',
      body: JSON.stringify({ error: 'Passport signing key is unavailable', code: 'unknown_issuer' }),
    });
    await page.route('**/api/circle/passport/revoke', failRevoke);
    await page.locator('.passport-confirm .passport-confirm-action').click();
    await page.locator('.passport-error').waitFor();
    assert.equal(await page.locator('.passport-signed').getAttribute('data-state'), 'published-v4', 'failed revoke keeps prior state');
    assert.equal(await page.locator('.passport-notice').getAttribute('role'), 'status');
    assert.equal(await page.locator('.passport-notice').getAttribute('data-error'), 'true');
    assert.match(await page.locator('.passport-notice').innerText(), /撤销失败：Passport signing key is unavailable/);
    assert.equal(await page.locator('.passport-revoke').isEnabled(), true);
    assert.equal(passportWrites('revoke').length, 1);
    await page.unroute('**/api/circle/passport/revoke', failRevoke);
    const revokedResponse = page.waitForResponse((r) => r.url() === url + '/api/circle/passport/revoke' && r.request().method() === 'POST');
    await page.locator('.passport-error .passport-retry').click();
    assert.equal((await revokedResponse).status(), 200);
    await page.locator('.passport-signed[data-state="revoked"]').waitFor();
    assert.equal(passportWrites('revoke').length, 2, 'retry sends one more revoke POST');
    assert.equal(await page.locator('.passport-status strong').innerText(), '已撤销');
    assert.match(await page.locator('.passport-notice').innerText(), /护照已撤销/);

    await page.reload();
    await page.locator('.passport-signed[data-state="revoked"]').waitFor();
    const revokedStatusText = await page.locator('.passport-status').innerText();
    assert.match(revokedStatusText, /已撤销/);
    assert.match(revokedStatusText, /撤销时间/);
    const revokedDocument = await (await fetch(url + '/passport.json')).json();
    assert.ok(revokedDocument.revokedAt, '/passport.json shows revocation');
    assert.equal(revokedDocument.revokedAt, (await (await fetch(url + '/api/circle/status', { headers: auth })).json()).identity.revokedAt);
    await page.locator('.passport-verify-result[data-verification-state="revoked_passport"]').waitFor();
    assert.equal(await page.locator('.passport-verify-label').innerText(), '该护照已撤销');

    const embed = await browser.newPage({ locale: 'zh-CN', serviceWorkers: 'block' });
    try {
      await embed.goto(url + '/passport.html');
      await embed.locator('#passport-main[data-state="revoked_passport"]').waitFor();
      assert.equal(await embed.locator('#passport-status').innerText(), '该护照已撤销');
      assert.equal(await embed.locator('#passport-body').evaluate((el) => el.hidden), true);
    } finally {
      await embed.close();
    }

    // Re-publish from the revoked state: a failed attempt keeps the revoked
    // state (no optimistic success) and Retry produces a new signed publication
    // with a later publishedAt.
    await page.locator('.passport-publish').click();
    await page.locator('.passport-confirm[data-kind="publish"] .passport-confirm-action').waitFor();
    const failPublish = (route) => route.fulfill({
      status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Unavailable for smoke' }),
    });
    await page.route('**/api/circle/passport/publish', failPublish);
    const publishAttempts = passportWrites('publish').length;
    await page.locator('.passport-confirm .passport-confirm-action').click();
    await page.locator('.passport-error').waitFor();
    assert.equal(await page.locator('.passport-signed').getAttribute('data-state'), 'revoked', 'failed re-publish keeps prior revoked state');
    assert.match(await page.locator('.passport-notice').innerText(), /发布失败：/);
    assert.equal(await page.locator('.passport-notice').getAttribute('data-error'), 'true');
    assert.equal(passportWrites('publish').length, publishAttempts + 1);
    await page.unroute('**/api/circle/passport/publish', failPublish);
    const republishedResponse = page.waitForResponse((r) => r.url() === url + '/api/circle/passport/publish' && r.request().method() === 'POST');
    await page.locator('.passport-error .passport-retry').click();
    assert.equal((await republishedResponse).status(), 200);
    await page.locator('.passport-signed[data-state="published-v4"]').waitFor();
    assert.equal(passportWrites('publish').length, publishAttempts + 2);
    assert.equal(await page.locator('.passport-status strong').innerText(), '已发布 · Ed25519 签名');
    const republishedDocument = await (await fetch(url + '/passport.json')).json();
    assert.equal(republishedDocument.revokedAt, null, 're-publish produces a valid signed passport');
    assert.ok(Date.parse(republishedDocument.publishedAt) > Date.parse(revokedDocument.revokedAt), 're-publish has a later publishedAt');
    assert.deepEqual(classicDocuments(), [], 'zh normal flow loads no classic document');
    assert.deepEqual(profileRequests(), [], 'zh normal flow makes no /api/profile request');
    assert.deepEqual(errors, []);
    console.log('PASS atelier passport: lazy route, publish confirmation/one POST, privacy, download parity, verify, reload, revoke §6, failure retry, revoked embed, re-publish');
  } finally {
    await context.close();
  }

  // en-US copy and states on the re-published node.
  const enContext = await browser.newContext({
    locale: 'en-US', timezoneId: 'Asia/Shanghai', viewport: { width: 1440, height: 900 }, serviceWorkers: 'block',
  });
  const enPage = await enContext.newPage();
  const enErrors = [];
  const enRequests = [];
  enPage.on('pageerror', (error) => enErrors.push(error.message));
  enPage.on('request', (request) => {
    enRequests.push({
      method: request.method(),
      path: new URL(request.url()).pathname,
      type: request.resourceType(),
      url: request.url(),
    });
  });
  try {
    await enPage.goto(url + '/next.html#/today');
    await enPage.locator('.lounge').waitFor();
    assert.equal(await enPage.evaluate(() => performance.getEntriesByType('resource')
      .filter((r) => /\/next\/(?:passport|circle-passport)\.mjs$/.test(r.name)).length), 0);
    await enPage.locator('#nav a[href="#/passport"]').click();
    await enPage.locator('.passport-signed[data-state="published-v4"]').waitFor();
    assert.equal(await enPage.locator('.passport-status strong').innerText(), 'Published · Ed25519 signed');
    await enPage.locator('.passport-verify-result[data-verification-state="valid"]').waitFor();
    assert.equal(await enPage.locator('.passport-verify-label').innerText(), 'Passport signature valid');
    assert.match(await enPage.locator('.passport-travel-scope').innerText(), /cannot establish passenger identity or travel/);
    assert.doesNotMatch(await enPage.locator('.passport-signed').innerText(), /[一-龥]/, 'English signed panel has no Chinese copy');
    assert.doesNotMatch(await enPage.locator('.passport-verify-result').innerText(), /[一-龥]/, 'English verification has no Chinese copy');

    await enPage.locator('.passport-publish').click();
    const enConfirm = enPage.locator('.passport-confirm[data-kind="publish"]');
    await enConfirm.waitFor();
    assert.equal(await enConfirm.locator('.passport-confirm-title').innerText(), 'Publish public passport?');
    const enFields = await enConfirm.locator('.passport-public-fields').innerText();
    for (const label of ['Handle', 'Display name', 'Avatar tone', 'Monthly flight counts and estimated km', 'Totals', 'Catalogue coverage', 'Aircraft and operator code lists']) {
      assert.ok(enFields.includes(label), 'English publish confirmation lists ' + label);
    }
    assert.match(await enConfirm.locator('.passport-key-loss').innerText(), /lost key cannot be recovered/);
    assert.match(await enConfirm.innerText(), /Individual dates, seats, registrations and notes are not included/);
    const enPublishPosts = enRequests.filter((r) => r.method === 'POST' && r.path === '/api/circle/passport/publish').length;
    await enConfirm.locator('.passport-cancel').click();
    await enConfirm.waitFor({ state: 'detached' });
    assert.equal(enRequests.filter((r) => r.method === 'POST' && r.path === '/api/circle/passport/publish').length, enPublishPosts, 'English cancel sends no POST');

    await enPage.locator('.passport-revoke').click();
    const enRevoke = enPage.locator('.passport-confirm[data-kind="revoke"]');
    await enRevoke.waitFor();
    const enRevokeCopy = await enRevoke.locator('.passport-revoke-copy').innerText();
    assert.match(enRevokeCopy, /Previously shared files are only rejected after the other party has seen the revocation/);
    assert.match(enRevokeCopy, /follow relationships stop working/);
    assert.match(enRevokeCopy, /This node's \/passport\.json and embed page show the revocation immediately/);
    const enRevokePosts = enRequests.filter((r) => r.method === 'POST' && r.path === '/api/circle/passport/revoke').length;
    await enRevoke.locator('.passport-cancel').click();
    await enRevoke.waitFor({ state: 'detached' });
    assert.equal(enRequests.filter((r) => r.method === 'POST' && r.path === '/api/circle/passport/revoke').length, enRevokePosts, 'English cancel sends no revoke POST');
    assert.equal(enRequests.filter((r) => r.path.startsWith('/api/profile')).length, 0);
    assert.equal(enRequests.filter((r) => r.type === 'document' && r.url.includes('classic.html')).length, 0);
    assert.equal(await enPage.evaluate(() => performance.getEntriesByType('resource')
      .filter((r) => r.name.endsWith('/next/circle-passport.mjs')).length > 0), true);
    assert.deepEqual(enErrors, []);
    console.log('PASS atelier passport: en-US publish/revoke copy, states and zero classic document requests');
  } finally {
    await enContext.close();
  }

  // Unsupported node: the status probe answers 404. No signed actions, no
  // fabricated signature, no /api/profile fallback; local preview/download work.
  const unsupportedContext = await browser.newContext({
    locale: 'zh-CN', timezoneId: 'Asia/Shanghai', viewport: { width: 1440, height: 900 }, serviceWorkers: 'block',
  });
  const unsupported = await unsupportedContext.newPage();
  const unsupportedErrors = [];
  const unsupportedRequests = [];
  unsupported.on('pageerror', (error) => unsupportedErrors.push(error.message));
  unsupported.on('request', (request) => {
    unsupportedRequests.push({
      method: request.method(),
      path: new URL(request.url()).pathname,
      type: request.resourceType(),
      url: request.url(),
    });
  });
  await unsupported.route('**/api/circle/status', (route) => route.fulfill({
    status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'Not found' }),
  }));
  try {
    await unsupported.goto(url + '/next.html#/today');
    await unsupported.locator('.lounge').waitFor();
    await unsupported.locator('#nav a[href="#/passport"]').click();
    const unavailable = unsupported.locator('.passport-unavailable[data-state="unavailable"]');
    await unavailable.waitFor();
    assert.equal(await unavailable.getAttribute('data-reason'), 'unsupported-node');
    const unavailableText = await unavailable.innerText();
    assert.match(unavailableText, /暂不支持发布签名护照/);
    assert.match(unavailableText, /预览和下载/);
    assert.equal(await unsupported.locator('.passport-publish, .passport-revoke, .passport-verify, .passport-confirm').count(), 0);
    assert.equal(unsupportedRequests.filter((r) => r.method === 'POST' && r.path.startsWith('/api/circle/passport')).length, 0);
    assert.equal(unsupportedRequests.filter((r) => r.path.startsWith('/api/profile')).length, 0);
    const preview = unsupported.locator('.passport-preview');
    await preview.waitFor();
    await preview.locator('summary').press('Enter');
    const localDownload = unsupported.waitForEvent('download');
    await preview.locator('button').click();
    const localSnapshot = JSON.parse(await readFile(await (await localDownload).path(), 'utf8'));
    const localDto = validateSnapshot(localSnapshot);
    assert.equal(localDto.aggregates.flights, 1, 'local preview still projects the private archive');
    assert.equal(unsupportedRequests.filter((r) => r.type === 'document' && r.url.includes('classic.html')).length, 0);
    assert.deepEqual(unsupportedErrors, []);
    console.log('PASS atelier passport: unsupported node fallback, zero signed POSTs and working local preview/download');
  } finally {
    await unsupportedContext.close();
  }

  // Viewer read-only on an isolated tenancy node: controls disabled, status
  // and verification visible, no viewer POST, and the server still answers 403.
  const tenancyTemp = await mkdtemp(join(tmpdir(), 'aerion-next-passport-tenancy-'));
  const tenancyPort = await freePort();
  const tenancy = spawn(
    'python3',
    ['server/service.py', '--port', String(tenancyPort), '--tenancy', '--db', join(tenancyTemp, 'workspace.db')],
    {
      stdio: 'ignore',
      env: {
        ...env,
        AERION_GITHUB_CLIENT_ID: 'Iv1.0000000000000000',
        AERION_GITHUB_CLIENT_SECRET: 'placeholder-client-secret-0123456789',
        AERION_PUBLIC_ORIGIN: '',
        AERION_BOOTSTRAP_TOKEN: '',
      },
    },
  );
  try {
    const tenancyUrl = 'http://127.0.0.1:' + tenancyPort;
    let ready = false;
    for (let i = 0; i < 150; i++) {
      try {
        if ((await fetch(tenancyUrl + '/readyz')).ok) {
          ready = true;
          break;
        }
      } catch {}
      await delay(100);
    }
    assert.ok(ready, 'isolated passport tenancy node must be ready');
    const claimResponse = await fetch(tenancyUrl + '/api/session/claim', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Owner', email: 'owner@example.com', workspaceName: 'Passport smoke' }),
    });
    assert.ok(claimResponse.ok, 'owner claim on isolated tenancy node');
    const claim = await claimResponse.json();
    const ownerHeaders = { 'content-type': 'application/json', authorization: 'Bearer ' + claim.token };
    let seededTenancy = await fetch(tenancyUrl + '/api/circle/identity', {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ handle: 'northwind', displayName: 'North Wind', avatarTone: 'sky' }),
    });
    assert.ok(seededTenancy.ok, 'owner identity seeded');
    const viewerSnapshot = sealSnapshot({
      snapshotVersion: 3,
      kind: 'aerion-public',
      generatedAt: new Date().toISOString(),
      taxonomyVersion: '2026.12.1',
      aggregates: { flights: 0, airports: 0, airlines: 0, aircraft: 0, km: 0 },
      coverage: { airlines: { seen: 0, total: 26 }, aircraft: { seen: 0, total: 30 }, families: { seen: 0, total: 16 } },
      airlines: [],
      aircraft: [],
      revokedAt: null,
    });
    seededTenancy = await fetch(tenancyUrl + '/api/circle/passport/publish', {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ snapshot: viewerSnapshot }),
    });
    assert.ok(seededTenancy.ok, 'owner signed publish on tenancy node');
    const inviteResponse = await fetch(tenancyUrl + '/api/workspaces/' + claim.workspace.id + '/invites', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + claim.token },
      body: JSON.stringify({ email: 'viewer@example.com', name: 'Viewer', role: 'viewer' }),
    });
    assert.ok(inviteResponse.ok, 'viewer invite on isolated tenancy node');
    const invite = await inviteResponse.json();
    const viewerContext = await browser.newContext({
      locale: 'zh-CN', timezoneId: 'Asia/Shanghai', viewport: { width: 1440, height: 900 }, serviceWorkers: 'block',
    });
    try {
      const viewerPage = await viewerContext.newPage();
      const viewerErrors = [];
      const viewerPosts = [];
      viewerPage.on('pageerror', (error) => viewerErrors.push(error.message));
      viewerPage.on('request', (request) => {
        if (request.method() === 'POST') viewerPosts.push(new URL(request.url()).pathname);
      });
      const accepted = await viewerContext.request.post(tenancyUrl + '/api/session/accept', { data: { token: invite.token } });
      assert.ok(accepted.ok(), 'viewer session accepted');
      await viewerPage.goto(tenancyUrl + '/next.html#/passport');
      await viewerPage.locator('.passport-signed[data-state="published-v4"]').waitFor();
      assert.equal(await viewerPage.locator('.passport-status strong').innerText(), '已发布 · Ed25519 签名');
      assert.equal(await viewerPage.locator('.passport-readonly').innerText(), '只读成员可以预览和核验护照，不能发布或撤销');
      assert.equal(await viewerPage.locator('.passport-publish').isDisabled(), true);
      assert.equal(await viewerPage.locator('.passport-revoke').isDisabled(), true);
      assert.equal(await viewerPage.locator('.passport-download').isEnabled(), true);
      assert.equal(await viewerPage.locator('.passport-verify').isEnabled(), true);
      assert.equal(await viewerPage.locator('.passport-verify-result').getAttribute('data-verification-state'), 'valid');
      assert.equal(await viewerPage.locator('.passport-preview').count(), 1);
      assert.deepEqual(viewerPosts.filter((path) => path.startsWith('/api/circle/passport/')), [], 'viewer triggers no passport POSTs');
      const direct = await viewerContext.request.post(tenancyUrl + '/api/circle/passport/revoke', { data: {} });
      assert.equal(direct.status(), 403, 'the server remains authoritative for viewer writes');
      assert.deepEqual(viewerErrors, []);
      console.log('PASS atelier passport: viewer read-only notice, disabled writes, verification and server 403');
    } finally {
      await viewerContext.close();
    }
  } finally {
    tenancy.kill();
    await new Promise((resolve) => {
      if (tenancy.exitCode !== null || tenancy.signalCode !== null) resolve();
      else tenancy.once('exit', resolve);
    });
    await rm(tenancyTemp, { recursive: true, force: true });
  }
}

async function routeOwnershipJourney(browser, url) {
  const errors = [];
  const classicDocuments = [];
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1440, height: 1000 } });
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => d.accept());
  page.on('request', (request) => {
    if (request.resourceType() === 'document' && new URL(request.url()).pathname.endsWith('/classic.html')) {
      classicDocuments.push(request.url());
    }
  });
  try {
    for (const path of ['/#/journey', '/index.html', '/#/overview', '/?github=signed_in', '/?github=created']) {
      await page.goto(url + path);
      await page.locator('.lounge').waitFor();
      assert.equal(new URL(page.url()).search, '');
    }
    await page.goto(url + '/classic.html#/ledger');
    await page.locator('#flight-form').waitFor();
    await page.locator('a.brand').click();
    await page.locator('.lounge').waitFor();
    const rootResponse = await page.goto(url + '/');
    assert.equal(new URL(rootResponse.url()).pathname, '/');
    await page.locator('.lounge').waitFor();
    assert.equal(await page.title(), 'Aerion · Atelier');
    await page.locator('#status').filter({ hasText: '档案已连接。' }).waitFor();
    assert.equal(await page.locator('.ask').count(), 0, 'no duplicate Ask bar');
    assert.equal(await page.locator('form.composer').count(), 1);
    // Shared, bookmarked and history-navigated Atelier routes and aliases enter
    // Atelier directly from the built root; no classic document is requested.
    const atelierRoutes = [
      ['today', '总览'],
      ['flights', '飞行档案'],
      ['atlas', '航空地图'],
      ['hangar', '航空图鉴'],
      ['capture', '录入与复核'],
      ['explore', '探索研究'],
      ['passport', '航空护照'],
      ['favorites', '收藏夹'],
      ['sync', '同步与设备'],
      ['settings', '设置'],
    ];
    const onAtelierRoute = async (name, title) => {
      await page.locator('#nav a[aria-current="page"][href="#/' + name + '"]').waitFor();
      await page.locator('#view[aria-busy=false] > :first-child').waitFor();
      assert.equal(await page.locator('#heading').innerText(), title);
    };
    classicDocuments.length = 0;
    for (const [name, title] of atelierRoutes) {
      await page.goto(url + '/#/' + name);
      await onAtelierRoute(name, title);
      assert.equal(new URL(page.url()).pathname, '/next.html');
      assert.equal(new URL(page.url()).hash, '#/' + name);
    }
    // Direct loads and reloads of every Atelier route resolve to that route and
    // never fall into the unknown-route panel.
    for (const [name, title] of atelierRoutes) {
      await page.goto(url + '/next.html#/' + name);
      await onAtelierRoute(name, title);
      assert.equal(new URL(page.url()).pathname, '/next.html');
      assert.equal(new URL(page.url()).hash, '#/' + name);
      assert.doesNotMatch(await page.locator('#view').innerText(), /未找到页面/);
      await page.reload();
      await onAtelierRoute(name, title);
      assert.equal(new URL(page.url()).pathname, '/next.html');
      assert.equal(new URL(page.url()).hash, '#/' + name);
    }
    // Every route alias reaches its owning Atelier route from the root and keeps
    // the shared fragment; ledger and add also survive reload.
    for (const [alias, name, title] of [
      ['journey', 'today', '总览'],
      ['overview', 'today', '总览'],
      ['ledger', 'flights', '飞行档案'],
      ['logbook', 'flights', '飞行档案'],
      ['add', 'capture', '录入与复核'],
      ['collections', 'hangar', '航空图鉴'],
      ['research', 'explore', '探索研究'],
      ['missions', 'explore', '探索研究'],
      ['profile', 'passport', '航空护照'],
    ]) {
      await page.goto(url + '/#/' + alias);
      await onAtelierRoute(name, title);
      assert.equal(new URL(page.url()).pathname, '/next.html');
      // Home aliases keep the existing strip-to-home choice; every other alias
      // stays in the shared fragment instead of being renamed.
      const expectedHash = alias === 'journey' || alias === 'overview' ? '' : '#/' + alias;
      assert.equal(new URL(page.url()).hash, expectedHash);
      assert.doesNotMatch(await page.locator('#view').innerText(), /未找到页面/);
      if (alias === 'ledger' || alias === 'add') {
        await page.reload();
        await onAtelierRoute(name, title);
        assert.equal(new URL(page.url()).pathname, '/next.html');
        assert.equal(new URL(page.url()).hash, '#/' + alias);
      }
    }
    assert.deepEqual(classicDocuments, [], 'supported routes and aliases must not request classic.html');
    // An unknown Atelier fragment is an explicit not-found panel with a way
    // back to the home route, not a dead end.
    await page.goto(url + '/next.html#/not-a-route');
    await page.getByText('未找到页面').waitFor();
    await page.getByRole('link', { name: '返回总览' }).click();
    await onAtelierRoute('today', '总览');
    assert.equal(new URL(page.url()).hash, '#/today');
    // Back and forward across all hash routes restore the route each entry
    // names, including the home route at the bottom of the stack.
    await page.goto(url + '/next.html#/today');
    await onAtelierRoute('today', '总览');
    const chain = atelierRoutes.slice(1);
    for (const [name, title] of chain) {
      await page.locator('#nav a[href="#/' + name + '"]').click();
      await onAtelierRoute(name, title);
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      await page.goBack();
      if (i > 0) await onAtelierRoute(chain[i - 1][0], chain[i - 1][1]);
      else await onAtelierRoute('today', '总览');
    }
    await page.goForward();
    await onAtelierRoute('flights', '飞行档案');
    // Exact entity ids survive reload and Back/Forward without changing shape.
    await page.goto(url + '/next.html#/ledger');
    await onAtelierRoute('flights', '飞行档案');
    await page.goto(url + '/next.html#/detail/aircraft/B789');
    const detailSheet = page.locator('dialog.exhibit-sheet[open] #exhibit-title');
    await detailSheet.waitFor();
    assert.equal(new URL(page.url()).hash, '#/detail/aircraft/B789');
    await page.reload();
    await detailSheet.waitFor();
    assert.equal(new URL(page.url()).hash, '#/detail/aircraft/B789');
    await page.goBack();
    await onAtelierRoute('flights', '飞行档案');
    assert.equal(new URL(page.url()).hash, '#/ledger');
    await page.goForward();
    await detailSheet.waitFor();
    assert.equal(new URL(page.url()).hash, '#/detail/aircraft/B789');
    assert.deepEqual(classicDocuments, [], 'history navigation across supported routes must not request classic.html');
    for (const path of ['/next.html#/verify', '/#/verify']) {
      await page.goto(url + path);
      await page.locator('.capture-review-panel').waitFor();
      assert.equal(await page.locator('a[href*="classic.html"]').count(), 0);
    }
    for (const hash of ['#/not-a-route', '#/bad%2Fhash']) {
      await page.goto(url + '/' + hash);
      await page.getByText('未找到页面').waitFor();
      assert.equal(new URL(page.url()).origin, new URL(url).origin);
    }
    assert.deepEqual(classicDocuments, []);
    await page.goto(url + '/next.html#/bad%2Fhash');
    await page.getByText('未找到页面').waitFor();
    assert.equal(new URL(page.url()).origin, new URL(url).origin);
    assert.equal(new URL(page.url()).pathname, '/next.html');
    await page.goto(url + '/#/detail/aircraft/B789');
    for (const reload of [false, true]) {
      if (reload) await page.reload();
      await detailSheet.waitFor();
      assert.equal(await detailSheet.innerText(), 'B789');
      assert.equal(new URL(page.url()).hash, '#/detail/aircraft/B789');
      assert.ok(!page.url().includes('classic.html'));
    }
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => location.hash === '#/hangar');
    await detailSheet.waitFor({ state: 'detached' });
    const search = page.locator('#view input[type=search]');
    await search.fill('B789');
    const opener = page.locator('.exhibit a[href="#/detail/aircraft/B789"]');
    await opener.click();
    await page.locator('.exhibit-sheet .sheet-body h2').waitFor();
    await page.goBack();
    await detailSheet.waitFor({ state: 'detached' });
    assert.equal(await search.inputValue(), 'B789');
    assert.ok(await opener.evaluate(a => a === document.activeElement));
    await page.goForward();
    await detailSheet.waitFor();
    for (const path of ['airline/CZ', 'airport/PVG']) {
      await page.goto(url + '/next.html#/detail/' + path);
      await page.waitForFunction(id => document.querySelector('#exhibit-title')?.textContent === id, path.split('/')[1]);
      await page.locator('.exhibit-sheet .sheet-body h2').waitFor();
    }
  } finally {
    await page.close();
  }
  console.log('PASS: route ownership, aliases, detail history and native recovery');
  return errors;
}

// #201 residual slice: native detail identifiers, references and reports in a
// real browser, Q-id entities, width bounds, missing art, unavailable
// intelligence, rapid A→B delayed responses, colour-study separation and
// unchanged collection counts. Runs on its own disposable node with one
// confirmed leg seeded by the caller.
async function exhibitDetailJourney(browser, url) {
  const errors = [];
  const classicDocuments = [];
  const writes = [];
  const track = (page, tag = '') => {
    page.on('pageerror', (error) => errors.push((tag ? tag + ': ' : '') + error.message));
    page.on('request', (request) => {
      const parsed = new URL(request.url());
      if (request.resourceType() === 'document' && parsed.pathname.endsWith('/classic.html')) {
        classicDocuments.push(request.url());
      }
      if (request.method() !== 'GET' && request.method() !== 'HEAD' && parsed.pathname.startsWith('/api/')) {
        writes.push(request.method() + ' ' + parsed.pathname);
      }
    });
    return page;
  };
  const sheet = 'dialog.exhibit-sheet[open]';
  const waitStatus = async (page, pattern = /\S/) => {
    await page.locator(sheet + ' .sheet-body > p[aria-live="polite"]').filter({ hasText: pattern }).waitFor();
  };
  const sheetText = (page) => page.locator(sheet + ' .sheet-body').textContent();
  const openDetail = async (page, kind, id, heading) => {
    await page.goto(url + '/next.html#/detail/' + kind + '/' + encodeURIComponent(id));
    await page.waitForFunction(([kindName, wanted]) => {
      const title = document.querySelector('dialog.exhibit-sheet[open] #exhibit-title');
      const headingNode = document.querySelector('dialog.exhibit-sheet[open] .sheet-body h2');
      return location.hash === '#/detail/' + kindName + '/' + wanted &&
        title?.textContent === wanted && headingNode?.textContent?.trim();
    }, [kind, id]);
    const h2 = (await page.locator(sheet + ' .sheet-body h2').innerText()).trim();
    if (heading instanceof RegExp) assert.match(h2, heading);
    else assert.equal(h2, heading);
    return h2;
  };
  const mainContext = await browser.newContext({
    locale: 'zh-CN',
    viewport: { width: 1440, height: 1000 },
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const page = track(await mainContext.newPage(), 'detail');
  try {
    // Collection counts and the colour study stay independent from the detail
    // sheet, and neither operation writes archive state.
    await page.goto(url + '/next.html#/hangar');
    await page.locator('#view .exhibit').first().waitFor();
    const countFor = async (dimension) => {
      await page.locator('#view select').selectOption(dimension);
      await page.waitForFunction(() => (document.querySelector('#view .panel > div > p.muted')?.textContent || '').startsWith('已体验 1 /'));
      return (await page.locator('#view .panel > div > p.muted').innerText()).trim();
    };
    const countsBefore = {
      aircraft: await countFor('aircraft'),
      airline: await countFor('airline'),
      marketing: await countFor('marketing'),
    };
    for (const value of Object.values(countsBefore)) {
      assert.match(value, /^已体验 1 \/ \d+（当前目录范围）；0 项未归类。$/);
    }
    await countFor('aircraft');
    const search = page.locator('#view input[type=search]');
    await search.fill('B789');
    const card = page.locator('#view .exhibit').filter({ hasText: 'B789' }).first();
    await card.waitFor();
    const writesBefore = writes.length;
    await card.getByRole('button', { name: /查看原厂涂装/ }).click();
    const studio = page.locator('dialog.studio[open]');
    await studio.waitFor();
    assert.equal(await page.locator(sheet).count(), 0, 'colour study opens without the detail sheet');
    assert.equal(await page.locator(sheet + ' dialog.studio').count(), 0, 'colour study is not inside the detail sheet');
    assert.equal(new URL(page.url()).hash, '#/hangar');
    assert.equal(await studio.locator('button[data-finish]').count(), 4, 'colour study keeps its finish choices');
    await studio.locator('button[data-finish="MU"]').click();
    await page.waitForFunction(() => document.querySelector('dialog.studio[open] button[data-finish="MU"]')?.getAttribute('aria-pressed') === 'true');
    assert.match(await studio.innerText(), /航司配色示意 · 不代表机队或实际执飞涂装/);
    assert.equal(await page.locator(sheet).count(), 0, 'the finish change does not open the detail sheet');
    await page.keyboard.press('Escape');
    await page.locator('dialog.studio').waitFor({ state: 'detached' });
    await card.locator('a[href="#/detail/aircraft/B789"]').click();
    await page.locator(sheet + ' .sheet-body h2').filter({ hasText: '787-9' }).waitFor();
    assert.equal(new URL(page.url()).hash, '#/detail/aircraft/B789');
    assert.equal(await page.locator('dialog.studio').count(), 0, 'detail sheet opens without the colour study');
    await page.keyboard.press('Escape');
    await page.locator(sheet).waitFor({ state: 'detached' });
    await page.waitForFunction(() => location.hash === '#/hangar');
    assert.equal(await search.inputValue(), 'B789', 'closing detail keeps the Hangar query');
    assert.equal(writes.length, writesBefore, 'colour study and detail interactions write no archive state');
    const countsAfter = {
      aircraft: await countFor('aircraft'),
      airline: await countFor('airline'),
      marketing: await countFor('marketing'),
    };
    assert.deepEqual(countsAfter, countsBefore, 'collection counts do not change');
    await countFor('aircraft');

    // Q-id aircraft, Q-id airline, shared airline code, ambiguous designator,
    // airport code and the unresolved airport Q-id limit.
    await openDetail(page, 'aircraft', 'Q92162002', '空中客车A350-900');
    await waitStatus(page, /\S/);
    let text = await sheetText(page);
    for (const needle of ['标识', 'Q-id', 'Q92162002', '型号代码', 'A359', '制造商', 'Airbus SAS', '别名', '参考', '来源', '许可', 'CC0-1.0', '检索于', '2026-12-15', '规则', '2026.12.15', 'Wikidata', '历史观测来源', 'BTS T-100', '报告']) {
      assert.ok(text.includes(needle), 'Q-id aircraft detail includes ' + needle);
    }
    assert.match(await page.locator(sheet + ' .sheet-body > p[aria-live="polite"]').innerText(), /历史航线 · /);
    assert.equal(await page.locator(sheet + ' figure img').count(), 1, 'art-ready Q-id aircraft keeps its figure');
    const libraryLink = page.locator(sheet + ' a[href="https://wikidata.demo.openlinksw.com/sparql"]');
    assert.equal(await libraryLink.count(), 1, 'library source URL is a link');
    assert.equal(await libraryLink.getAttribute('target'), '_blank');
    assert.equal(await libraryLink.getAttribute('rel'), 'noopener noreferrer');
    assert.equal(await page.locator(sheet + ' a[href="https://www.wikidata.org/wiki/Q92162002"]').count(), 1);

    await openDetail(page, 'airline', 'Q291796', '中国东方航空');
    await waitStatus(page, /\S/);
    text = await sheetText(page);
    for (const needle of ['Q-id', 'Q291796', 'IATA', 'MU', 'ICAO', 'CES', '别名', '东航', '参考', 'Wikidata', '历史观测来源']) {
      assert.ok(text.includes(needle), 'Q-id airline detail includes ' + needle);
    }
    assert.equal(await page.locator(sheet + ' a[href="https://www.wikidata.org/wiki/Q291796"]').count(), 1);

    await openDetail(page, 'airline', 'Q9325', '汉莎航空');
    text = await sheetText(page);
    for (const needle of ['Q-id', 'Q9325', 'IATA', 'LH', 'ICAO', 'DLH', '这个条目没有可单独寻址的代码，无法对应素材', '缺少唯一对应代码，未关联个人记录']) {
      assert.ok(text.includes(needle), 'shared-code airline detail includes ' + needle);
    }
    assert.equal(await page.locator(sheet + ' figure').count(), 0);

    await openDetail(page, 'aircraft', 'Q15623412', 'Boeing 737-200');
    text = await sheetText(page);
    for (const needle of ['Q-id', 'Q15623412', '未发布：候选代号被多个机型共用', '候选型号代码', 'B732 · VC96', '没有可单独寻址的代码', '缺少唯一对应代码']) {
      assert.ok(text.includes(needle), 'ambiguous Q-id aircraft detail includes ' + needle);
    }

    await openDetail(page, 'airport', 'PVG', 'Shanghai Pudong International Airport');
    await waitStatus(page, /\S/);
    text = await sheetText(page);
    for (const needle of ['标识', '代码', 'PVG', '国家/地区', 'CN', '坐标', '参考', 'OurAirports', '报告']) {
      assert.ok(text.includes(needle), 'airport detail includes ' + needle);
    }
    assert.equal(await page.locator(sheet + ' figure').count(), 0);

    await openDetail(page, 'airport', 'Q12345', '名称未知');
    text = await sheetText(page);
    for (const needle of ['标识', '请求编号', 'Q12345', '参考', 'OurAirports']) {
      assert.ok(text.includes(needle), 'unresolved airport Q-id still renders ' + needle);
    }

    // Missing artwork removes only the figure, never the entity.
    await openDetail(page, 'aircraft', 'B752', '757-200');
    await waitStatus(page, /\S/);
    text = await sheetText(page);
    for (const needle of ['标识', 'B752', '素材待补：素材包中没有这个条目', '参考', '观测证据', '报告']) {
      assert.ok(text.includes(needle), 'missing-art detail keeps ' + needle);
    }
    assert.equal(await page.locator(sheet + ' figure').count(), 0, 'missing artwork leaves no figure');
    assert.match(await page.locator(sheet + ' .sheet-body > p[aria-live="polite"]').innerText(), /历史航线 · /);

    // Native reports: preview, copy, GitHub prefill, no legacy bridge and the
    // local-single-user boundary (no operator submit button).
    await openDetail(page, 'aircraft', 'B789', '787-9');
    await waitStatus(page, /\S/);
    const reports = page.locator(sheet + ' section.sheet-reports');
    await reports.waitFor();
    assert.equal((await reports.locator('h3').innerText()).trim(), '报告');
    const reportDetails = reports.locator('details.sheet-report');
    assert.equal(await reportDetails.evaluate((node) => node.open), false);
    await reportDetails.locator('summary').click();
    await page.waitForFunction(() => document.querySelector('dialog.exhibit-sheet[open] .sheet-reports details.sheet-report')?.open === true);
    assert.deepEqual(
      await reportDetails.locator('select option').evaluateAll((nodes) => nodes.map((node) => node.value)),
      ['stale', 'wrong', 'missing', 'artwork'],
    );
    assert.equal(await reportDetails.locator('textarea').evaluate((node) => node.maxLength), 500);
    let preview = await reportDetails.locator('.data-report-preview').innerText();
    assert.match(preview, /\[数据反馈\] 机型 B789 · 787-9：数据过时/);
    assert.match(preview, /条目：机型 B789 · 787-9/);
    assert.match(preview, /数据截止：\d{4}-\d{2}/);
    assert.match(preview, /不包含任何飞行记录/);
    await reportDetails.locator('select').selectOption('wrong');
    await reportDetails.locator('textarea').fill('这个机型的最大座位数应为 300');
    preview = await reportDetails.locator('.data-report-preview').innerText();
    assert.match(preview, /数据有误/);
    assert.ok(preview.includes('这个机型的最大座位数应为 300'));
    const issueLink = reportDetails.getByRole('link', { name: '在 GitHub 提交问题单' });
    const issueHref = await issueLink.getAttribute('href');
    assert.match(issueHref, /^https:\/\/github\.com\/HugoXK\/aerion\/issues\/new\?title=/);
    assert.ok(issueHref.includes('body='));
    assert.equal(await issueLink.getAttribute('target'), '_blank');
    assert.equal(await issueLink.getAttribute('rel'), 'noopener noreferrer');
    await reportDetails.getByRole('button', { name: '复制内容' }).click();
    await reportDetails.locator('.report-status').filter({ hasText: '已复制反馈内容；尚未提交。' }).waitFor();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    assert.ok(copied.includes('这个机型的最大座位数应为 300'), 'copy carries the typed note');
    assert.ok(copied.includes('不包含任何飞行记录'));
    assert.equal(await reports.locator('a[href*="classic.html"]').count(), 0);
    assert.equal(await reports.getByRole('button', { name: '提交给节点运营方' }).count(), 0, 'local-single-user offers no operator submit');
    assert.ok((await reports.innerText()).includes('应用不会自动上传任何内容'));

    // Width-specific sheet bounds at supported widths.
    for (const [width, height] of [[390, 844], [768, 900], [1024, 768], [1440, 900]]) {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(60);
      const box = await page.locator(sheet).evaluate((node) => {
        const rect = node.getBoundingClientRect();
        const body = node.querySelector('.sheet-body');
        const closeButton = node.querySelector('header button');
        const closeRect = closeButton?.getBoundingClientRect();
        const header = node.querySelector('header');
        return {
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
          right: rect.right,
          innerWidth,
          innerHeight,
          headerHeight: header?.getBoundingClientRect().height || 0,
          overflowX: document.documentElement.scrollWidth > innerWidth + 1,
          bodyOverflowX: body ? body.scrollWidth > body.clientWidth + 1 : null,
          closeInside: closeRect ? closeRect.left >= rect.left - 1 && closeRect.right <= rect.right + 1 : false,
        };
      });
      const expected = Math.min(width, 540);
      assert.ok(Math.abs(box.width - expected) <= 1, `detail sheet width ${width}`);
      assert.ok(Math.abs(box.x - (width - expected)) <= 1, `detail sheet x ${width}`);
      assert.ok(Math.abs(box.right - width) <= 1, `detail sheet right ${width}`);
      assert.ok(Math.abs(box.y) <= 1, `detail sheet y ${width}`);
      assert.ok(Math.abs(box.height - height) <= 1, `detail sheet height ${width}`);
      assert.equal(box.overflowX, false, `no page horizontal overflow at ${width}`);
      assert.equal(box.bodyOverflowX, false, `no sheet body horizontal overflow at ${width}`);
      assert.equal(box.closeInside, true, `detail close control fits at ${width}`);
      assert.ok(box.headerHeight > 0);
    }
  } finally {
    await mainContext.close();
  }

  // English labels and report bridge.
  const englishContext = await browser.newContext({ locale: 'en-US', viewport: { width: 1440, height: 1000 } });
  try {
    const english = track(await englishContext.newPage(), 'en');
    await openDetail(english, 'aircraft', 'Q92162002', 'Airbus A350-900');
    await waitStatus(english, /Past routes|No past routes/);
    const text = await sheetText(english);
    for (const needle of ['Identifiers', 'Q-id', 'Q92162002', 'Designator', 'A359', 'References', 'Source', 'Licence', 'CC0-1.0', 'Retrieved', '2026-12-15', 'Rule', '2026.12.15', 'Wikidata', 'Asset credit', 'Reports', 'Found stale or wrong data?']) {
      assert.ok(text.includes(needle), 'English detail includes ' + needle);
    }
    assert.equal(await english.locator(sheet + ' button').filter({ hasText: 'Submit to the node operator' }).count(), 0);
    assert.match(await english.locator(sheet + ' .sheet-body > p[aria-live="polite"]').innerText(), /Past routes · /);
  } finally {
    await englishContext.close();
  }

  // Rapid A→B with a delayed intelligence response for A.
  const intelligenceContext = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' });
  try {
    const race = track(await intelligenceContext.newPage(), 'race-intelligence');
    let noteSeen;
    const seen = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for delayed intelligence request')), 15000);
      noteSeen = () => { clearTimeout(timer); resolve(); };
    });
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    await race.route(
      (target) => target.pathname === '/api/intelligence/aircraft' && target.searchParams.get('code') === 'B789',
      async (route) => {
        noteSeen();
        await gate;
        await route.continue();
      },
    );
    await race.goto(url + '/next.html#/detail/aircraft/B789');
    await seen;
    await race.evaluate(() => { location.hash = '#/detail/aircraft/A359'; });
    await race.waitForFunction(() => location.hash === '#/detail/aircraft/A359' &&
      document.querySelector('dialog.exhibit-sheet[open] #exhibit-title')?.textContent === 'A359' &&
      document.querySelector('dialog.exhibit-sheet[open] .sheet-body h2')?.textContent?.trim() === 'A350-900');
    await waitStatus(race, /\S/);
    const observationBefore = await race.locator(sheet + ' .sheet-body > p[aria-live="polite"]').textContent();
    const bodyBefore = await race.locator(sheet + ' .sheet-body').textContent();
    release();
    await race.waitForTimeout(250);
    assert.equal(await race.locator(sheet + ' #exhibit-title').textContent(), 'A359');
    assert.equal(await race.locator(sheet).count(), 1);
    assert.equal(await race.locator(sheet + ' .sheet-body > p[aria-live="polite"]').textContent(), observationBefore,
      'delayed intelligence for A cannot overwrite B observations');
    assert.equal(await race.locator(sheet + ' .sheet-body').textContent(), bodyBefore,
      'delayed intelligence for A cannot rerender B detail');
    assert.ok(!bodyBefore.includes('787-9') && !bodyBefore.includes('B789'));
  } finally {
    await intelligenceContext.close();
  }

  // Rapid A→B while A waits for the library pack.
  const libraryContext = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' });
  try {
    const race = track(await libraryContext.newPage(), 'race-library');
    let noteSeen;
    const seen = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for delayed library request')), 15000);
      noteSeen = () => { clearTimeout(timer); resolve(); };
    });
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    await race.route(
      (target) => target.pathname.endsWith('/data/library/passenger-library.json'),
      async (route) => {
        noteSeen();
        await gate;
        await route.continue();
      },
    );
    await race.goto(url + '/next.html#/detail/aircraft/Q92162002');
    await seen;
    await race.evaluate(() => { location.hash = '#/detail/aircraft/B789'; });
    await race.waitForFunction(() => location.hash === '#/detail/aircraft/B789' &&
      document.querySelector('dialog.exhibit-sheet[open] #exhibit-title')?.textContent === 'B789' &&
      document.querySelector('dialog.exhibit-sheet[open] .sheet-body h2')?.textContent?.trim() === '787-9');
    await waitStatus(race, /\S/);
    const before = await race.locator(sheet + ' .sheet-body').textContent();
    release();
    await race.waitForTimeout(250);
    assert.equal(await race.locator(sheet + ' #exhibit-title').textContent(), 'B789');
    assert.equal(await race.locator(sheet).count(), 1);
    const after = await race.locator(sheet + ' .sheet-body').textContent();
    assert.equal(after, before, 'delayed library load for A cannot rerender B detail');
    assert.ok(!after.includes('Q92162002') && !after.includes('空中客车A350-900'));
  } finally {
    await libraryContext.close();
  }

  // Unavailable intelligence keeps the entity, identifiers, references and
  // reports visible.
  const unavailableContext = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' });
  try {
    const unavailable = track(await unavailableContext.newPage(), 'unavailable');
    await unavailable.route(
      (target) => target.pathname === '/api/intelligence/aircraft' && target.searchParams.get('code') === 'A359',
      (route) => route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Service unavailable', code: 'unavailable' }),
      }),
    );
    await openDetail(unavailable, 'aircraft', 'A359', 'A350-900');
    await unavailable.locator(sheet + ' .sheet-body > p[aria-live="polite"][hidden]').waitFor({ state: 'attached' });
    const text = await sheetText(unavailable);
    for (const needle of ['标识', 'A359', '参考', '报告']) {
      assert.ok(text.includes(needle), 'unavailable-intelligence detail keeps ' + needle);
    }
    assert.equal(await unavailable.locator(sheet + ' figure').count(), 1);
  } finally {
    await unavailableContext.close();
  }

  assert.deepEqual(classicDocuments, [], 'detail journeys never request classic.html');
  assert.deepEqual(errors, []);
  console.log('PASS: detail sheet identifiers, references, native reports, Q-id entities, widths, colour study separation, delayed A→B and missing/unavailable fallbacks');
}

const url = 'http://127.0.0.1:' + port;
// #186: private selection lifecycle through real native file pickers on an
// isolated disposable node. Uses actual fixture files in a temporary folder,
// never fulfills app routes and records requests/storage writes for assertions.
async function selectionPickerJourney(browser, url) {
  const errors = [];
  const requests = [];
  const fixtureDir = await mkdtemp(join(tmpdir(), 'aerion-selection-'));
  const fixture = (name) => join(fixtureDir, name);
  const pngBytes = await readFile('test/fixtures/capture/bcbp.png');
  const pngPath = fixture('boarding.png');
  const jpegPath = fixture('photo.jpeg');
  const webpPath = fixture('photo.webp');
  const txtPath = fixture('itinerary.txt');
  const pdfPath = fixture('ticket.pdf');
  const emptyPath = fixture('empty.png');
  const fakePngPath = fixture('fake.png');
  const fakePdfPath = fixture('fake.pdf');
  const badTxtPath = fixture('bad.txt');
  const oversizedPath = fixture('oversized.png');
  const renamedPath = fixture('renamed.jpg');
  const gifPath = fixture('anim.gif');
  const longTxtPath = fixture('long.txt');
  const hostileName = '<img src=x onerror=window.__xss=1>' + 'a'.repeat(90) + '.png';
  const hostilePath = fixture(hostileName);
  const marker = 'PRIVATE_SELECTION_MARKER_186';
  const textBytes = new TextEncoder().encode('2030-06-01 MU5101 PVG HKG\n' + marker + '\n<b>not markup</b>\n');
  const longText = 'A'.repeat(20500) + marker;
  const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n', 'latin1');
  const gifBytes = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0, 0, 0, 0, 0x3b]);
  const oversized = Buffer.alloc(8 * 1024 * 1024 + 1);
  pngBytes.copy(oversized, 0, 0, 12);
  const maker = await browser.newPage();
  let encoded;
  try {
    encoded = await maker.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 4;
      canvas.height = 4;
      const context = canvas.getContext('2d');
      context.fillStyle = '#2f6fab';
      context.fillRect(0, 0, 4, 4);
      return {
        jpeg: canvas.toDataURL('image/jpeg').split(',')[1],
        webp: canvas.toDataURL('image/webp').split(',')[1],
      };
    });
  } finally {
    await maker.close();
  }
  const jpegBytes = Buffer.from(encoded.jpeg, 'base64');
  const webpBytes = Buffer.from(encoded.webp, 'base64');
  assert.equal(jpegBytes.subarray(0, 3).toString('hex'), 'ffd8ff', 'fixture jpeg is a real JPEG');
  assert.equal(webpBytes.subarray(0, 4).toString(), 'RIFF', 'fixture webp is a real WebP');
  assert.equal(webpBytes.subarray(8, 12).toString(), 'WEBP');
  await writeFile(pngPath, pngBytes);
  await writeFile(jpegPath, jpegBytes);
  await writeFile(webpPath, webpBytes);
  await writeFile(txtPath, textBytes);
  await writeFile(longTxtPath, longText);
  await writeFile(pdfPath, pdfBytes);
  await writeFile(emptyPath, Buffer.alloc(0));
  await writeFile(fakePngPath, Buffer.from('not an image'));
  await writeFile(fakePdfPath, Buffer.from('not a pdf'));
  await writeFile(badTxtPath, Buffer.from([0xff, 0xfe, 0xfd]));
  await writeFile(oversizedPath, oversized);
  await writeFile(renamedPath, pngBytes);
  await writeFile(gifPath, gifBytes);
  await writeFile(hostilePath, pngBytes);

  const context = await browser.newContext({
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    viewport: { width: 1440, height: 900 },
    hasTouch: true,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('request', (request) => requests.push({ url: request.url(), method: request.method() }));
  let chooserCount = 0;
  page.on('filechooser', () => {
    chooserCount += 1;
  });
  await page.addInitScript(() => {
    window.__selectionSpy = { storage: [], idb: 0, created: [], revoked: [] };
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      window.__selectionSpy.storage.push(['set', String(key), String(value)]);
      return setItem.call(this, key, value);
    };
    const removeItem = Storage.prototype.removeItem;
    Storage.prototype.removeItem = function (key) {
      window.__selectionSpy.storage.push(['remove', String(key)]);
      return removeItem.call(this, key);
    };
    const clear = Storage.prototype.clear;
    Storage.prototype.clear = function () {
      window.__selectionSpy.storage.push(['clear']);
      return clear.call(this);
    };
    if (window.indexedDB) {
      const open = indexedDB.open.bind(indexedDB);
      indexedDB.open = (...args) => {
        window.__selectionSpy.idb += 1;
        return open(...args);
      };
    }
    const createObjectURL = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (object) => {
      const value = createObjectURL(object);
      window.__selectionSpy.created.push(value);
      return value;
    };
    const revokeObjectURL = URL.revokeObjectURL.bind(URL);
    URL.revokeObjectURL = (value) => {
      window.__selectionSpy.revoked.push(value);
      return revokeObjectURL(value);
    };
  });
  const readSpy = () => page.evaluate(() => ({
    storage: window.__selectionSpy.storage.slice(),
    idb: window.__selectionSpy.idb,
    created: window.__selectionSpy.created.slice(),
    revoked: window.__selectionSpy.revoked.slice(),
  }));
  const stateOf = () => page.evaluate(() => ({
    href: location.href,
    history: history.length,
    scrollY: window.scrollY,
    draft: document.querySelector('.composer input[type=search]')?.value ?? null,
  }));
  const imageButton = () => page.locator('.composer button[type=button]').nth(0);
  const documentButton = () => page.locator('.composer button[type=button]').nth(1);
  const removeButton = () => page.locator('.composer-remove');
  const feedback = () => page.locator('.composer-feedback').innerText();
  const chipName = () => page.locator('.composer-chip-name').innerText();
  const chipDetail = () => page.locator('.composer-chip-detail').innerText();
  const switchLanguage = async (value, label) => {
    // Scroll events dismiss the native popover; settle at the top first.
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(80);
    await page.locator('#language-trigger').click();
    const choice = page.locator(`#language-choices button[data-value="${value}"]`);
    await choice.waitFor({ state: 'visible' });
    await choice.click();
    await page.locator('#language-choices').waitFor({ state: 'hidden' });
    if (label) await page.getByLabel(label).waitFor();
  };
  const waitSettled = async () => {
    await page.waitForFunction(() => {
      const feedbackNode = document.querySelector('.composer-feedback');
      return feedbackNode && !feedbackNode.textContent.includes('正在检查');
    });
  };
  const assertNoWrites = (mark, label) => {
    const recent = requests.slice(mark.requests);
    const writes = recent.filter((entry) => !['GET', 'HEAD', 'OPTIONS'].includes(entry.method));
    assert.deepEqual(writes, [], label + ' issues no write request');
    const thirdParty = recent.filter(
      (entry) =>
        !entry.url.startsWith(url) && !entry.url.startsWith('blob:') && !entry.url.startsWith('data:'),
    );
    assert.deepEqual(thirdParty, [], label + ' makes no third-party request');
  };
  let requestMark = requests.length;
  try {
    await page.goto(url + '/');
    await page.locator('.lounge').waitFor();
    await page.locator('.composer').waitFor();
    await page.locator('.composer button[type=button]').first().waitFor();
    const introSpy = await readSpy();
    assert.equal(introSpy.idb, 0, 'home load opens no IndexedDB database');
    // Structure: two native type=button controls, two hidden single-file
    // inputs, no camera capture, accept is only a hint, separate paste path.
    assert.equal(await page.locator('.composer').evaluate((el) => el.tagName), 'FORM');
    assert.equal(await page.locator('.composer input[type=search]').count(), 1);
    assert.equal(await page.locator('.composer button[type=button]').count(), 3);
    assert.equal(await page.locator('.composer button[type=submit]').count(), 1);
    assert.deepEqual(
      await page.locator('.composer button[type=button]').evaluateAll((nodes) =>
        nodes.map((node) => ({ type: node.type, label: node.getAttribute('aria-label') })),
      ),
      [
        { type: 'button', label: '选择图片' },
        { type: 'button', label: '选择文档' },
        { type: 'button', label: '语音输入' },
      ],
    );
    const inputs = page.locator('.composer-inputs input[type=file]');
    assert.equal(await inputs.count(), 2);
    assert.deepEqual(
      await inputs.evaluateAll((nodes) =>
        nodes.map((node) => ({
          accept: node.accept,
          multiple: node.multiple,
          capture: node.hasAttribute('capture'),
          hidden: node.hidden,
        })),
      ),
      [
        { accept: 'image/png,image/jpeg,image/webp', multiple: false, capture: false, hidden: true },
        { accept: '.txt,.pdf,text/plain,application/pdf', multiple: false, capture: false, hidden: true },
      ],
    );
    const paste = page.locator('.composer-paste');
    assert.equal(await paste.innerText(), '粘贴行程文字');
    assert.equal(await paste.getAttribute('href'), '#/capture');
    const search = page.locator('.composer input[type=search]');
    await search.fill('PVG to LHR');
    await page.locator('.composer').scrollIntoViewIfNeeded();
    assert.equal(await search.inputValue(), 'PVG to LHR');
    const pick = async (button, files, mode = 'click') => {
      await button.scrollIntoViewIfNeeded();
      const beforeState = await stateOf();
      const beforeChooser = chooserCount;
      const beforeSpy = await readSpy();
      const chooserPromise = page.waitForEvent('filechooser');
      if (mode === 'keyboard') {
        await button.focus();
        await page.keyboard.press('Enter');
      } else if (mode === 'touch') {
        const box = await button.boundingBox();
        assert.ok(box && box.width > 0 && box.height > 0, 'touch target has a box');
        await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
      } else {
        await button.click();
      }
      const chooser = await chooserPromise;
      assert.equal(chooserCount, beforeChooser + 1, 'exactly one filechooser before navigation');
      const afterOpen = await stateOf();
      assert.deepEqual(afterOpen, beforeState, 'picker click keeps URL, history, draft and scroll');
      if (files !== undefined) {
        await chooser.setFiles(files);
        await waitSettled();
        await page.waitForTimeout(50);
        assert.equal(chooserCount, beforeChooser + 1, 'no second filechooser');
        const afterState = await stateOf();
        assert.deepEqual(afterState, beforeState, 'selection keeps URL, history, draft and scroll');
      }
      return { beforeState, beforeChooser, beforeSpy };
    };
    requestMark = requests.length;
    const clickMark = await pick(imageButton(), pngPath, 'click');
    assert.equal(await chipName(), 'boarding.png');
    assert.equal(await chipDetail(), 'PNG 图片 · 5.1 KB');
    assert.equal(await page.locator('.composer-preview').count(), 1);
    const firstPreview = await page.locator('.composer-preview').getAttribute('src');
    assert.match(firstPreview, /^blob:/);
    assert.equal(await page.locator('.composer-preview').evaluate((img) => img.complete && img.naturalWidth > 0), true);
    assert.equal(await feedback(), '已在本机选择证据，尚未上传。');
    assert.equal(await search.inputValue(), 'PVG to LHR', 'question draft is separate from selection');
    assert.equal(await page.locator('.composer button[type=submit]').isDisabled(), true, 'send disabled for unconsumed evidence');
    assert.equal(
      await page.evaluate(() => document.activeElement === document.querySelector('.composer button[type=button]')),
      true,
      'success keeps focus on the trigger',
    );
    assert.equal(await page.evaluate(() => document.querySelector('.composer-inputs input[type=file]').value), '', 'input.value reset after reading');
    let afterSelect = await readSpy();
    assert.equal(afterSelect.storage.length, clickMark.beforeSpy.storage.length, 'selection writes no storage');
    assert.equal(afterSelect.idb, clickMark.beforeSpy.idb, 'selection opens no IndexedDB');
    assert.equal(afterSelect.created.length, clickMark.beforeSpy.created.length + 1);
    assert.equal(afterSelect.revoked.length, clickMark.beforeSpy.revoked.length);
    assertNoWrites({ requests: requestMark }, 'image selection');
    const firstCreated = afterSelect.created.at(-1);

    // Same-file reselection by keyboard replaces and revokes the prior URL.
    await pick(imageButton(), pngPath, 'keyboard');
    assert.equal(await chipName(), 'boarding.png');
    assert.equal(await feedback(), '已在本机选择证据，尚未上传。');
    let afterSame = await readSpy();
    assert.equal(afterSame.revoked.includes(firstCreated), true, 'same-file replacement revokes the old preview URL');
    assert.equal(await page.locator('.composer-preview').getAttribute('src'), afterSame.created.at(-1));
    assertNoWrites({ requests: requestMark }, 'same-file reselection');

    // Cancel keeps selection, focus and question; a cancelled picker writes nothing.
    const currentPreview = await page.locator('.composer-preview').getAttribute('src');
    const cancelBeforeSpy = await readSpy();
    const cancelBeforeState = await stateOf();
    const cancelChooser = page.waitForEvent('filechooser');
    await imageButton().click();
    const chosen = await cancelChooser;
    await chosen.setFiles([]);
    await page.evaluate(() => document.querySelector('.composer-inputs input[type=file]').dispatchEvent(new Event('cancel')));
    await page.waitForTimeout(40);
    const cancelMark = { beforeSpy: cancelBeforeSpy };
    assert.equal(await chipName(), 'boarding.png');
    assert.equal(await page.locator('.composer-preview').getAttribute('src'), currentPreview);
    assert.equal(await search.inputValue(), 'PVG to LHR');
    assert.equal(
      await page.evaluate(() => document.activeElement === document.querySelector('.composer button[type=button]')),
      true,
      'cancel returns focus to the trigger',
    );
    assert.equal(await page.locator('.composer button[type=submit]').isDisabled(), true);
    let afterCancel = await readSpy();
    assert.equal(afterCancel.storage.length, cancelMark.beforeSpy.storage.length);
    assert.equal(afterCancel.revoked.length, cancelMark.beforeSpy.revoked.length);
    assertNoWrites({ requests: requestMark }, 'cancel');
    assert.deepEqual(await stateOf(), cancelBeforeState, 'cancel keeps URL, history, draft and scroll');

    // Invalid files keep the prior valid selection and give safe localized feedback.
    for (const [button, path, expected] of [
      [imageButton, fakePngPath, '文件内容与类型或扩展名不符，已保留之前的选择。'],
      [imageButton, renamedPath, '文件内容与类型或扩展名不符，已保留之前的选择。'],
      [imageButton, emptyPath, '所选文件为空，已保留之前的选择。'],
      [imageButton, oversizedPath, '图片超过 8 MB 上限，已保留之前的选择。'],
      [documentButton, fakePdfPath, '文件内容与类型或扩展名不符，已保留之前的选择。'],
      [documentButton, badTxtPath, '文本不是有效的 UTF-8 编码，已保留之前的选择。'],
      [documentButton, gifPath, '请选择 UTF-8 编码的 .txt 或 PDF，已保留之前的选择。'],
    ]) {
      const invalidMark = await pick(button(), path, 'click');
      assert.equal(await feedback(), expected, 'localized rejection for ' + path);
      assert.equal(await page.locator('.composer-feedback').getAttribute('data-error'), 'true');
      assert.equal(await chipName(), 'boarding.png', 'prior selection survives ' + path);
      assert.equal(await page.locator('.composer-preview').getAttribute('src'), currentPreview);
      assert.equal(await search.inputValue(), 'PVG to LHR');
      assert.equal(await page.locator('.composer button[type=submit]').isDisabled(), true);
      const invalidSpy = await readSpy();
      assert.equal(invalidSpy.storage.length, invalidMark.beforeSpy.storage.length);
      assert.equal(invalidSpy.idb, invalidMark.beforeSpy.idb);
      assert.equal(invalidSpy.revoked.length, invalidMark.beforeSpy.revoked.length);
      assertNoWrites({ requests: requestMark }, 'invalid selection ' + path);
    }

    // Hostile filename is rendered as text, truncated, and injects nothing.
    await pick(imageButton(), hostilePath, 'click');
    const safeName = await chipName();
    assert.ok(Array.from(safeName).length <= 64 && safeName.endsWith('…'));
    assert.ok(safeName.startsWith('<img src=x onerror=window.__xss=1>'));
    assert.equal(await page.locator('.composer-chip img[src="x"]').count(), 0);
    assert.equal(await page.evaluate(() => window.__xss), undefined, 'hostile filename never executes');
    assert.equal(await page.locator('.composer-preview').count(), 1);
    await page.waitForTimeout(30);
    assert.equal(await page.evaluate(() => window.__xss), undefined);

    // Touch replacement with a UTF-8 text file: local text preview, still not parsed.
    await pick(documentButton(), txtPath, 'touch');
    assert.equal(await chipName(), 'itinerary.txt');
    assert.equal(await chipDetail(), 'UTF-8 文本 · ' + (textBytes.length < 1024 ? textBytes.length + ' B' : '1.0 KB'));
    assert.equal(await page.locator('.composer-preview').count(), 0, 'replacing an image revokes and removes its preview');
    assert.equal(await page.locator('.composer-text-preview').count(), 1);
    assert.match(await page.locator('.composer-text-preview').innerText(), /PRIVATE_SELECTION_MARKER_186/);
    assert.match(await page.locator('.composer-chip-note').innerText(), /选择文件不会自动解析/);
    assert.equal(await search.inputValue(), 'PVG to LHR');
    assert.equal(await page.locator('.composer button[type=submit]').isDisabled(), true);

    // Long text is bounded and truncated to 20,000 characters, never stored.
    await pick(documentButton(), longTxtPath, 'click');
    assert.equal(await chipName(), 'long.txt');
    assert.equal(await page.locator('.review-file').count(), 0);
    const longPreview = await page.locator('.composer-text-preview').innerText();
    assert.ok(longPreview.length <= 241 && longPreview.endsWith('…'));
    assert.equal(longPreview.includes('PRIVATE_SELECTION_MARKER_186'), false);
    assert.match(await page.locator('.composer-chip-note').innerText(), /超过 20,000 字符的部分已截断/);

    // Local preview is not persisted while a selection is active.
    const beforeLocaleSpy = await readSpy();
    const beforeLocaleState = await stateOf();
    await switchLanguage('en', 'Research question');
    assert.equal(await page.locator('.composer input[type=search]').inputValue(), 'PVG to LHR', 'locale rerender keeps question');
    assert.equal(await chipName(), 'long.txt', 'locale rerender keeps selection');
    assert.equal(await page.locator('.composer-text-preview').count(), 1, 'locale rerender keeps local preview');
    assert.equal(await page.locator('.composer button[type=submit]').isDisabled(), true);
    assert.match(await page.locator('.composer-chip-note').innerText(), /truncated/);
    const localeSpy = await readSpy();
    const languageWrites = localeSpy.storage.slice(beforeLocaleSpy.storage.length);
    assert.deepEqual(
      languageWrites.map((entry) => entry[1]),
      ['aerion.language'],
      'switching language writes only the language preference',
    );
    const localeState = await stateOf();
    assert.equal(localeState.href, beforeLocaleState.href);
    assert.equal(localeState.draft, 'PVG to LHR');
    // Switch locale back to Chinese with an image selection; preview URL survives.
    await switchLanguage('zh', '航空研究问题');
    await pick(imageButton(), pngPath, 'click');
    const localeImagePreview = await page.locator('.composer-preview').getAttribute('src');
    await switchLanguage('en', 'Research question');
    assert.equal(await chipName(), 'boarding.png');
    assert.equal(await page.locator('.composer-preview').getAttribute('src'), localeImagePreview);
    assert.equal(await page.locator('.composer-preview').evaluate((img) => img.complete && img.naturalWidth > 0), true);
    assert.match(await page.locator('.composer-chip-detail').innerText(), /^PNG image/);
    assert.equal(await page.locator('.composer button[type=submit]').isDisabled(), true);
    const afterLocaleRevoke = await readSpy();
    assert.equal(afterLocaleRevoke.revoked.includes(localeImagePreview), false, 'locale rerender does not revoke the live preview');

    // English localized rejection feedback keeps the prior selection.
    const englishMark = await pick(documentButton(), fakePdfPath, 'click');
    assert.equal(await feedback(), 'The file content does not match its type or extension. The previous selection was kept.');
    assert.equal(await chipName(), 'boarding.png');
    assert.equal(await page.locator('.composer-preview').getAttribute('src'), localeImagePreview);
    const englishSpy = await readSpy();
    assert.equal(englishSpy.storage.length, englishMark.beforeSpy.storage.length);
    assertNoWrites({ requests: requestMark }, 'English invalid selection');

    // PDF selection is local only and never shown as parsed.
    await pick(documentButton(), pdfPath, 'click');
    assert.equal(await chipName(), 'ticket.pdf');
    assert.equal(await chipDetail(), 'PDF · 64 B');
    assert.match(await page.locator('.composer-chip-note').innerText(), /PDF stays local/);
    assert.equal(await page.locator('.composer-preview, .composer-text-preview').count(), 0);
    assert.equal(await page.locator('.composer-chip').evaluate((node) => node.innerText.includes('parsed:') || node.innerText.includes('fields')), false);
    assert.equal(await page.locator('.composer button[type=submit]').isDisabled(), true);
    assertNoWrites({ requests: requestMark }, 'PDF selection');
    const attachAction = page.getByRole('button', { name: 'Attach to flight', exact: true });
    const beforeChooser = page.url(), beforeQuestion = await search.inputValue();
    await attachAction.press('Enter');
    const chooser = page.locator('dialog.flight-files');
    await chooser.waitFor();
    assert.match(await chooser.innerText(), /No itinerary extracted/);
    assert.equal(await chooser.locator('iframe,object,embed').count(), 0);
    if (await chooser.locator('select').count()) {
      assert.equal(await chooser.locator('select').inputValue(), '');
      assert.ok(await chooser.getByRole('button', { name: 'Save attachment' }).isDisabled());
    } else assert.equal(await chooser.locator('a').getAttribute('href'), '#/capture');
    await page.keyboard.press('Escape');
    await chooser.waitFor({ state: 'detached' });
    assert.ok(await attachAction.evaluate(node => node === document.activeElement));
    assert.equal(page.url(), beforeChooser);
    assert.equal(await search.inputValue(), beforeQuestion);
    assert.equal(await chipName(), 'ticket.pdf');
    assertNoWrites({ requests: requestMark }, 'PDF chooser cancelled');

    // Selection, removal, and responsive layout at the issue widths.
    for (const width of [390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await page.locator('.composer').scrollIntoViewIfNeeded();
      await page.waitForTimeout(80);
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1),
        false,
        'selection layout overflows at ' + width,
      );
      const chipBox = await page.locator('.composer-chip').boundingBox();
      assert.ok(chipBox && chipBox.x >= 0 && chipBox.x + chipBox.width <= width + 1, 'chip fits at ' + width);
      const removeBox = await removeButton().boundingBox();
      assert.ok(removeBox && removeBox.width >= 44 && removeBox.height >= 44, 'remove target is touch sized at ' + width);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await switchLanguage('zh', '航空研究问题');
    assert.equal(await chipName(), 'ticket.pdf');
    const removeTouchMark = await readSpy();
    const touchBox = await removeButton().boundingBox();
    await page.touchscreen.tap(touchBox.x + touchBox.width / 2, touchBox.y + touchBox.height / 2);
    await page.locator('.composer-evidence').waitFor({ state: 'hidden' });
    const afterRemoveTouch = await readSpy();
    assert.equal(afterRemoveTouch.revoked.length, removeTouchMark.revoked.length + 0, 'PDF removal revokes no image URL');
    assert.equal(await page.locator('.composer button[type=submit]').isDisabled(), false, 'removal re-enables plain-text research');
    assert.equal(await page.locator('.composer input[type=search]').inputValue(), 'PVG to LHR');
    assert.equal(await feedback(), '所选证据已移除。');
    assert.equal(
      await page.evaluate(() => document.activeElement === document.querySelectorAll('.composer button[type=button]')[1]),
      true,
      'removal returns focus to the document trigger',
    );

    // Keyboard removal of an image selection revokes the preview URL.
    await pick(imageButton(), pngPath, 'click');
    const removePreview = await page.locator('.composer-preview').getAttribute('src');
    const removeKeyboardMark = await readSpy();
    await removeButton().focus();
    await page.keyboard.press('Enter');
    await page.locator('.composer-evidence').waitFor({ state: 'hidden' });
    const afterRemoveKey = await readSpy();
    assert.equal(afterRemoveKey.revoked.includes(removePreview), true, 'removal revokes the preview URL');
    assert.equal(afterRemoveKey.storage.length, removeKeyboardMark.storage.length, 'removal writes no storage');
    assert.equal(afterRemoveKey.idb, removeKeyboardMark.idb);
    assert.equal(await page.locator('.composer-preview').count(), 0);
    assert.equal(await page.locator('.composer button[type=submit]').isDisabled(), false);
    assertNoWrites({ requests: requestMark }, 'removal');

    // Plain-text research still works after removal, with no evidence attached:
    // one Enter opens the inline plan editor on home and writes nothing.
    await page.locator('.composer input[type=search]').press('Enter');
    const selectionReview = page.locator('.plan-home');
    await selectionReview.locator('.plan-review').waitFor();
    assert.equal(new URL(page.url()).hash === '#/explore', false, 'plain-text review stays on home');
    assert.equal(await selectionReview.getByLabel('研究目标').inputValue(), 'PVG to LHR');
    assert.deepEqual(
      requests.filter((entry) => entry.method !== 'GET' && entry.method !== 'HEAD' && entry.method !== 'OPTIONS'),
      [],
      'plain-text handoff still issues no write request',
    );
    await selectionReview.getByRole('button', { name: '取消' }).click();
    await selectionReview.locator('.plan-review').waitFor({ state: 'hidden' });
    await page.locator('.lounge').waitFor();
    assert.equal(await page.locator('.composer input[type=search]').inputValue(), 'PVG to LHR');
    assert.equal(await page.locator('.composer-evidence').isHidden(), true);
    assert.equal(await page.locator('.composer button[type=submit]').isDisabled(), false);

    // Leaving home with a selection clears it and revokes its URL; returning
    // home shows no stale preview.
    await pick(imageButton(), pngPath, 'click');
    const leavingPreview = await page.locator('.composer-preview').getAttribute('src');
    const leaveState = await stateOf();
    await page.locator('#nav a[href="#/atlas"]').click();
    await page.locator('#view .panel').waitFor();
    let afterLeave = await readSpy();
    assert.equal(afterLeave.revoked.includes(leavingPreview), true, 'leaving home revokes the preview URL');
    assert.equal(await page.locator('.composer-chip, .composer-preview').count(), 0);
    await page.locator('#nav a[href="#/today"]').click();
    await page.locator('.lounge').waitFor();
    assert.equal(await page.locator('.composer-evidence').isHidden(), true, 'no stale selection after returning home');
    assert.equal(await page.locator('.composer-preview').count(), 0, 'no stale preview element');
    assert.equal(await page.locator('.composer input[type=search]').inputValue(), 'PVG to LHR');
    const returnedState = await stateOf();
    assert.equal(
      new URL(returnedState.href).pathname,
      new URL(leaveState.href).pathname,
      'returning home stays in the same document',
    );
    assert.equal(returnedState.href.endsWith('#/today'), true, 'returning home uses the home route');
    assert.equal(returnedState.draft, 'PVG to LHR');
    assert.equal(await page.evaluate(() => !document.body.innerHTML.includes('blob:')), true, 'no stale blob URL in the DOM');

    // Locale switch with a selection, then pagehide/leave/sign-out: assert no
    // file or raw bytes in browser persistence and no stale preview.
    await pick(imageButton(), pngPath, 'click');
    const persistedPreview = await page.locator('.composer-preview').getAttribute('src');
    const persisted = await page.evaluate(async () => {
      const local = {};
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        local[key] = localStorage.getItem(key);
      }
      const session = {};
      for (let i = 0; i < sessionStorage.length; i += 1) {
        const key = sessionStorage.key(i);
        session[key] = sessionStorage.getItem(key);
      }
      const dbs = indexedDB.databases ? (await indexedDB.databases()).map((entry) => entry.name) : [];
      const stores = [];
      for (const name of dbs) {
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open(name);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        for (const storeName of db.objectStoreNames) {
          const rows = await new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, 'readonly');
            const request = tx.objectStore(storeName).getAll();
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          });
          stores.push({ db: name, store: storeName, rows: rows.map((row) => JSON.stringify(row)) });
        }
        db.close();
      }
      return { local, session, dbs, stores };
    });
    const persistedText = JSON.stringify(persisted);
    for (const needle of [
      'boarding.png',
      marker,
      '<img src=x onerror',
      hostileName,
      pngBytes.toString('base64').slice(0, 48),
    ]) {
      assert.equal(persistedText.includes(needle), false, 'browser persistence contains no file data: ' + needle);
    }
    assert.equal(persisted.stores.every((store) => store.rows.length === 0), true, 'no IndexedDB rows hold selection data');

    // pagehide disposes and revokes the live selection.
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false })));
    assert.equal(await page.locator('.composer-preview, .composer-chip').count(), 0);
    afterLeave = await readSpy();
    assert.equal(afterLeave.revoked.includes(persistedPreview), true, 'pagehide revokes the preview URL');
    assert.equal(await page.locator('.lounge').count(), 0);

    // Fresh reload, select again, then sign out through the app's
    // auth-required boundary: no stale preview and no persisted file bytes.
    await page.goto(url + '/');
    await page.locator('.lounge').waitFor();
    await page.locator('.composer').waitFor();
    await pick(imageButton(), pngPath, 'click');
    const signOutPreview = await page.locator('.composer-preview').getAttribute('src');
    const signOutSpyBefore = await readSpy();
    await page.evaluate(() =>
      window.dispatchEvent(new CustomEvent('aerion-auth-required', { detail: { message: 'signed out' } })),
    );
    await page.locator('#view .panel').waitFor();
    assert.equal(await page.locator('.composer, .composer-preview, .composer-chip').count(), 0, 'sign out clears the selection DOM');
    assert.equal(await page.evaluate(() => !document.body.innerHTML.includes('blob:')), true, 'sign out leaves no preview URL');
    const signOutSpy = await readSpy();
    assert.equal(signOutSpy.revoked.includes(signOutPreview), true, 'sign out revokes the preview URL');
    assert.equal(signOutSpy.idb, signOutSpyBefore.idb);
    const afterSignOut = await page.evaluate(() => ({
      local: Object.fromEntries(Object.keys(localStorage).map((key) => [key, localStorage.getItem(key)])),
      session: Object.fromEntries(Object.keys(sessionStorage).map((key) => [key, sessionStorage.getItem(key)])),
      html: document.body.innerHTML,
      href: location.href,
    }));
    const afterSignOutText = JSON.stringify(afterSignOut);
    for (const needle of ['boarding.png', marker, '<img src=x onerror', pngBytes.toString('base64').slice(0, 48)]) {
      assert.equal(afterSignOutText.includes(needle), false, 'sign out leaves no file data in persistence or DOM: ' + needle);
    }
    assert.equal(afterSignOut.textContent?.includes?.('blob:') ?? false, false);
    assert.equal(await page.evaluate(() => location.href.includes('blob:')), false);
    assert.deepEqual(errors, []);
    console.log(
      'PASS selection pickers: filechooser/cancel/replace/same-file/remove, keyboard+touch, invalid safe feedback, PDF unparsed, locale/leave-home/pagehide/sign-out cleanup, zero writes',
    );
  } finally {
    await context.close();
    await rm(fixtureDir, { recursive: true, force: true });
  }
}


async function homeDockJourney(browser, url) {
  const errors = [];
  const collect = (page, tag) => {
    page.on('pageerror', (error) => errors.push(tag + ': ' + error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(tag + ': ' + message.text());
    });
  };
  const stateOf = (page) =>
    page.evaluate(() => {
      const box = (node) => {
        if (!node) return null;
        const r = node.getBoundingClientRect();
        return {
          x: Math.round(r.x),
          y: Math.round(r.y),
          w: Math.round(r.width),
          h: Math.round(r.height),
          bottom: Math.round(r.bottom),
          right: Math.round(r.right),
        };
      };
      const form = document.querySelector('form.composer');
      const copilot = document.querySelector('.copilot');
      const input = form?.querySelector('input[type="search"]');
      const root = document.documentElement;
      return {
        forms: document.querySelectorAll('form.composer').length,
        sameForm: form === window.__dockForm,
        sameInput: input === window.__dockInput,
        sameButtons:
          window.__dockButtons && form
            ? [...form.querySelectorAll('button')].every((button, index) => button === window.__dockButtons[index])
            : null,
        inputParentIsForm: input?.parentElement === form,
        activeIsInput: document.activeElement === input,
        activeSameInput: document.activeElement === window.__dockInput,
        expanded: form?.dataset.expanded || null,
        dockPos: copilot ? getComputedStyle(copilot).position : null,
        formPos: form ? getComputedStyle(form).position : null,
        dock: box(copilot),
        form: box(form),
        input: box(input),
        send: box(form?.querySelector('button[type=submit]')),
        attach: [...(form?.querySelectorAll('button[type=button]') || [])].map(box),
        chip: box(document.querySelector('.composer-chip')),
        remove: box(document.querySelector('.composer-remove')),
        evidenceHidden: document.querySelector('.composer-evidence')?.hidden ?? null,
        dockH: root.style.getPropertyValue('--dock-height').trim(),
        keyboard: root.style.getPropertyValue('--dock-keyboard').trim(),
        loungePad: getComputedStyle(document.querySelector('.lounge')).paddingBottom,
        overflowX: root.scrollWidth > innerWidth + 1,
        docH: Math.round(root.scrollHeight),
        value: input?.value ?? null,
        caret: input ? [input.selectionStart, input.selectionEnd] : null,
        ro: window.__roState ? window.__roState() : null,
      };
    });
  const captureRefs = (page) =>
    page.evaluate(() => {
      const form = document.querySelector('form.composer');
      window.__dockForm = form;
      window.__dockInput = form?.querySelector('input[type="search"]');
      window.__dockButtons = form ? [...form.querySelectorAll('button')] : [];
    });
  const waitDock = async (page) => {
    await page.locator('.lounge').waitFor();
    await page.locator('form.composer').waitFor();
    await page.waitForFunction(
      () => document.documentElement.style.getPropertyValue('--dock-height').trim() !== '',
    );
    await page.waitForTimeout(120);
  };
  const record = async (page, name) => {
    if (!process.env.NEXT_RECORD) return;
    await mkdir('.tmp/185', { recursive: true });
    await page.screenshot({ path: '.tmp/185/' + name + '.png' });
  };
  const assertWithin = (box, width, height, label) => {
    assert.ok(box, label + ' has a box');
    assert.ok(box.x >= -1 && box.right <= width + 1, label + ' fits horizontally: ' + JSON.stringify(box));
    assert.ok(box.y >= -1 && box.bottom <= height + 1, label + ' fits vertically: ' + JSON.stringify(box));
  };
  const assertTargets = (state, label) => {
    assert.equal(state.attach.length, 3, label + ': attachments and dictation');
    for (const [index, target] of [...state.attach, state.send].entries()) {
      assert.ok(target && target.w >= 44 && target.h >= 44, label + ': action ' + index + ' is at least 44px');
    }
    assert.ok(state.input && state.input.h >= 44, label + ': input is at least 44px tall');
  };
  const assertDock = (state, width, height, label) => {
    assert.equal(state.forms, 1, label + ': exactly one mounted form.composer');
    assert.equal(state.dockPos, 'fixed', label + ': compact dock is fixed');
    assert.equal(state.formPos, 'static', label + ': the form stays in dock flow');
    assert.equal(state.overflowX, false, label + ': no horizontal overflow');
    assertWithin(state.dock, width, height, label + ' dock');
    assertWithin(state.input, width, height, label + ' input');
    assertWithin(state.send, width, height, label + ' send');
    assert.ok(Math.abs(state.dock.bottom - height) <= 2, label + ': dock is bottom aligned');
    assertTargets(state, label);
    assert.ok(Number.parseFloat(state.dockH) > 0, label + ': measured dock height is set');
    assert.equal(state.dockH, state.dock.h + 'px', label + ': --dock-height matches the rendered dock');
    assert.ok(
      Math.abs(Number.parseFloat(state.loungePad) - (16 + Number.parseFloat(state.dockH))) <= 0.6,
      label + ': lounge reserves 16px plus the measured dock once: ' + state.loungePad + ' vs ' + state.dockH,
    );
    assert.ok(state.ro && state.ro.activeDock === 1, label + ': one active dock ResizeObserver');
  };
  const pasteActivation = async (page, mode, label) => {
    const input = page.locator('.composer input');
    await input.click();
    await input.fill('上海到伦敦宽体机');
    await page.waitForTimeout(100);
    const shown = await page.evaluate(() => {
      const form = document.querySelector('form.composer');
      const paste = document.querySelector('.composer-paste');
      const dock = document.querySelector('.copilot');
      const p = paste?.getBoundingClientRect();
      const d = dock?.getBoundingClientRect();
      return {
        expanded: form?.dataset.expanded || null,
        visible: !!paste && getComputedStyle(paste).display !== 'none' && p.width > 0,
        insideDock: !!p && !!d && p.top >= d.top - 1 && p.bottom <= d.bottom + 1,
      };
    });
    assert.equal(shown.expanded, 'true', label + ': focusing the input expands the dock');
    assert.equal(shown.visible, true, label + ': Paste is visible while the dock is expanded');
    assert.equal(shown.insideDock, true, label + ': Paste sits inside the expanded dock');
    if (mode === 'keyboard') {
      let reached = false;
      for (let index = 0; index < 10; index++) {
        await page.keyboard.press('Tab');
        reached = await page.evaluate(() => document.activeElement?.classList?.contains('composer-paste'));
        if (reached) break;
      }
      assert.equal(reached, true, label + ': Tab reaches Paste');
      const focusedPaste = await page.evaluate(() => {
        const form = document.querySelector('form.composer');
        const paste = document.querySelector('.composer-paste');
        const r = paste?.getBoundingClientRect();
        return {
          expanded: form?.dataset.expanded || null,
          visible: !!paste && getComputedStyle(paste).display !== 'none' && r.width > 0,
        };
      });
      assert.equal(focusedPaste.expanded, 'true', label + ': Paste focus keeps the dock expanded');
      assert.equal(focusedPaste.visible, true, label + ': Paste stays visible while focused');
      await page.keyboard.press('Enter');
    } else if (mode === 'tap') {
      await page.locator('.composer-paste').tap();
    } else {
      await page.locator('.composer-paste').click();
    }
    await page.locator('.itinerary textarea').waitFor();
    await page.locator('.itinerary a.capture-review-more').click();
    await page.waitForFunction(() => location.hash === '#/capture' && !document.querySelector('form.composer'));
    assert.equal(await page.evaluate(() => location.hash), '#/capture', label + ': Paste ' + mode + ' reaches #/capture');
    assert.equal(await page.locator('form.composer').count(), 0, label + ': route leaves no home composer mounted');
  };
  const roSpy = () => {
    window.__roRecords = [];
    const Native = window.ResizeObserver;
    if (!Native) return;
    window.ResizeObserver = class extends Native {
      constructor(callback) {
        super(callback);
        this.__targets = [];
        this.__dead = false;
        window.__roRecords.push(this);
      }
      observe(target) {
        this.__targets.push(target);
        return super.observe(target);
      }
      disconnect() {
        this.__dead = true;
        return super.disconnect();
      }
    };
    window.__roState = () => {
      const dockRecords = window.__roRecords.filter((observer) =>
        observer.__targets.some((target) => target.classList?.contains('copilot')),
      );
      return {
        created: window.__roRecords.length,
        dockObservers: dockRecords.length,
        activeDock: dockRecords.filter(
          (observer) => !observer.__dead && observer.__targets.some((target) => target.isConnected),
        ).length,
        allDockDisconnected: dockRecords.length > 0 && dockRecords.every((observer) => observer.__dead),
      };
    };
  };
  const mobileContext = await browser.newContext({
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    viewport: { width: 390, height: 844 },
    hasTouch: true,
  });
  const page = await mobileContext.newPage();
  collect(page, 'dock-390');
  page.setDefaultTimeout(10000);
  await page.addInitScript(roSpy);
  try {
    await page.goto(url + '/');
    await waitDock(page);
    await captureRefs(page);
    const launch = await stateOf(page);
    assertDock(launch, 390, 844, '390x844 first paint');
    assert.equal(launch.expanded, null, 'launch does not expand the dock');
    assert.equal(launch.activeIsInput, false, 'launch does not focus the composer input');
    assert.ok(launch.dock.h === 66, 'collapsed dock is a single 66px row: ' + launch.dock.h);
    assert.equal(launch.keyboard, '', 'no keyboard offset at launch');
    await record(page, '390-collapsed');

    const input = page.locator('.composer input');
    await input.click();
    await input.fill('上海到伦敦宽体机');
    await input.evaluate((node) => node.setSelectionRange(2, 4));
    await page.waitForTimeout(120);
    const focused = await stateOf(page);
    assertDock(focused, 390, 844, '390x844 expanded');
    assert.equal(focused.expanded, 'true', 'input focus expands the dock');
    assert.equal(focused.activeIsInput, true, 'input keeps focus');
    assert.equal(focused.activeSameInput, true, 'focus expansion keeps the same active element');
    assert.equal(focused.sameInput, true, 'focus expansion does not rebuild the input');
    assert.equal(focused.sameForm, true, 'focus expansion keeps the mounted form');
    assert.equal(focused.sameButtons, true, 'focus expansion keeps the same buttons');
    assert.equal(focused.inputParentIsForm, true, 'focus expansion does not reparent the input');
    assert.ok(focused.dock.h > launch.dock.h, 'expanded dock is taller than collapsed');
    assert.equal(focused.value, '上海到伦敦宽体机');
    assert.deepEqual(focused.caret, [2, 4]);
    assert.ok(focused.input.w > launch.input.w, 'expanded input takes a full row');
    await record(page, '390-expanded');

    await page.setViewportSize({ width: 844, height: 390 });
    await page.waitForTimeout(160);
    const landscape = await stateOf(page);
    assertDock(landscape, 844, 390, '844x390 rotation');
    assert.equal(landscape.expanded, 'true');
    assert.equal(landscape.activeSameInput, true);
    assert.equal(landscape.sameInput, true);
    assert.equal(landscape.value, '上海到伦敦宽体机');
    assert.deepEqual(landscape.caret, [2, 4]);
    await record(page, '844-landscape');

    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(160);
    const portrait = await stateOf(page);
    assertDock(portrait, 390, 844, '390x844 restored');
    assert.equal(portrait.activeSameInput, true);
    assert.equal(portrait.value, '上海到伦敦宽体机');
    assert.deepEqual(portrait.caret, [2, 4]);

    const vvMock = await page.evaluate(() => {
      try {
        const viewport = window.visualViewport;
        Object.defineProperty(viewport, 'height', {
          configurable: true,
          get: () => window.__vvH ?? window.innerHeight,
        });
        return true;
      } catch {
        return false;
      }
    });
    assert.equal(vvMock, true, 'visualViewport height can be mocked for the keyboard inset');
    await page.evaluate(() => {
      window.__vvH = 500;
      window.visualViewport.dispatchEvent(new Event('resize'));
    });
    await page.waitForTimeout(160);
    const keyboard = await stateOf(page);
    assertDock(keyboard, 390, 500, '390x500 keyboard shrink');
    assert.equal(keyboard.keyboard, '344px', 'scoped keyboard inset tracks the visual viewport gap');
    assert.equal(keyboard.activeSameInput, true);
    assert.equal(keyboard.value, '上海到伦敦宽体机');
    assert.deepEqual(keyboard.caret, [2, 4]);
    await page.evaluate(() => {
      window.__vvH = undefined;
      window.visualViewport.dispatchEvent(new Event('resize'));
    });
    await page.waitForTimeout(160);
    const keyboardRestored = await stateOf(page);
    assertDock(keyboardRestored, 390, 844, 'keyboard dismissed');
    assert.equal(keyboardRestored.keyboard, '', 'keyboard inset is removed when the gap closes');
    assert.equal(keyboardRestored.activeSameInput, true);
    assert.equal(keyboardRestored.value, '上海到伦敦宽体机');
    assert.deepEqual(keyboardRestored.caret, [2, 4]);

    await page.locator('.brand').focus();
    await page.waitForTimeout(160);
    const blurred = await stateOf(page);
    assertDock(blurred, 390, 844, '390x844 blurred');
    assert.equal(blurred.expanded, null, 'blur collapses the dock');
    assert.equal(blurred.activeIsInput, false);
    assert.equal(blurred.dock.h, launch.dock.h, 'dock returns to its collapsed height');
    assert.equal(blurred.value, '上海到伦敦宽体机');
    assert.deepEqual(blurred.caret, [2, 4]);
    await input.focus();
    await page.waitForTimeout(160);
    const reopened = await stateOf(page);
    assertDock(reopened, 390, 844, '390x844 reopened');
    assert.equal(reopened.expanded, 'true');
    assert.equal(reopened.activeSameInput, true);
    assert.equal(reopened.sameInput, true);
    assert.equal(reopened.value, '上海到伦敦宽体机');
    assert.deepEqual(reopened.caret, [2, 4]);

    for (const [width, height] of [[1024, 900], [768, 900], [390, 844]]) {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(160);
      const resized = await stateOf(page);
      assert.equal(resized.forms, 1, 'one mounted form after resize to ' + width);
      assert.equal(resized.sameForm, true, 'the mounted form survives resize to ' + width);
      assert.equal(resized.sameInput, true, 'the input survives resize to ' + width);
      assert.equal(resized.overflowX, false, 'no horizontal overflow at ' + width);
      if (width > 940) {
        assert.equal(resized.dockPos, 'static', 'desktop dock stays in flow');
        assert.equal(resized.formPos, 'static', 'desktop composer stays in flow');
      } else {
        assertDock(resized, width, height, width + 'x' + height);
      }
    }

    const scrollReach = await page.evaluate(() => {
      const dock = document.querySelector('.copilot').getBoundingClientRect();
      const reach = (selector) => {
        const node = document.querySelector(selector);
        if (!node) return null;
        node.scrollIntoView({ block: 'end' });
        const r = node.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, dockTop: dock.top, visible: r.top >= 0 && r.bottom <= innerHeight };
      };
      return { hall: reach('.halls > .hall:last-child'), flight: reach('.flight-actions > :last-child') };
    });
    for (const [kind, target] of Object.entries(scrollReach)) {
      assert.ok(target, 'last ' + kind + ' target exists');
      assert.equal(target.visible, true, 'last ' + kind + ' is visible after scrollIntoView: ' + JSON.stringify(target));
      assert.ok(target.bottom <= target.dockTop + 1, 'last ' + kind + ' clears the dock: ' + JSON.stringify(target));
    }
    const globeClear = await page.evaluate(() => {
      window.scrollTo(0, 0);
      const canvas = document.querySelector('canvas[data-globe]');
      if (!canvas) return null;
      const r = canvas.getBoundingClientRect();
      const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      return {
        width: r.width,
        height: r.height,
        touchAction: getComputedStyle(canvas).touchAction,
        hit: hit === canvas || canvas.contains(hit),
      };
    });
    assert.ok(globeClear && globeClear.width > 100 && globeClear.height > 100, 'globe keeps its touch area');
    assert.equal(globeClear.hit, true, 'globe remains reachable at its centre');
    assert.notEqual(globeClear.touchAction, 'none', 'globe keeps its touch-action');

    await page.locator('.flight-details-action').scrollIntoViewIfNeeded();
    await page.locator('.flight-details-action').click();
    await page.locator('dialog.flight-details').waitFor();
    const dialogOpen = await page.evaluate(() => {
      const dock = document.querySelector('.copilot');
      const style = getComputedStyle(dock);
      return { visibility: style.visibility, pointerEvents: style.pointerEvents, forms: document.querySelectorAll('form.composer').length };
    });
    assert.equal(dialogOpen.visibility, 'hidden', 'dock hides behind an open modal dialog');
    assert.equal(dialogOpen.pointerEvents, 'none', 'dock does not take pointer input behind a modal');
    assert.equal(dialogOpen.forms, 1, 'modal does not duplicate the form');
    await page.locator('dialog.flight-details').getByRole('button', { name: '关闭' }).click();
    await page.locator('dialog.flight-details').waitFor({ state: 'detached' });
    await page.waitForTimeout(140);
    assert.equal(
      await page.locator('.copilot').evaluate((node) => getComputedStyle(node).visibility),
      'visible',
      'dock returns after the modal closes',
    );

    await page.evaluate(() => {
      window.scrollTo(0, 0);
      document.activeElement?.blur();
    });
    await page.waitForTimeout(140);
    const beforeSelect = await stateOf(page);
    assertDock(beforeSelect, 390, 844, '390x844 before selection');
    const chooser = page.waitForEvent('filechooser');
    await page.locator('.composer button[type=button]').first().click();
    await (await chooser).setFiles({
      name: 'dock.png',
      mimeType: 'image/png',
      buffer: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64',
      ),
    });
    await page.locator('.composer-chip').waitFor({ state: 'visible' });
    await page.waitForFunction(
      (height) => document.documentElement.style.getPropertyValue('--dock-height').trim() !== height,
      beforeSelect.dockH,
    );
    await page.waitForTimeout(140);
    const selected390 = await stateOf(page);
    assertDock(selected390, 390, 844, '390x844 with selection chip');
    assert.equal(selected390.evidenceHidden, false, 'selection chip is visible in the dock');
    assert.ok(selected390.chip, 'selection chip has a box');
    assertWithin(selected390.chip, 390, 844, '390 selection chip');
    assert.ok(
      selected390.chip.y >= selected390.dock.y && selected390.chip.bottom <= selected390.dock.bottom,
      'selection chip stays inside the dock: ' + JSON.stringify(selected390.chip),
    );
    assert.ok(selected390.remove && selected390.remove.w >= 44 && selected390.remove.h >= 44, 'remove control is 44px');
    assert.ok(selected390.dock.h > beforeSelect.dock.h, 'selection grows the measured dock');

    await page.setViewportSize({ width: 768, height: 900 });
    await page.waitForTimeout(180);
    const selected768 = await stateOf(page);
    assertDock(selected768, 768, 900, '768x900 with selection chip');
    assert.equal(selected768.forms, 1);
    assert.equal(selected768.sameForm, true);
    assert.equal(selected768.sameInput, true);
    assert.ok(selected768.chip, '768 selection chip has a box');
    assertWithin(selected768.chip, 768, 900, '768 selection chip');
    assert.ok(
      selected768.chip.y >= selected768.dock.y && selected768.chip.bottom <= selected768.dock.bottom,
      '768 selection chip stays inside the dock: ' + JSON.stringify(selected768.chip),
    );
    assert.ok(selected768.remove && selected768.remove.w >= 44 && selected768.remove.h >= 44, '768 remove control is 44px');
    await record(page, '768-selection');
    await page.locator('.composer input').click();
    await page.waitForTimeout(160);
    const expandedChip = await stateOf(page);
    assert.equal(expandedChip.expanded, 'true', 'expanded dock reaches the selection chip state');
    assert.equal(expandedChip.evidenceHidden, false, 'selection chip stays visible when expanded');
    assert.ok(
      expandedChip.chip.y >= expandedChip.dock.y && expandedChip.chip.bottom <= expandedChip.dock.bottom,
      'expanded dock keeps the selection chip inside its bounds: ' + JSON.stringify(expandedChip.chip),
    );
    await page.locator('.composer-remove').click();
    await page.locator('.composer-evidence').waitFor({ state: 'hidden' });
    await page.waitForFunction(
      (height) => document.documentElement.style.getPropertyValue('--dock-height').trim() !== height,
      selected768.dockH,
    );
    await page.waitForTimeout(140);
    const removed = await stateOf(page);
    assertDock(removed, 768, 900, '768x900 after removing selection');
    assert.equal(removed.chip, null, 'selection chip is gone after removal');
    assert.equal(await page.locator('.pass-scan-preview[src]').count(), 0, 'chip removal releases the borrowed image');
    assert.equal(await page.locator('.pass-scan-years input').count(), 0);
    assert.ok(await page.locator('.pass-scan-controls').isHidden());
    assert.equal(removed.expanded, 'true', 'removing the selection while expanded keeps the dock open while focus stays on the composer control');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(160);
    // The scanner expands the document. A scroll event from bringing the
    // trigger into view dismisses native popovers, so settle before opening.
    await page.evaluate(async () => {
      window.scrollTo({ top: 0, behavior: 'instant' });
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    await page.locator('#language-trigger').click();
    await page.locator('#language-choices button[data-value="en"]').click();
    await page.locator('#language-choices').waitFor({ state: 'hidden' });
    await page.getByLabel('Research question').waitFor();
    await page.waitForTimeout(180);
    const english = await stateOf(page);
    assertDock(english, 390, 844, '390x844 en locale');
    assert.equal(english.forms, 1, 'locale switch keeps one mounted form');
    await page.locator('#language-trigger').click();
    await page.locator('#language-choices button[data-value="zh"]').click();
    await page.locator('#language-choices').waitFor({ state: 'hidden' });
    await page.getByLabel('航空研究问题').waitFor();
    await page.waitForTimeout(180);
    const chinese = await stateOf(page);
    assertDock(chinese, 390, 844, '390x844 zh locale');
    assert.equal(chinese.forms, 1, 'returning locale keeps one mounted form');

    await page.locator('#nav a[href="#/hangar"]').click();
    await page.locator('#view .panel').waitFor();
    await page.waitForTimeout(160);
    const exited = await page.evaluate(() => ({
      forms: document.querySelectorAll('form.composer').length,
      dockH: document.documentElement.style.getPropertyValue('--dock-height'),
      keyboard: document.documentElement.style.getPropertyValue('--dock-keyboard'),
      ro: window.__roState(),
    }));
    assert.equal(exited.forms, 0, 'no composer form outside home');
    assert.equal(exited.dockH, '', 'route exit clears --dock-height');
    assert.equal(exited.keyboard, '', 'route exit clears --dock-keyboard');
    assert.equal(exited.ro.activeDock, 0, 'route exit leaves no active dock observer');
    assert.equal(exited.ro.allDockDisconnected, true, 'route exit disconnects every dock ResizeObserver');
    await page.locator('#nav a[href="#/today"]').click();
    await waitDock(page);
    await captureRefs(page);
    const returned = await stateOf(page);
    assertDock(returned, 390, 844, '390x844 returned home');
    assert.equal(returned.expanded, null, 'returned home does not auto-focus');
    assert.equal(returned.activeIsInput, false, 'returned home does not focus the input');
    assert.equal(returned.value, '上海到伦敦宽体机', 'returned home keeps the research draft');

    for (const [mode, label] of [
      ['click', '390x844 mouse Paste'],
      ['tap', '390x844 touch Paste'],
      ['keyboard', '390x844 keyboard Paste'],
    ]) {
      await pasteActivation(page, mode, label);
      await page.locator('#nav a[href="#/today"]').click();
      await waitDock(page);
      const back = await stateOf(page);
      assert.equal(back.forms, 1, label + ': returning home mounts one form');
      assert.equal(back.expanded, null, label + ': returning home keeps the dock collapsed');
    }
  } finally {
    await mobileContext.close();
  }

  const tabletContext = await browser.newContext({
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    viewport: { width: 768, height: 900 },
    hasTouch: true,
  });
  const tablet = await tabletContext.newPage();
  collect(tablet, 'dock-768');
  tablet.setDefaultTimeout(10000);
  await tablet.addInitScript(roSpy);
  try {
    await tablet.goto(url + '/');
    await waitDock(tablet);
    await captureRefs(tablet);
    const fresh = await stateOf(tablet);
    assertDock(fresh, 768, 900, '768x900 first paint');
    assert.equal(fresh.expanded, null);
    assert.equal(fresh.activeIsInput, false, 'tablet launch does not auto-focus');
    assert.equal(fresh.dock.h, 66, 'tablet collapsed dock is one row');
    await record(tablet, '768-collapsed');

    const input = tablet.locator('.composer input');
    await tablet.locator('.brand').focus();
    await tablet.keyboard.press('Control+K');
    await tablet.waitForTimeout(160);
    const shortcut = await stateOf(tablet);
    assertDock(shortcut, 768, 900, '768x900 Ctrl+K');
    assert.equal(shortcut.activeSameInput, true, 'Ctrl+K focuses the composer input on tablet');
    assert.equal(shortcut.expanded, 'true', 'Ctrl+K expands the dock on tablet');
    assert.equal(shortcut.sameInput, true);
    await input.fill('PVG to LHR');
    await input.evaluate((node) => node.setSelectionRange(1, 3));
    await tablet.waitForTimeout(100);
    await tablet.locator('.brand').focus();
    await tablet.keyboard.press('Meta+K');
    await tablet.waitForTimeout(160);
    const meta = await stateOf(tablet);
    assert.equal(meta.activeSameInput, true, 'Cmd+K focuses the composer input on tablet');
    assert.equal(meta.expanded, 'true');
    assert.equal(meta.value, 'PVG to LHR');
    assert.deepEqual(meta.caret, [1, 3]);
    await record(tablet, '768-expanded');

    await tablet.setViewportSize({ width: 390, height: 844 });
    await tablet.waitForTimeout(160);
    const portrait = await stateOf(tablet);
    assertDock(portrait, 390, 844, '768 to 390');
    assert.equal(portrait.sameForm, true, 'resize keeps the mounted form');
    assert.equal(portrait.sameInput, true, 'resize keeps the mounted input');
    assert.equal(portrait.activeSameInput, true);
    assert.equal(portrait.value, 'PVG to LHR');
    assert.deepEqual(portrait.caret, [1, 3]);

    await tablet.setViewportSize({ width: 320, height: 640 });
    await tablet.waitForTimeout(160);
    const narrow = await stateOf(tablet);
    assertDock(narrow, 320, 640, '320x640');
    assert.equal(narrow.sameForm, true);
    assert.equal(narrow.sameInput, true);
    assert.equal(narrow.value, 'PVG to LHR');
    assert.deepEqual(narrow.caret, [1, 3]);
    assert.equal(narrow.expanded, 'true');
    await record(tablet, '320-expanded');

    await tablet.setViewportSize({ width: 768, height: 900 });
    await tablet.waitForTimeout(160);
    const restored = await stateOf(tablet);
    assertDock(restored, 768, 900, '320 back to 768');
    assert.equal(restored.sameForm, true);
    assert.equal(restored.sameInput, true);
    assert.equal(restored.activeSameInput, true);
    assert.equal(restored.value, 'PVG to LHR');
    assert.deepEqual(restored.caret, [1, 3]);

    await input.press('Enter');
    const tabletReview = tablet.locator('.plan-home');
    await tabletReview.locator('.plan-review').waitFor();
    assert.equal(new URL(tablet.url()).hash === '#/explore', false, 'home submit stays on home');
    assert.equal(await tabletReview.getByLabel('研究目标').inputValue(), 'PVG to LHR');
    await tabletReview.getByRole('button', { name: '取消' }).click();
    await tabletReview.locator('.plan-review').waitFor({ state: 'hidden' });
    assert.equal(new URL(tablet.url()).hash === '#/explore', false, 'cancelling review stays on home');
    assert.equal(
      await input.evaluate((node) => node === document.activeElement),
      true,
      'cancelling review returns focus to the composer input',
    );
    await tablet.locator('.brand').focus();
    await waitDock(tablet);
    const returned = await stateOf(tablet);
    assert.equal(returned.forms, 1, 'one form after cancelling review');
    assert.equal(returned.dockPos, 'fixed');
    assert.equal(returned.expanded, null, 'returning home keeps the dock collapsed');
    assert.equal(returned.activeIsInput, false);

    for (const [mode, label] of [
      ['click', '768x900 mouse Paste'],
      ['tap', '768x900 touch Paste'],
      ['keyboard', '768x900 keyboard Paste'],
    ]) {
      await pasteActivation(tablet, mode, label);
      await tablet.locator('#nav a[href="#/today"]').click();
      await waitDock(tablet);
      const back = await stateOf(tablet);
      assert.equal(back.forms, 1, label + ': returning home mounts one form');
      assert.equal(back.expanded, null, label + ': returning home keeps the dock collapsed');
    }
  } finally {
    await tabletContext.close();
  }
  assert.deepEqual(errors, []);
  console.log(
    'PASS home dock: one form, 390/768 first paint, collapsed one-row, focus expand without reparenting, rotate/keyboard mock/blur reopen caret, 320 no overflow, scroll above dock, globe touch, modal suspend, selection chip combined 390/768 + expanded removal, mouse/touch/keyboard Paste reaches #/capture at 390/768, route cleanup, tablet Ctrl/Cmd+K',
  );
}

// #216 Scope 3: native #/annual on its own disposable node. The annual and
// share-card modules stay off a cold unrelated visit, load on demand, and no
// classic document, page error or archive write is allowed.
async function annualJourney(browser, url) {
  const errors = [];
  const classicDocuments = [];
  const writes = [];
  const requests = [];
  const track = (page, tag = '') => {
    page.on('pageerror', (error) => errors.push((tag ? tag + ': ' : '') + error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push((tag ? tag + ': ' : '') + 'console: ' + message.text());
    });
    page.on('request', (request) => {
      const parsed = new URL(request.url());
      requests.push(parsed.pathname);
      if (request.resourceType() === 'document' && parsed.pathname.endsWith('/classic.html')) {
        classicDocuments.push(request.url());
      }
      if (request.method() !== 'GET' && request.method() !== 'HEAD' && parsed.pathname.startsWith('/api/')) {
        writes.push(request.method() + ' ' + parsed.pathname);
      }
    });
    return page;
  };
  const previewSvg = (page) => page.evaluate(() => {
    const img = document.querySelector('#annual-preview');
    if (!img || img.hidden) return '';
    const source = img.getAttribute('src') || '';
    return source.includes(',') ? decodeURIComponent(source.slice(source.indexOf(',') + 1)) : '';
  });
  const waitPreview = (page, needle, present = true) => page.waitForFunction(([wanted, shouldContain]) => {
    const img = document.querySelector('#annual-preview');
    if (!img || img.hidden) return false;
    const source = img.getAttribute('src') || '';
    if (!source.includes(',')) return false;
    const svg = decodeURIComponent(source.slice(source.indexOf(',') + 1));
    return shouldContain ? svg.includes(wanted) : !svg.includes(wanted);
  }, [needle, present]);
  const assertNoPrivate = (text, label) => {
    for (const privateValue of ['PRIVATE-ANNUAL-NOTE', '32A', 'B-1234', '2025-03-12', 'MU501', 'CA108', 'MU510', 'MU523']) {
      assert.equal(text.includes(privateValue), false, label + ' omits ' + privateValue);
    }
  };
  const assertNoAirportCodes = (text, label) => {
    for (const code of ['HKG', 'PEK', 'PVG', 'NRT']) {
      assert.equal(text.includes(code), false, label + ' hides airport code ' + code);
    }
  };
  const context = await browser.newContext({
    locale: 'zh-CN', timezoneId: 'Asia/Shanghai', viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block',
  });
  const page = track(await context.newPage(), 'annual');
  try {
    // Cold unrelated visit: neither annual module nor the share-card module is requested.
    await page.goto(url + '/next.html#/today');
    await page.locator('.lounge').waitFor();
    await page.waitForFunction(() => document.querySelector('#view')?.children.length > 0 || document.querySelector('#view .lounge'));
    for (const name of ['/next/annual.mjs', '/annual.mjs', '/share-card.mjs']) {
      assert.equal(requests.includes(name), false, `cold visit does not load ${name}`);
    }
    // The passport route now links to the native annual route; the modules load on entry.
    await page.locator('#nav a[href="#/passport"]').click();
    await page.locator('.passport-card').waitFor();
    const annualLink = page.locator('#view a[href="#/annual"]');
    assert.equal(await annualLink.innerText(), '年度回顾');
    await annualLink.click();
    // Wait until the lazy route module has actually mounted its controls; the
    // outer .annual-review container exists before the dynamic import runs.
    await page.locator('.annual-review #annual-year').waitFor();
    await page.waitForFunction(() => location.hash === '#/annual' && document.querySelector('#heading')?.textContent === '年度回顾');
    for (const name of ['/next/annual.mjs', '/annual.mjs', '/share-card.mjs']) {
      assert.ok(requests.includes(name), `opening the annual route loads ${name}`);
    }
    await waitPreview(page, '3 confirmed legs');
    await page.waitForFunction(() => document.querySelector('#annual-year')?.value === '2025');
    await page.getByLabel('分享卡包含机场代码').waitFor();
    assert.equal(await page.locator('#annual-include-airports').isChecked(), false, 'airport codes are off by default');
    const pageText = await page.locator('#view').innerText();
    assertNoPrivate(pageText, 'annual page');
    assert.ok(pageText.includes('仅统计已飞与备降航段'), 'review notes are visible');
    assert.match(await page.locator('.annual-version').innerText(), /^Taxonomy v\S+/);

    // 2025 totals, firsts, months and ranks.
    assert.match(await page.locator('.annual-status').innerText(), /2025 年 · 3 段已飞 · 4,346 km 估算距离/);
    assert.deepEqual(
      await page.locator('.annual-metrics .annual-metric strong').evaluateAll((nodes) => nodes.map((node) => node.textContent)),
      ['3', '4,346', '3', '2', '2', '2'],
      'annual metrics match the confirmed-only 2025 review',
    );
    const firsts = await page.locator('.annual-firsts').innerText();
    for (const part of ['+1 座机场', 'PEK', '+1 种机型', 'A359', '+1 家航司', 'CA', '待确认 1 段', '不计入主要数字']) {
      assert.ok(firsts.includes(part), 'firsts include ' + part + ': ' + firsts);
    }
    assert.equal(await page.locator('.annual-firsts .annual-card').count(), 4);
    assert.equal(await page.locator('.annual-months .annual-month').count(), 12);
    assert.deepEqual(
      await page.locator('.annual-months .annual-month').evaluateAll((nodes) => nodes
        .filter((node) => node.title.includes('1 段') || node.querySelector('.annual-bar')?.style.height === '100%')
        .map((node) => node.dataset.month)),
      ['03', '08', '11'],
    );
    assert.match(await page.locator('.annual-month[data-month="03"]').getAttribute('title'), /3月 · 1 段 · 1,255 km/);
    assert.match(await page.locator('.annual-month[data-month="08"]').getAttribute('title'), /8月 · 1 段 · 1,992 km/);
    assert.match(await page.locator('.annual-month[data-month="11"]').getAttribute('title'), /11月 · 1 段 · 1,099 km/);
    assert.match(await page.locator('.annual-months').getAttribute('aria-label'), /3月 1 段/);
    assert.match(await page.locator('.annual-ranks').innerText(), /Hong Kong International Airport/);
    assert.match(await page.locator('.annual-ranks').innerText(), /China Eastern/);
    assert.match(await page.locator('.annual-ranks').innerText(), /Air China/);
    assert.match(await page.locator('.annual-ranks').innerText(), /787-9/);
    assert.match(await page.locator('.annual-ranks').innerText(), /A350-900/);

    // Default preview and SVG download are redacted; the privacy checkbox is keyboard-operable.
    let svg = await previewSvg(page);
    assert.ok(svg.includes('3 confirmed legs') && svg.includes('4,346'));
    assertNoAirportCodes(svg, 'default preview');
    assertNoPrivate(svg, 'default preview');
    await page.locator('#annual-download-svg').focus();
    const [redactedDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.keyboard.press('Enter'),
    ]);
    assert.equal(redactedDownload.suggestedFilename(), 'aerion-annual-2025.svg');
    const redactedSvg = await readFile(await redactedDownload.path(), 'utf8');
    assert.match(redactedSvg, /<svg[^>]*aria-label="Aerion annual review 2025"/);
    assertNoAirportCodes(redactedSvg, 'redacted SVG download');
    assertNoPrivate(redactedSvg, 'redacted SVG download');
    await page.waitForFunction(() => document.querySelector('.annual-status')?.textContent.includes('年度卡 SVG 已生成'));
    await page.locator('#annual-include-airports').focus();
    await page.keyboard.press('Space');
    assert.equal(await page.locator('#annual-include-airports').isChecked(), true, 'Space toggles the privacy opt-in');
    await waitPreview(page, 'HKG · PEK · PVG');
    svg = await previewSvg(page);
    assert.match(svg, /HKG · PEK · PVG/);
    assertNoPrivate(svg, 'opted-in preview');
    const [sharedDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#annual-download-svg').click(),
    ]);
    assert.equal(sharedDownload.suggestedFilename(), 'aerion-annual-2025.svg');
    const sharedSvg = await readFile(await sharedDownload.path(), 'utf8');
    assert.match(sharedSvg, /HKG · PEK · PVG/, 'opted-in SVG download includes airport codes');
    assertNoPrivate(sharedSvg, 'opted-in SVG download');
    await page.locator('#annual-include-airports').focus();
    await page.keyboard.press('Space');
    assert.equal(await page.locator('#annual-include-airports').isChecked(), false);
    await waitPreview(page, 'HKG · PEK · PVG', false);
    const [pngDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#annual-download-png').click(),
    ]);
    assert.equal(pngDownload.suggestedFilename(), 'aerion-annual-2025.png');
    const png = await readFile(await pngDownload.path());
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'PNG download has the PNG signature');
    assert.ok(png.length > 1000, 'PNG download contains a rendered card');
    await page.waitForFunction(() => document.querySelector('.annual-status')?.textContent.includes('年度卡 PNG 已生成'));

    // Year switching: 2024 totals and firsts, then the scheduled-only empty 2023.
    await page.locator('#annual-year').selectOption('2024');
    await page.waitForFunction(() => document.querySelector('.annual-status')?.textContent.includes('2024 年 · 1 段已飞'));
    assert.deepEqual(
      await page.locator('.annual-metrics .annual-metric strong').evaluateAll((nodes) => nodes.map((node) => node.textContent)),
      ['1', '1,255', '2', '2', '1', '1'],
    );
    const firsts2024 = await page.locator('.annual-firsts').innerText();
    for (const part of ['+2 座机场', 'HKG · PVG', '+1 种机型', 'B789', '+1 家航司', 'MU']) {
      assert.ok(firsts2024.includes(part), '2024 firsts include ' + part + ': ' + firsts2024);
    }
    await waitPreview(page, '1 confirmed legs');
    await waitPreview(page, '2024');
    assertNoAirportCodes(await previewSvg(page), '2024 default preview');

    await page.locator('#annual-year').selectOption('2023');
    await page.waitForFunction(() => document.querySelector('.annual-status')?.textContent.includes('2023 年没有已飞航段'));
    assert.match(await page.locator('.annual-status').innerText(), /年度卡不会用计划、取消或待确认记录填充/);
    assert.deepEqual(
      await page.locator('.annual-metrics .annual-metric strong').evaluateAll((nodes) => nodes.map((node) => node.textContent)),
      ['0', '0', '0', '0', '0', '0'],
    );
    assert.equal(await page.locator('#annual-download-svg').isDisabled(), true, 'empty year disables SVG export');
    assert.equal(await page.locator('#annual-download-png').isDisabled(), true, 'empty year disables PNG export');
    assert.match(await page.locator('.annual-firsts').innerText(), /该年度没有已飞航段/);
    assert.equal(await page.locator('.annual-months .annual-month').evaluateAll((nodes) => nodes.filter((node) => node.title.includes('1 段')).length), 0);
    assert.equal(await page.locator('.annual-ranks .annual-rank-col').evaluateAll((nodes) => nodes.filter((node) => node.innerText.includes('尚无记录')).length), 3);
    const emptyText = await page.locator('#view').innerText();
    assert.equal(emptyText.includes('计划、取消或待确认记录填充'), true);
    assert.equal(/PVG|HKG|PEK|NRT/.test(await page.locator('.annual-ranks').innerText() + await page.locator('.annual-firsts').innerText()), false);
    await waitPreview(page, 'No confirmed flights');
    assertNoAirportCodes(await previewSvg(page), 'empty preview');
    await page.locator('#annual-year').selectOption('2025');
    await page.waitForFunction(() => document.querySelector('.annual-status')?.textContent.includes('2025 年 · 3 段已飞'));
    assert.equal(await page.locator('#annual-download-svg').isDisabled(), false, 'switching back to a non-empty year re-enables exports');
    assert.equal(await page.locator('#annual-download-png').isDisabled(), false);
    await waitPreview(page, '3 confirmed legs');

    // The route is responsive at 390, 768, 1024 and 1440 with no horizontal overflow.
    for (const width of [390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.waitForTimeout(40);
      const widths = await page.evaluate(() => ({
        document: document.documentElement.scrollWidth,
        body: document.body.scrollWidth,
        viewport: window.innerWidth,
      }));
      assert.ok(widths.document <= widths.viewport + 1, `annual does not overflow horizontally at ${width}: ${JSON.stringify(widths)}`);
      assert.ok(widths.body <= widths.viewport + 1, `annual body does not overflow horizontally at ${width}: ${JSON.stringify(widths)}`);
      assert.equal(await page.locator('#annual-year').isVisible(), true, `year select visible at ${width}`);
      assert.equal(await page.locator('#annual-preview').isVisible(), true, `preview visible at ${width}`);
    }

    // Back/Forward and reload stay native and reload the same route directly.
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goBack();
    await page.waitForFunction(() => location.hash === '#/passport');
    await page.locator('.passport-card').waitFor();
    await page.goForward();
    await page.waitForFunction(() => location.hash === '#/annual' && document.querySelector('#heading')?.textContent === '年度回顾');
    await page.locator('.annual-review').waitFor();
    await waitPreview(page, '3 confirmed legs');
    await page.reload();
    await page.locator('.annual-review').waitFor();
    await page.waitForFunction(() => document.querySelector('#annual-year')?.value === '2025');
    await waitPreview(page, '3 confirmed legs');
  } finally {
    await context.close();
  }

  // English at a 390 px viewport keeps the same controls, totals and privacy wording.
  const englishContext = await browser.newContext({
    locale: 'en-US', viewport: { width: 390, height: 844 }, serviceWorkers: 'block',
  });
  const english = track(await englishContext.newPage(), 'annual-en');
  try {
    await english.goto(url + '/next.html#/annual');
    await english.locator('.annual-review').waitFor();
    await english.waitForFunction(() => document.querySelector('#heading')?.textContent === 'Year in review');
    await waitPreview(english, '3 confirmed legs');
    assert.equal(await english.getByLabel('Year').inputValue(), '2025');
    assert.equal(await english.getByLabel('Include airport codes in share card').isChecked(), false);
    assert.match(await english.locator('.annual-status').innerText(), /2025 · 3 flown legs · 4,346 km estimated distance/);
    for (const label of ['Confirmed legs', 'Estimated km', 'Airports', 'Countries & regions', 'Operators', 'Aircraft types']) {
      assert.ok((await english.locator('.annual-metrics').innerText()).includes(label), 'English metric label ' + label);
    }
    for (const part of ['Numbers', 'Firsts', 'Monthly distribution', 'Most flown']) {
      assert.ok((await english.locator('.annual-review').innerText()).includes(part), 'English section title ' + part);
    }
    assert.match(await english.locator('.annual-notes').innerText(), /Only flown and diverted legs are counted/);
    assert.equal(await english.getByRole('button', { name: 'Download SVG' }).isVisible(), true);
    assert.equal(await english.getByRole('button', { name: 'Download PNG' }).isVisible(), true);
    const englishOverflow = await english.evaluate(() => ({
      document: document.documentElement.scrollWidth,
      body: document.body.scrollWidth,
      viewport: window.innerWidth,
    }));
    assert.ok(englishOverflow.document <= englishOverflow.viewport + 1, 'English annual page does not overflow at 390: ' + JSON.stringify(englishOverflow));
    assert.ok(englishOverflow.body <= englishOverflow.viewport + 1, 'English annual body does not overflow at 390: ' + JSON.stringify(englishOverflow));
    assertNoAirportCodes(await previewSvg(english), 'English default preview');
  } finally {
    await englishContext.close();
  }

  assert.deepEqual(classicDocuments, [], 'annual journeys never request classic.html');
  assert.deepEqual(writes, [], 'annual previews and downloads never write archive state');
  assert.deepEqual(errors, []);
  console.log('PASS: native annual year switching, empty year, firsts, months, SVG/PNG downloads, redaction, preview, 390/768/1024/1440, English, Back/reload');
}

// #188: a boarding-pass image chosen in the home composer is scanned inside
// the itinerary disclosure, on the same shared surface Capture uses. The
// chip stays visible while the detection runs; the review, save and approval
// steps are the ones the text itinerary already uses.
async function homeScanJourney(browser, url) {
  const errors = [];
  const context = await browser.newContext({ locale: 'zh-CN', timezoneId: 'Asia/Shanghai', viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  try {
    await page.goto(url + '/');
    await page.locator('.lounge').waitFor();
    await page.locator('#status').filter({ hasText: '档案已连接。' }).waitFor();
    const supported = await page.evaluate(async () => (await import('./next/boarding-pass.mjs')).formats());
    if (!supported.includes('pdf417')) {
      console.log('SKIP native PDF417 decoding. Exercise review and SQLite approval with a detector fixture.');
      await page.addInitScript(() => {
        Object.defineProperty(globalThis, 'BarcodeDetector', {
          configurable: true,
          value: class {
            static async getSupportedFormats() { return ['pdf417']; }
            async detect() {
              return [{ rawValue: 'M1' + 'PRIVATE'.padEnd(20) + 'E' + 'SECRET PVGPEKMU 5101 060Y012A00001100' }];
            }
          },
        });
      });
      await page.reload();
      await page.locator('.lounge').waitFor();
      await page.locator('#status').filter({ hasText: '档案已连接。' }).waitFor();
    }
    const session = await (await fetch(url + '/api/session')).json();
    const auth = { Authorization: 'Bearer ' + session.token };
    const read = async () => (await fetch(url + '/api/state', { headers: auth })).json();
    const original = await read();
    await page.locator('.composer-inputs input[type=file]').first().setInputFiles('test/fixtures/capture/bcbp.png');
    // The chip stays visible while the disclosure opens on the scan surface.
    const chip = page.locator('.composer-chip');
    await chip.waitFor();
    assert.ok(await chip.locator('img.composer-preview').isVisible());
    const sheet = page.locator('.itinerary');
    await sheet.locator('.pass-scan').waitFor();
    await page.getByLabel('第 1 段出发年份').fill('2025');
    await page.getByRole('button', { name: '核对登机牌' }).click();
    await sheet.getByText(/sequence=00001/).waitFor();
    assert.ok(await chip.isVisible(), 'the composer chip stays visible after the scan');
    await sheet.getByText('保存草稿与待审批提案').click();
    await sheet.getByText(/提案待审批/).waitFor();
    assert.ok(!page.url().includes('#/capture'), 'the proposal is reviewed in place on home');
    await sheet.locator('a.capture-review-approvals').click();
    await page.getByRole('button', { name: '批准并写入' }).waitFor();
    const proposed = await read();
    assert.equal(proposed.state.flights.length, original.state.flights.length, 'the save alone writes no flight');
    assert.equal(proposed.state.artifacts.at(-1).kind, 'barcode');
    assert.equal(proposed.state.drafts.at(-1).seat, '012A');
    if (!supported.includes('pdf417')) assert.doesNotMatch(JSON.stringify(proposed.state), /PRIVATE|SECRET/);
    page.once('dialog', d => d.accept());
    await page.getByRole('button', { name: '批准并写入' }).click();
    await page.locator('#status').filter({ hasText: '审批结果：applied' }).waitFor();
    const committed = await read();
    assert.equal(committed.state.flights.length, original.state.flights.length + 1);
    assert.ok(committed.revision > proposed.revision);
  } finally {
    await context.close();
  }
  assert.deepEqual(errors, []);
  console.log('PASS: home boarding-pass scan to proposal and approval, chip held, no raw barcode text');
}

// #188: without a native barcode detector both surfaces keep the image on a
// useful path: the local preview, retry, remove and manual entry stay, and
// no request leaves the page.
async function unsupportedScanJourney(browser, url) {
  const errors = [];
  const writes = [];
  const context = await browser.newContext({ locale: 'zh-CN', timezoneId: 'Asia/Shanghai', viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  // The page is born without the detector, as an older browser would be.
  await page.addInitScript(() => {
    delete globalThis.BarcodeDetector;
  });
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('request', (r) => {
    if (r.method() !== 'GET' && r.method() !== 'HEAD') writes.push(r.method() + ' ' + new URL(r.url()).pathname);
  });
  try {
    await page.goto(url + '/');
    await page.locator('.lounge').waitFor();
    await page.locator('#status').filter({ hasText: '档案已连接。' }).waitFor();
    const hash = new URL(page.url()).hash;
    // Home: the chip and the scan surface keep the image useful.
    await page.locator('.composer-inputs input[type=file]').first().setInputFiles('test/fixtures/capture/bcbp.png');
    const chip = page.locator('.composer-chip');
    await chip.waitFor();
    assert.ok(await chip.locator('img.composer-preview').isVisible());
    assert.ok(
      (await page.locator('.composer-chip-note').innerText()).includes('识别登机牌条码'),
      'the chip note states the barcode is read locally',
    );
    const scan = page.locator('.pass-scan');
    await scan.waitFor();
    await scan.getByText(/设备不支持登机牌条码/).waitFor();
    assert.ok(await scan.locator('img.pass-scan-preview').isVisible());
    assert.equal(await scan.getByRole('button', { name: '重试' }).isVisible(), true);
    assert.equal(await scan.getByRole('button', { name: '移除' }).isVisible(), true);
    assert.equal(await scan.getByRole('button', { name: '手动录入' }).isVisible(), true);
    assert.equal(await scan.getByRole('button', { name: '核对登机牌' }).isVisible(), false);
    // Manual entry moves the focus into the disclosure's own text input.
    await scan.getByRole('button', { name: '手动录入' }).click();
    assert.ok(await page.locator('.itinerary textarea').evaluate((el) => document.activeElement === el));
    // Remove clears the chip and the surface, stays on the page.
    await scan.getByRole('button', { name: '移除' }).click();
    await chip.waitFor({ state: 'detached' });
    assert.equal(await page.locator('.pass-scan-controls').isHidden(), true);
    assert.equal(new URL(page.url()).hash, hash, 'removing stays on home');
    // Capture: the one merged picker still takes the image to the same surface.
    await page.locator('#nav a[href="#/capture"]').click();
    await page.locator('.capture-file-input').waitFor();
    assert.equal(await page.locator('.capture-file-input').isDisabled(), false);
    await page.locator('.capture-file-input').setInputFiles('test/fixtures/capture/bcbp.png');
    const captureScan = page.locator('.pass-scan');
    await captureScan.waitFor();
    await captureScan.getByText(/设备不支持登机牌条码/).waitFor();
    assert.ok(await captureScan.locator('img.pass-scan-preview').isVisible());
    assert.equal(await captureScan.getByRole('button', { name: '手动录入' }).isVisible(), true);
    assert.equal(await captureScan.getByRole('button', { name: '核对登机牌' }).isVisible(), false);
    assert.deepEqual(writes, [], 'nothing leaves the page without a detector');
  } finally {
    await context.close();
  }
  assert.deepEqual(errors, []);
  console.log('PASS: boarding-pass scan unsupported path: chip, local preview, manual entry, remove, capture picker, zero writes');
}

let browser;
try {
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(url + '/readyz')).ok) {
        ready = true;
        break;
      }
    } catch {}
    await delay(150);
  }
  assert.ok(ready, 'isolated node must be ready');
  browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}),
  });
  // The #200 route-ownership journey runs on its own disposable node so its
  // API requests do not share the capture journey node's 240 requests / 60 s
  // rate-limit budget in CI.
  const routeNode = await startAtelierNode();
  let routeErrors;
  try {
    routeErrors = await routeOwnershipJourney(browser, routeNode.url);
  } finally {
    await routeNode.close();
  }
  const errors = routeErrors;
  const page = await browser.newPage({
    locale: 'zh-CN',
    viewport: { width: 1440, height: 1000 },
    ...(process.env.NEXT_RECORD ? { recordVideo: { dir: '.tmp', size: { width: 1440, height: 1000 } } } : {}),
  });
  page.on('pageerror', (e) => errors.push(e.message));
  const autoAcceptDialog = (d) => d.accept();
  page.on('dialog', autoAcceptDialog);
  // Return to the Atelier home for the capture journey below.
  await page.goto(url + '/');
  await page.locator('.lounge').waitFor();
  await page.locator('#status').filter({ hasText: '档案已连接。' }).waitFor();
  const session = await (await fetch(url + '/api/session')).json();
  const auth = { Authorization: 'Bearer ' + session.token };
  const read = async () => (await fetch(url + '/api/state', { headers: auth })).json();
  const original = await read();
  const line = '2024-03-01 PVG → HKG MU501';
  await page.locator('.composer-paste').click();
  const sheet = page.locator('.itinerary');
  await sheet.locator('textarea').fill(line);
  await sheet.getByText('解析预览').click();
  const pasted = await sheet.locator('.capture-review dl').innerText();
  await sheet.locator('textarea').fill(line + ' ');
  assert.equal(await sheet.getByText('保存草稿与待审批提案').isVisible(), false);
  await page.keyboard.press('Escape');
  assert.ok(await page.locator('.composer-paste').evaluate(a => document.activeElement === a));
  await page.locator('.composer-inputs input[type=file]').last().setInputFiles({
    name: 'trip.txt', mimeType: 'text/plain', buffer: Buffer.from(line),
  });
  await page.locator('.review-file').click();
  await sheet.getByText('解析预览').click();
  assert.equal(await sheet.locator('.capture-review dl').innerText(), pasted);
  await sheet.locator('summary').first().click();
  assert.ok(await sheet.locator('q').filter({ hasText: 'PVG' }).count());
  assert.deepEqual((await read()).state, original.state);
  await sheet.getByText('保存草稿与待审批提案').click();
  await sheet.getByText(/提案待审批/).waitFor();
  assert.ok(!page.url().includes('#/capture'));
  await sheet.locator('a.capture-review-approvals').click();
  await page.getByRole('button', { name: '批准并写入' }).waitFor();
  await page.getByText('查看字段来源').click();
  assert.match(await page.locator('#view details[open]').innerText(), /PVG/);
  const proposed = await read();
  assert.equal(proposed.state.flights.length, 0);
  assert.equal(proposed.state.changeSets.length, 1);
  assert.equal(proposed.state.drafts.length, original.state.drafts.length + 1, 'the save files one draft');
  await page.getByRole('button', { name: '批准并写入' }).click();
  await page.locator('#status').filter({ hasText: '审批结果：applied' }).waitFor();
  const committed = await read();
  assert.equal(committed.state.flights.length, 1);
  assert.ok(committed.revision > proposed.revision);
  assert.notEqual(committed.state.flights[0].experience, 'confirmed_by_traveller');
  await page.reload();
  await page.locator('#status').filter({ hasText: '档案已连接。' }).waitFor();
  await page.getByRole('link', { name: '飞行档案', exact: true }).click();
  await page.getByText('PVG → HKG', { exact: true }).waitFor();
  await page.locator('#nav a[href="#/explore"]').click();
  await page.getByLabel('研究目标').fill('我的宽体机探索');
  await page.getByLabel('始发机场').fill('PVG HGH');
  await page.getByRole('button', { name: '生成计划草稿' }).click();
  await page.locator('.plan-review-step').waitFor();
  assert.equal(await page.locator('.plan-confirm').isDisabled(), false);
  // Forward the actual confirmation to the isolated node and drop only its
  // acknowledgement. Recovery must read the same job, never resubmit it.
  let confirmationId;
  let confirmations = 0;
  const interruptReceipt = async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    confirmations++;
    confirmationId = route.request().postDataJSON().submissionId;
    const receipt = await route.fetch({ maxRetries: 0 });
    assert.equal(receipt.status(), 200);
    assert.equal((await receipt.json()).id, confirmationId);
    await route.abort('connectionreset');
  };
  await page.route('**/api/research', interruptReceipt);
  const reconciled = page.waitForResponse(response => confirmationId &&
    response.url().endsWith('/api/research/' + confirmationId) && response.request().method() === 'GET');
  await page.getByRole('button', { name: '确认提交研究任务' }).click();
  await page.locator('.event-kind').first().waitFor();
  assert.equal((await reconciled).status(), 200);
  await page.unroute('**/api/research', interruptReceipt);
  assert.equal(confirmations, 1);
  const jobs = await (await fetch(url + '/api/research', { headers: auth })).json();
  assert.equal(jobs.length, 1);
  const timeline = await (
    await fetch(url + '/api/research/' + jobs[0].id + '/events', { headers: auth })
  ).json();
  // The badge is the readable name of the server's kind on this zh-locale page.
  assert.equal(timeline.events[0].kind, 'research.enqueued');
  assert.equal(await page.locator('.event-kind').first().innerText(), '任务入队');
  const result = page.locator('.decision[data-state="ready"]');
  await result.waitFor({timeout:30000});
  const completed = await (await fetch(url + '/api/research/' + jobs[0].id, {headers:auth})).json();
  const report = completed.result.agentResult;
  assert.ok(report.candidates.length >= 2);
  assert.equal(await result.locator('.decision-option').count(), report.candidates.length);
  assert.equal(await result.locator('pre').count(), 0);
  const compare = result.locator('.decision-compare');
  if (process.env.NEXT_RECORD) await compare.screenshot({path:'.tmp/compare-all.png'});
  assert.ok((await compare.innerText()).includes('当前班表'));
  assert.ok(!(await compare.innerText()).includes('→'));
  const beforeRows = await compare.locator('tbody tr').count();
  await compare.locator('button').click();
  assert.ok(await compare.locator('tbody tr').count() < beforeRows);
  const first = result.locator('.decision-option').first();
  await first.locator('summary').click();
  await first.locator('.decision-fact').first().waitFor();
  const observed = report.candidates[0].claims[0];
  assert.ok((await first.innerText()).includes(observed.source.id));
  await page.waitForResponse(r => r.url().includes('/events?limit=50'), {timeout:15000});
  await page.waitForTimeout(250);
  assert.ok(await first.evaluate(el => el.open && el.contains(document.activeElement)));
  assert.equal(await compare.locator('button').getAttribute('aria-pressed'), 'true');
  for (const width of [390,768,1024,1440]) {
    await page.setViewportSize({width,height:940});
    assert.ok(await result.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    if (process.env.NEXT_RECORD) await compare.screenshot({path:'.tmp/comparison-' + width + '.png'});
  }
  if (process.env.NEXT_RECORD) await first.screenshot({path:'.tmp/decision-evidence.png'});
  await page.setViewportSize({width:1440,height:1000});

  // #209 residual: claim inspector, explicit Back/query restoration, reload
  // history state, distinct empty/stale/conflict views and the slow-response
  // guard against a newly selected real job.
  const claimStates = JSON.parse(await readFile('test/fixtures/agent-result/claim-states.json', 'utf8'));
  const emptyReport = JSON.parse(await readFile('test/fixtures/agent-result/empty.json', 'utf8'));
  const jobsPanel = page.locator('section.panel').filter({ has: page.locator('h2', { hasText: '研究任务及执行事件' }) });
  const jobRowButton = (title) => jobsPanel.locator('.row').filter({ hasText: title }).getByRole('button', { name: '查看事件' });
  const exploreQuery = async () => ({
    title: await page.locator('#plan-title-explore').inputValue(),
    origins: await page.locator('#plan-origins-explore').inputValue(),
    distance: await page.locator('#plan-distance-explore').inputValue(),
  });
  const beforeQuery = await exploreQuery();
  assert.equal(beforeQuery.title, '我的宽体机探索');
  assert.equal(beforeQuery.origins, 'PVG HGH');

  // Real job: open the inspector from a fact, then return with Back.
  const realFactButton = first.locator('.fact-inspect').first();
  await realFactButton.waitFor();
  const realFactId = await realFactButton.getAttribute('data-fact-id');
  const realFactCandidate = await realFactButton.getAttribute('data-candidate-code');
  assert.ok(realFactCandidate, 'fact control carries its candidate code');
  await realFactButton.click();
  const realInspector = page.locator('.claim-inspector');
  await realInspector.waitFor();
  await page.waitForFunction(() => document.activeElement?.classList.contains('claim-inspector-heading'));
  const realInspectorText = await realInspector.innerText();
  assert.ok(realInspectorText.includes(observed.source.id), 'inspector shows the full source identity');
  assert.equal(await realInspector.locator('pre').count(), 0);
  assert.equal(await realInspector.locator('a').count(), 0, 'inspector never adds external links or fetches');
  assert.equal(await realInspector.locator('.claim-diagnostics').evaluate(el => el.open), false, 'diagnostics stay opt-in');
  assert.equal(await realInspector.locator('.claim-diagnostics').innerText().then(text => text.includes('claim.id')), false);
  assert.deepEqual(
    await page.evaluate(() => {
      const state = history.state?.atelierExploreInspector;
      return { factId: state?.factId, candidateCode: state?.candidateCode };
    }),
    { factId: realFactId, candidateCode: realFactCandidate },
    'history state stores the inspected fact and candidate',
  );
  await realInspector.locator('.claim-inspector-back').click();
  await realInspector.waitFor({ state: 'detached' });
  await page.waitForFunction(
    (factId) => document.activeElement?.matches('.fact-inspect') && document.activeElement.dataset.factId === factId,
    realFactId,
  );
  assert.deepEqual(await exploreQuery(), beforeQuery, 'Back retains the research query');

  // Keyboard path: Enter on the fact opens the inspector, Tab reaches Back and
  // Enter closes it with focus returned to the same fact.
  await page.locator('.fact-inspect[data-fact-id="' + realFactId + '"]').focus();
  await page.keyboard.press('Enter');
  await page.locator('.claim-inspector').waitFor();
  await page.waitForFunction(() => document.activeElement?.classList.contains('claim-inspector-heading'));
  await page.keyboard.press('Tab');
  assert.ok(
    await page.evaluate(() => document.activeElement?.classList.contains('claim-inspector-back')),
    'Tab reaches the inspector Back button',
  );
  await page.keyboard.press('Enter');
  await page.locator('.claim-inspector').waitFor({ state: 'detached' });
  await page.waitForFunction(
    (factId) => document.activeElement?.matches('.fact-inspect') && document.activeElement.dataset.factId === factId,
    realFactId,
  );
  assert.deepEqual(await exploreQuery(), beforeQuery, 'keyboard Back retains the research query');

  // Reload restores candidate/inspector history state and the brief; Back still
  // returns focus to the same fact.
  await page.locator('.fact-inspect[data-fact-id="' + realFactId + '"]').click();
  await page.locator('.claim-inspector').waitFor();
  await page.reload();
  await page.locator('.claim-inspector').waitFor({ timeout: 20000 });
  assert.deepEqual(await exploreQuery(), beforeQuery, 'reload restores the brief from history state');
  assert.deepEqual(
    await page.evaluate(() => {
      const state = history.state?.atelierExploreInspector;
      return { factId: state?.factId, candidateCode: state?.candidateCode };
    }),
    { factId: realFactId, candidateCode: realFactCandidate },
    'reload restores the inspected fact and candidate history state',
  );
  await page.waitForFunction(() => document.activeElement?.classList.contains('claim-inspector-heading'));
  await page.locator('.claim-inspector-back').click();
  await page.locator('.claim-inspector').waitFor({ state: 'detached' });
  await page.waitForFunction(
    (factId) => document.activeElement?.matches('.fact-inspect') && document.activeElement.dataset.factId === factId,
    realFactId,
  );
  assert.deepEqual(await exploreQuery(), beforeQuery, 'reload then Back still retains the query');

  // Fixture-backed browser states on the same real job id: empty, stale and
  // conflicting spans, then inspector fields that the deterministic node does
  // not currently emit (span, confidence, conflict, verified wording rule).
  let fixtureReport = null;
  const fixtureHandler = async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (fixtureReport && request.method() === 'GET' && path === '/api/research/' + jobs[0].id) {
      const response = await route.fetch();
      const data = await response.json();
      data.result = { ...(data.result || {}), agentResult: fixtureReport };
      delete data.evidence;
      await route.fulfill({ status: response.status(), headers: response.headers(), body: JSON.stringify(data) });
      return;
    }
    await route.continue();
  };
  await page.route('**/api/research/**', fixtureHandler);
  fixtureReport = emptyReport;
  await jobRowButton('我的宽体机探索').click();
  await page.locator('.decision-empty[data-view="empty"]').waitFor();
  assert.equal(await page.locator('.decision-stale').count(), 0);
  assert.equal(await page.locator('.decision-conflict').count(), 0);
  assert.equal(await page.locator('.decision pre').count(), 0);

  fixtureReport = claimStates;
  await jobRowButton('我的宽体机探索').click();
  await page.locator('.decision-stale[data-view="stale"]').waitFor();
  await page.locator('.decision-conflict[data-view="conflict"]').waitFor();
  assert.equal(await page.locator('.decision-empty').count(), 0);
  const staleText = await page.locator('.decision-stale').innerText();
  assert.ok(staleText.includes('Observed schedule window ended before the request date.'));
  const conflictText = await page.locator('.decision-conflict').innerText();
  assert.ok(conflictText.includes('BTS T-100 reports BA operating JFK-LHR in the observed months.'));
  assert.ok(conflictText.includes('A second stored source reports no BA operation on JFK-LHR.'));
  const fixtureOption = page.locator('.decision-option').first();
  await fixtureOption.locator('summary').click();
  await fixtureOption.locator('.fact-inspect[data-fact-id="claim:lhr:conflict-a"]').click();
  const fixtureInspector = page.locator('.claim-inspector');
  await fixtureInspector.waitFor();
  const fixtureInspectorText = await fixtureInspector.innerText();
  assert.ok(fixtureInspectorText.includes('BTS T-100 reports BA operating JFK-LHR in the observed months.'));
  assert.ok(fixtureInspectorText.includes('A second stored source reports no BA operation on JFK-LHR.'));
  assert.ok(fixtureInspectorText.includes('carrier-ba-operates'));
  assert.ok(fixtureInspectorText.includes('中'), 'confidence is shown');
  const diagnostics = fixtureInspector.locator('.claim-diagnostics');
  await diagnostics.locator('summary').click();
  assert.ok((await diagnostics.innerText()).includes('conflict.group'));
  assert.ok(!(await fixtureInspector.innerText()).includes('PRIVATE-DO-NOT-RENDER'));
  await fixtureInspector.locator('.claim-inspector-back').click();
  await fixtureInspector.waitFor({ state: 'detached' });
  await page.waitForFunction(
    () => document.activeElement?.matches('.fact-inspect') && document.activeElement.dataset.factId === 'claim:lhr:conflict-a',
  );
  assert.deepEqual(await exploreQuery(), beforeQuery);

  await fixtureOption.locator('.fact-inspect[data-fact-id="claim:lhr:source-verified"]').click();
  await page.locator('.claim-inspector').waitFor();
  assert.ok((await page.locator('.claim-inspector').innerText()).includes('已核验'));
  await page.locator('.claim-inspector-back').click();
  await page.locator('.claim-inspector').waitFor({ state: 'detached' });
  await fixtureOption.locator('.fact-inspect[data-fact-id="claim:lhr:source-verified-incomplete"]').click();
  await page.locator('.claim-inspector').waitFor();
  const incompleteText = await page.locator('.claim-inspector').innerText();
  assert.doesNotMatch(incompleteText, /已核验|Verified/, 'verified wording requires complete evidence');
  assert.ok(incompleteText.includes('核验依据不完整'));
  await page.locator('.claim-inspector-back').click();
  await page.locator('.claim-inspector').waitFor({ state: 'detached' });
  fixtureReport = null;
  await page.unroute('**/api/research/**', fixtureHandler);
  console.log('PASS: claim inspector, Back focus/query and empty/stale/conflict views');

  // #210 PR 1: real candidate selection, schedule actions, review, evidence
  // and hidden-tab polling on this real job. The archive is prepared through
  // the same /api/state write the ledger UI uses; the server's own conditions
  // (409s included) decide every outcome.
  await jobRowButton('我的宽体机探索').click();
  await page.locator('.decision[data-state="ready"]').waitFor();
  const eligibleIndex = report.candidates.findIndex(c => c.selectable === true);
  assert.ok(eligibleIndex >= 0, 'the ready report has an eligible candidate');
  const airport = report.candidates[eligibleIndex].code;
  // AC8: enabling a schedule needs the confirmation step — a dismissed dialog
  // must not write anything. The page-level auto-accept handler steps aside
  // for this one interaction and is restored right after.
  let schedulePosts = 0;
  const trackJobPosts = (request) => {
    if (request.method() === 'POST' && request.url().includes('/api/research/' + jobs[0].id))
      schedulePosts++;
  };
  page.on('request', trackJobPosts);
  page.off('dialog', autoAcceptDialog);
  page.once('dialog', (dialog) => dialog.dismiss());
  await page.getByRole('button', { name: '启用周期研究' }).click();
  await page.waitForTimeout(150);
  assert.equal(schedulePosts, 0, 'a dismissed confirmation sends no schedule write');
  page.on('dialog', autoAcceptDialog);
  await page.getByRole('button', { name: '启用周期研究' }).click();
  const enabledRuntime = page.locator('.research-runtime').filter({ hasText: '周期研究已启用' });
  await enabledRuntime.waitFor();
  assert.ok((await enabledRuntime.innerText()).includes('下次运行'), 'the enabled schedule shows its next run');
  await page.getByRole('button', { name: '暂停周期' }).click();
  await page.locator('.research-runtime').filter({ hasText: '周期研究未启用' }).waitFor();
  await page.getByRole('button', { name: '启用周期研究' }).click();
  await enabledRuntime.waitFor();
  // Selection: a real POST through the controller allowlist; the server
  // pauses the enabled schedule and records the outcome as an event. The
  // idle poll can re-render between resolving the button and dispatching the
  // click (a detached click sends nothing, so nothing is lost server-side);
  // the journey retries the click until the response arrives.
  // The candidate cards are disclosures: open the target candidate first so
  // its select control is visible, then click it. The idle poll re-renders
  // closed cards, so the click retries until the POST response arrives.
  const candidateCard = page.locator('.decision-option').filter({ hasText: airport }).first();
  await candidateCard.locator('summary').click();
  let selectOk = false;
  for (let attempt = 0; attempt < 6 && !selectOk; attempt++) {
    if (!(await candidateCard.evaluate((el) => el.open))) await candidateCard.locator('summary').click();
    const selectResponse = page
      .waitForResponse(
        (r) => r.url().includes('/api/research/' + jobs[0].id) && r.request().method() === 'POST',
        { timeout: 4000 },
      )
      .catch(() => null);
    await candidateCard.getByRole('button', { name: '选择候选 ' + airport }).click();
    const response = await selectResponse;
    if (response) {
      assert.ok(response.ok());
      selectOk = true;
    }
  }
  assert.ok(selectOk, 'the select action reaches the server');
  // The product never renders data-state="selected": the decision root's
  // data-state carries the report model state (legacy/invalid/ready), not
  // the server job status. The real signals of a selection are the review
  // form becoming reachable (its status gate) and the chosen candidate's
  // control reporting the selection; the idle poll re-renders the candidate
  // disclosure closed, so open it before reading the control.
  await page.locator('.research-review').waitFor();
  if (!(await candidateCard.evaluate((el) => el.open))) await candidateCard.locator('summary').click();
  assert.equal(
    (await candidateCard.locator('.decision-option-action button').innerText()).trim(),
    '已选定',
    'the selected candidate control reports the selection',
  );
  const pausedRow = jobsPanel.locator('.row', { hasText: '自动暂停' }).filter({ hasText: 'candidate selected' });
  await pausedRow.first().waitFor();
  page.off('request', trackJobPosts);
  // Review refusal first: with no confirmed leg the server answers 409 and
  // the refusal surfaces verbatim, never a silent no-op.
  await page.locator('.research-review textarea').fill('实测复盘：请先被服务器拒绝一次。');
  await page.getByRole('button', { name: '保存复盘' }).click();
  await page.locator('#status').filter({ hasText: 'confirmed passenger experience' }).waitFor();
  assert.equal(await page.locator('.research-review textarea').inputValue(), '实测复盘：请先被服务器拒绝一次。');
  // Prepare the archive through the real state API: one leg with a confirmed
  // passenger experience, dated today, touching the selected airport and the
  // report targets, so the server's review conditions can be met honestly.
  const targets = completed.request?.targets || {};
  const archive = await read();
  const leg = archive.state.flights[0];
  leg.from = 'PVG';
  leg.to = airport;
  leg.date = new Date().toISOString().slice(0, 10);
  leg.status = 'flown';
  leg.experience = 'confirmed_by_traveller';
  if (targets.variant) leg.aircraftActual = targets.variant;
  if (targets.airline) leg.marketingCarrier = targets.airline;
  const legSaved = await fetch(url + '/api/state', {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ state: archive.state, revision: archive.revision }),
  });
  assert.ok(legSaved.ok, 'the confirmed leg is written through the real state API');
  await page.locator('.research-review textarea').fill('实测复盘：这段航程体验符合研究预期。');
  const reviewResponse = page.waitForResponse(
    (r) => r.url().includes('/api/research/' + jobs[0].id) && r.request().method() === 'POST',
  );
  // Leave an unsent claim focused while a real review write changes the job.
  await page.locator('.research-evidence input[name=url]').fill('https://example.com/atelier-evidence');
  await page.locator('.research-evidence textarea[name=claim]').fill('实测：页面记录了用户提供的资料声明。');
  const pendingClaim = page.locator('.research-evidence textarea[name=claim]');
  await pendingClaim.evaluate(el => el.setSelectionRange(2, 5));
  await page.locator('.review-form').evaluate(form => form.requestSubmit());
  assert.ok((await reviewResponse).ok());
  // data-state="reviewed" is never rendered either: the decision root's
  // data-state carries the report model state, not the server job status.
  // The reviewed state surfaces as the job header's status label, and the
  // re-rendered review form carries the persisted text from the server.
  await page.locator('h3').filter({ hasText: '· 已复盘' }).waitFor();
  assert.equal(
    await page.locator('.research-review textarea').inputValue(),
    '实测复盘：这段航程体验符合研究预期。',
    'the saved review round-trips through the server',
  );
  // Evidence: the real action with the server's own field limits.
  assert.equal(await page.locator('.research-evidence input[name=url]').inputValue(), 'https://example.com/atelier-evidence');
  assert.equal(await pendingClaim.inputValue(), '实测：页面记录了用户提供的资料声明。');
  assert.ok(await pendingClaim.evaluate(el => document.activeElement === el && el.selectionStart === 2 && el.selectionEnd === 5));
  await page.locator('.research-review textarea').fill('尚未提交的复盘补充');
  const evidenceResponse = page.waitForResponse(
    (r) => r.url().includes('/api/research/' + jobs[0].id) && r.request().method() === 'POST',
  );
  await page.getByRole('button', { name: '提交资料' }).click();
  assert.ok((await evidenceResponse).ok());
  const evidenceNotes = page.locator('details').filter({ hasText: '用户提供的资料' });
  await evidenceNotes.first().waitFor();
  // The evidence notes render inside a disclosure that starts closed, and
  // innerText only covers rendered text: a closed details carries its
  // summary alone, so the rows never surface that way. Open it and read in
  // one atomic evaluate so an idle-poll re-render cannot race the read.
  const evidenceText = await evidenceNotes.first().evaluate((el) => {
    el.open = true;
    return el.innerText;
  });
  assert.ok(evidenceText.includes('实测：页面记录了用户提供的资料声明。'));
  assert.equal(await pendingClaim.inputValue(), '');
  assert.equal(await page.locator('.research-evidence input[name=url]').inputValue(), '');
  assert.equal(await page.locator('.research-review textarea').inputValue(), '尚未提交的复盘补充');
  // AC7: polling pauses while the tab is hidden and resumes on visibility,
  // without duplicating rows. The counter watches the real network layer.
  await page.evaluate(() => {
    window.__researchPolls = 0;
    window.__originalFetch = window.fetch;
    window.fetch = function (...args) {
      if (String(args[0]).includes('/api/research') && String(args[1]?.method || 'GET').toUpperCase() === 'GET')
        window.__researchPolls++;
      return window.__originalFetch.apply(this, args);
    };
  });
  const rowsBeforeHidden = await jobsPanel.locator('.event-kind').count();
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForTimeout(6500);
  assert.equal(await page.evaluate(() => window.__researchPolls), 0, 'a hidden tab polls no research endpoints');
  await page.evaluate(() => {
    delete document.hidden;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForFunction(() => window.__researchPolls >= 1, null, { timeout: 15000 });
  assert.equal(
    await jobsPanel.locator('.event-kind').count(),
    rowsBeforeHidden,
    'resumed polling duplicates no event rows',
  );
  await page.evaluate(() => {
    window.fetch = window.__originalFetch;
    delete window.__researchPolls;
    delete window.__originalFetch;
  });
  // AC2: revisited after reload, the same job keeps its state.
  await page.reload();
  await jobRowButton('我的宽体机探索').waitFor();
  await jobRowButton('我的宽体机探索').click();
  // No data-state after reload either: the review form being reachable
  // (its status gate admits selected/reviewed only) and its textarea
  // carrying the persisted review is the product's own record that the
  // job came back reviewed.
  await page.locator('.research-review').waitFor();
  assert.equal(
    await page.locator('.research-review textarea').inputValue(),
    '实测复盘：这段航程体验符合研究预期。',
    'the saved review survives reload',
  );

  // Slow old response racing a newly selected real job must never overwrite it.
  const secondResponse = await fetch(url + '/api/research', {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: '第二轮研究', origins: ['HKG'], maxKm: 5000 }),
  });
  assert.equal(secondResponse.status, 200);
  const secondJob = await secondResponse.json();
  let secondCompleted = null;
  for (let i = 0; i < 120 && !secondCompleted; i++) {
    const candidate = await (await fetch(url + '/api/research/' + secondJob.id, { headers: auth })).json();
    if (candidate.result?.agentResult) secondCompleted = candidate;
    else await delay(150);
  }
  assert.ok(secondCompleted, 'second real research job completes');
  await jobRowButton('我的宽体机探索').click();
  await jobRowButton('第二轮研究').waitFor({ timeout: 15000 });
  await pendingClaim.fill('只属于第一轮研究');
  await jobRowButton('第二轮研究').click();
  await page.waitForFunction(
    (id) => {
      const panel = [...document.querySelectorAll('section.panel')].find(
        (section) => section.querySelector('h2')?.textContent === '研究任务及执行事件',
      );
      return panel?.dataset.jobId === id;
    },
    secondJob.id,
  );
  assert.equal(await pendingClaim.inputValue(), '', 'drafts never follow the user to another job');
  assert.equal(await jobsPanel.locator('.decision').count(), 1);

  let markOldStarted;
  const oldStarted = new Promise((resolve) => (markOldStarted = resolve));
  let releaseOld;
  const oldGate = new Promise((resolve) => (releaseOld = resolve));
  const slowOldJob = (job) => async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === 'GET' && path === '/api/research/' + job.id) {
      const response = await route.fetch();
      const body = await response.text();
      markOldStarted();
      await oldGate;
      await route.fulfill({ status: response.status(), headers: response.headers(), body });
      return;
    }
    await route.continue();
  };
  const slowHandler = slowOldJob(jobs[0]);
  await page.route('**/api/research/**', slowHandler);
  await jobRowButton('我的宽体机探索').click();
  await Promise.race([
    oldStarted,
    delay(5000).then(() => {
      throw Error('slow old job response did not start');
    }),
  ]);
  await page.evaluate(() => {
    const panel = [...document.querySelectorAll('section.panel')].find(
      (section) => section.querySelector('h2')?.textContent === '研究任务及执行事件',
    );
    if (!panel) throw Error('jobs panel missing');
    window.__jobIdsSeen = [];
    window.__jobObserver = new MutationObserver(() => {
      const id = panel.dataset.jobId || '';
      if (id && !window.__jobIdsSeen.includes(id)) window.__jobIdsSeen.push(id);
    });
    window.__jobObserver.observe(panel, { attributes: true, attributeFilter: ['data-job-id'] });
  });
  const secondRefetch = page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/api/research/' + secondJob.id,
  );
  await jobRowButton('第二轮研究').click();
  releaseOld();
  await secondRefetch;
  await delay(150);
  const seenJobIds = await page.evaluate(() => {
    window.__jobObserver?.disconnect();
    return window.__jobIdsSeen || [];
  });
  assert.ok(!seenJobIds.includes(jobs[0].id), 'the slow old response never rendered after the new job was selected');
  assert.equal(await jobsPanel.getAttribute('data-job-id'), secondJob.id);
  assert.ok((await jobsPanel.innerText()).includes('第二轮研究'));
  await page.unroute('**/api/research/**', slowHandler);
  console.log('PASS: slow old response never overwrites a newly selected job');
  await page.locator('#nav a[href="#/today"]').click();
  const globe = page.locator('canvas');
  await globe.waitFor();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  async function choose(tab, key, value) {
    await tab.locator('#' + key + '-trigger').click();
    await tab.locator('#' + key + '-choices button[data-value="' + value + '"]').click();
    await tab.locator('#' + key + '-choices').waitFor({state:'hidden'});
    if (key === 'scene' && value !== 'auto') {
      await tab.locator('body[data-backdrop="' + value + '"]').waitFor();
    }
  }
  const plates = new Set();
  for (const scene of ['day', 'dusk', 'night']) {
    await choose(page, 'scene', scene);
    const plate = await page.evaluate(() => getComputedStyle(document.body, '::before').backgroundImage);
    assert.equal(plate, 'url("' + url + '/next/' + (scene === 'dusk' ? 'lounge' : scene) + '.webp")');
    plates.add(plate);
    await page.locator('body[data-scene="' + scene + '"]').waitFor();
    if (process.env.NEXT_RECORD)
      await page.screenshot({
        path: '.tmp/lounge-' + scene + '.png',
        fullPage: true,
        animations: 'disabled',
      });
  }
  assert.equal(plates.size, 3);
  await page.locator('#nav a[href="#/passport"]').click();
  await page.locator('.passport-card').waitFor();
  for (const scene of ['night', 'day', 'dusk']) {
    await choose(page, 'scene', scene);
    const art = await page.locator('.passport-card').evaluate(el => getComputedStyle(el).backgroundImage);
    assert.ok(art.includes('/next/' + (scene === 'dusk' ? 'lounge' : scene) + '.webp'));
  }
  await page.locator('#nav a[href="#/today"]').click();
  await globe.waitFor();
  // A cached texture is marked synchronously, before the first animation frame.
  // Capture the baseline only after draw() has painted the home view.
  await page.locator('canvas[data-surface="texture"][data-longitude][data-home]').waitFor();
  await globe.focus();
  await page.evaluate(() => document.fonts.ready.then(() => new Promise(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))));
  const pixels = () => globe.evaluate((node) => node.toDataURL());
  const before = await pixels();
  await globe.press('ArrowRight');
  await page.waitForFunction(
    () =>
      document.querySelector('canvas').dataset.longitude !== document.querySelector('canvas').dataset.home,
  );
  assert.ok(before !== (await pixels()));
  await globe.press('Home');
  await page.waitForFunction(
    () =>
      document.querySelector('canvas').dataset.longitude === document.querySelector('canvas').dataset.home,
  );
  assert.ok(before === (await pixels()));
  for (const [width, height] of [
    [1672, 941],
    [1366, 768],
    [390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    await choose(page, 'scene', 'dusk');
    await page.locator('.brand').focus();
    await page.keyboard.press('Control+K');
    assert.ok(await page.getByLabel('航空研究问题').evaluate((el) => el === document.activeElement));
    if (width > 1000)
      assert.ok(
        await page.locator('.composer').evaluate((el) => el.getBoundingClientRect().bottom <= innerHeight),
      );
    await page.evaluate(() => {
      document.activeElement.blur();
      window.scrollTo(0, 0);
    });
    if (process.env.NEXT_RECORD)
      await page.screenshot({ path: '.tmp/atelier-' + width + '.png', fullPage: true });
  }
  for (const kind of ['aircraft', 'airline', 'airport', 'cabin']) {
    await page.locator('.hall.' + kind).click();
    assert.equal(await page.getByLabel('收藏维度').inputValue(), kind);
    if (kind === 'aircraft') {
      await page.setViewportSize({ width: 1440, height: 980 });
      await page.getByRole('button', { name: '原厂图册' }).click();
      await page.locator('.gallery-mode .plate img').nth(11).waitFor({ state: 'attached' });
      const cards = page.locator('.gallery-mode article');
      const entries = JSON.parse(await readFile('assets/manifest.json', 'utf8')).assets;
      const types = JSON.parse(await readFile('data/registry/aircraft.json', 'utf8')).types;
      const expected = types.filter(row => entries[row.id]).length;
      assert.equal(await cards.count(), expected);
      for (const card of await cards.all()) {
        await card.scrollIntoViewIfNeeded();
        const original = card.locator('.plate img');
        await original.waitFor();
        await original.evaluate((image) => image.decode());
        assert.match(await original.getAttribute('src'), /^assets\/aircraft\//);
      }
      // Exercise the shipped compositor with catalogue assets only, without
      // inserting flights or claiming a particular type belongs to an airline.
      const studies = await page.evaluate(async () => {
        const { park, finishes } = await import('./next/airframe.mjs');
        const frame = document.createElement('figure');
        const scope = new AbortController();
        let count = 0;
        for (const image of document.querySelectorAll('.factory img')) {
          const type = image.src.split('/').pop().split('.')[0];
          for (const finish of finishes.keys()) {
            frame.replaceChildren();
            await park(frame, {type, finish}, scope.signal);
            if (frame.querySelector('canvas')?.dataset.finish !== finish) throw Error(type + '/' + finish);
            count++;
          }
        }
        frame.replaceChildren();
        await park(frame, {type:'B789', finish:''}, scope.signal);
        if (!frame.querySelector('img')) throw Error('Expected manufacturer fallback');
        scope.abort();
        frame.replaceChildren();
        await park(frame, {type:'B789', finish:'MU'}, scope.signal);
        if (frame.childElementCount) throw Error('A stale arrival replaced the current aircraft');
        return count;
      });
      assert.equal(studies, expected * 3);
      await page.getByRole('button', {name:'查看原厂涂装 B789'}).click();
      const preview = page.locator('dialog.studio');
      for (const code of ['MU', 'CZ', 'CX']) {
        await preview.locator('button[data-finish="' + code + '"]').click();
        await preview.locator('canvas[data-finish="' + code + '"]').waitFor();
        const paint = preview.locator('canvas');
        assert.ok(await paint.evaluate((canvas) => {
          const box = canvas.getBoundingClientRect();
          const frame = canvas.parentElement.getBoundingClientRect();
          return box.top >= frame.top && box.bottom <= frame.bottom;
        }));
        // The engine on the B789 is part of the source profile, independent of the paint.
        assert.ok(await paint.evaluate(async (canvas) => {
          const base = new Image();
          base.src = 'assets/aircraft/B789.png';
          await base.decode();
          const reference = document.createElement('canvas');
          reference.width = canvas.width;
          reference.height = canvas.height;
          reference.getContext('2d').drawImage(base,0,0,canvas.width,canvas.height);
          const sample = node => node.getContext('2d').getImageData(494,178,4,4).data;
          const expected = sample(reference);
          return sample(canvas).every((value, i) => Math.abs(value - expected[i]) <= 2);
        }));
        if (process.env.NEXT_RECORD) await page.screenshot({path:'.tmp/study-' + code + '.png'});
      }
      await preview.locator('button[data-finish=""]').click();
      await preview.locator('img').waitFor();
      await page.keyboard.press('Escape');
      await page.evaluate(()=>window.scrollTo(0,0));
      if (process.env.NEXT_RECORD) await page.screenshot({ path: '.tmp/gallery.png', fullPage: true });
      await page.getByRole('button', { name: '全部机型' }).click();
      assert.ok((await page.locator('.collection article').count()) > 12);
      // Catalogue browsing must not open another document or unlock a mark.
      const room = page.getByLabel('收藏维度');
      await room.selectOption('marks');
      const cardsOnWall = page.locator('.collection .exhibit');
      await page.locator('.mark-credit').first().waitFor();
      const marks = JSON.parse(await readFile('data/catalogue/airlines.json', 'utf8')).rows;
      assert.equal(await cardsOnWall.count(), Math.min(32, marks.length));
      await page.getByRole('button', {name:'下一页', exact:true}).click();
      const secondPage = await cardsOnWall.first().locator('strong').innerText();
      const search = page.getByLabel('搜索展品');
      await search.fill(' ity ');
      assert.equal(await cardsOnWall.first().locator('strong').innerText(), 'ITA Airways');
      await cardsOnWall.first().locator('.mark-credit').click();
      const original = page.locator('dialog.mark-preview');
      await original.locator('img').evaluate(img => img.decode());
      assert.match(await original.innerText(), /Soaring Symbols/);
      await page.keyboard.press('Escape');
      await search.fill('no-such-carrier-code');
      assert.equal(await cardsOnWall.count(), 0);
      await page.getByRole('button', {name:'清除搜索'}).click();
      await page.getByRole('button', {name:'下一页', exact:true}).click();
      await cardsOnWall.first().locator('a').click();
      await page.locator('dialog.exhibit-sheet').waitFor();
      await page.keyboard.press('Escape');
      await page.locator('dialog.exhibit-sheet').waitFor({state:'hidden'});
      assert.equal(await room.inputValue(), 'marks');
      assert.equal(await cardsOnWall.first().locator('strong').innerText(), secondPage);
      assert.equal(new URL(page.url()).hash, '#/hangar');
    }
    await page.locator('#nav a[href="#/today"]').click();
  }
  const mainReview = page.locator('.plan-home');
  await page.getByLabel('航空研究问题').fill('我的宽体机探索');
  await page.getByRole('button', { name: '准备研究计划' }).click();
  await mainReview.locator('.plan-review').waitFor();
  assert.equal(await mainReview.getByLabel('研究目标').inputValue(), '我的宽体机探索');
  assert.equal(new URL(page.url()).hash === '#/explore', false, 'home plan editor stays on home');
  await mainReview.getByRole('button', { name: '取消' }).click();
  await mainReview.locator('.plan-review').waitFor({ state: 'hidden' });
  await choose(page, 'scene', 'auto');
  // Cancelling a picker with Escape keeps the current route and closes the
  // picker without navigating.
  const beforePicker = new URL(page.url()).hash;
  await page.locator('#scene-trigger').click();
  await page.locator('#scene-choices').waitFor({ state: 'visible' });
  await page.keyboard.press('Escape');
  await page.locator('#scene-choices').waitFor({ state: 'hidden' });
  assert.equal(new URL(page.url()).hash, beforePicker);
  for (const width of [390, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 950 });
    for (const route of [
      'today',
      'flights',
      'atlas',
      'hangar',
      'capture',
      'explore',
      'passport',
      'favorites',
      'sync',
      'settings',
    ]) {
      await page.evaluate((r) => (location.hash = '/' + r), route);
      await page.locator('#nav a[aria-current="page"][href="#/' + route + '"]').waitFor();
      await page.locator('#view[aria-busy=false] > :first-child').waitFor();
      if (route === 'sync') await page.getByText(/条记录 · .*次变更/).waitFor();
      if (process.env.NEXT_RECORD && route === 'today')
        await page.screenshot({ path: '.tmp/today-' + width + '.png', fullPage: true });
      assert.ok(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
        route + ' overflows ' + width,
      );
    }
  }
  await page.locator('#nav a[href="#/capture"]').click();
  const supported = await page.evaluate(async () => (await import('./next/boarding-pass.mjs')).formats());
  if (supported.includes('pdf417')) {
    await page.getByLabel('导入 .ics 日历、.pkpass 登机牌或登机牌图片').setInputFiles('test/fixtures/capture/bcbp.png');
    await page.getByLabel('第 1 段出发年份').fill('2025');
    await page.getByRole('button', { name: '核对登机牌' }).click();
    await page.getByText(/sequence=00001/).waitFor();
    if (process.env.NEXT_RECORD) await page.screenshot({ path: '.tmp/pass.png', fullPage: true });
    await page.getByRole('button', { name: '保存草稿与待审批提案' }).click();
    await page.getByRole('button', { name: '批准并写入' }).waitFor();
    const staged = await read();
    assert.equal(staged.state.artifacts.at(-1).kind, 'barcode');
    assert.equal(staged.state.flights.length, 1);
    assert.equal(staged.state.drafts.at(-1).seat, '012A');
    console.log('PASS native PDF417 to SQLite proposal');
  }
  await page.addInitScript(() => {
    delete globalThis.BarcodeDetector;
  });
  await page.reload();
  await page.getByText(/设备不支持登机牌条码/).waitFor();
  const english = await browser.newPage({ locale: 'en-US', viewport: { width: 1366, height: 768 } });
  await english.goto(url + '/next.html');
  await english.locator('.lounge').waitFor();
  assert.equal(await english.locator('html').getAttribute('lang'), 'en');
  assert.doesNotMatch(await english.locator('body').innerText(), /[一-龥]/);
  await english.getByLabel('Research question').fill('PVG');
  await choose(english, 'language', 'zh');
  assert.equal(await english.getByLabel('航空研究问题').inputValue(), 'PVG');
  await english.reload();
  await english.getByLabel('航空研究问题').waitFor();
  await choose(english, 'language', 'auto');
  await english.getByLabel('Research question').waitFor();
  if (process.env.NEXT_RECORD)
    await english.screenshot({ path: '.tmp/english.png', fullPage: true, animations: 'disabled' });
  await english.close();
  // The English route matrix runs every Atelier route at the four issue
  // widths against the same built root and node.
  const enRoutePage = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 950 } });
  await enRoutePage.goto(url + '/next.html#/today');
  await enRoutePage.locator('.lounge').waitFor();
  const enRoutes = [
    ['today', 'Overview'],
    ['flights', 'Flights'],
    ['atlas', 'Atlas'],
    ['hangar', 'Collections'],
    ['capture', 'Capture'],
    ['explore', 'Research'],
    ['passport', 'Passport'],
    ['favorites', 'Favorites'],
    ['sync', 'Sync & devices'],
    ['settings', 'Settings'],
  ];
  for (const width of [390, 768, 1024, 1440]) {
    await enRoutePage.setViewportSize({ width, height: 950 });
    for (const [name, title] of enRoutes) {
      await enRoutePage.evaluate((r) => (location.hash = '/' + r), name);
      await enRoutePage.locator('#nav a[aria-current="page"][href="#/' + name + '"]').waitFor();
      await enRoutePage.locator('#view[aria-busy=false] > :first-child').waitFor();
      assert.equal(await enRoutePage.locator('#heading').innerText(), title);
      assert.equal(await enRoutePage.locator('html').getAttribute('lang'), 'en');
      assert.doesNotMatch(await enRoutePage.locator('#view').innerText(), /Page not found|未找到页面/);
      assert.ok(
        await enRoutePage.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
        'en ' + name + ' overflows ' + width,
      );
    }
  }
  await enRoutePage.close();
  console.log('PASS: 10 Atelier routes in zh and en at 390/768/1024/1440');
  // The saved scheduled leg and four-width reload journey runs on its own
  // disposable node so its API requests do not share the capture journey
  // node's 240 requests / 60 s rate-limit budget in CI.
  const savedLegNode = await startAtelierNode();
  try {
    const ledger = await browser.newPage({locale:'zh-CN'});
    try {
      ledger.setDefaultTimeout(10000);
      await ledger.goto(savedLegNode.url + '/');
      await ledger.locator('.lounge').waitFor();
      await ledger.locator('.apron:empty[hidden]').waitFor({state:'attached'});
      await ledger.goto(savedLegNode.url + '/classic.html#/ledger');
      const form = ledger.locator('#flight-form');
      const date = new Date(Date.now() + 7 * 86400000).toISOString().slice(0,10);
      for (const [field,value] of Object.entries({date,from:'PVG',to:'HKG',aircraftPlanned:'B789',operatingCarrier:'MU'})) {
        await form.locator('[name=' + field + ']').fill(value);
      }
      await form.locator('[name=status]').selectOption('scheduled');
      const saved = ledger.waitForResponse(r => r.url() === savedLegNode.url + '/api/state' && r.request().method() === 'POST');
      await form.locator('button[type=submit]').click();
      assert.ok((await saved).ok());
      await ledger.goto(savedLegNode.url + '/');
      for (const width of [1440,1024,768,390]) {
        await ledger.setViewportSize({width,height:900});
        await ledger.reload();
        const plane = ledger.locator('.panorama .apron canvas[data-finish=MU]');
        await plane.waitFor();
        assert.match(await ledger.locator('.boarding').innerText(), /B789/);
        assert.ok(await plane.evaluate(el => {
          const r = el.getBoundingClientRect();
          const card = document.querySelector('.boarding').getBoundingClientRect();
          return r.width > 100 && r.height > 20 && r.left >= 0 && r.right <= innerWidth &&
            (r.right <= card.left || r.bottom <= card.top);
        }), 'visible apron clear of flight card at ' + width);
      }
    } finally {
      await ledger.close();
    }
    console.log('PASS: empty apron, saved scheduled leg, operator profile and reload at four widths');
    await passportJourney(browser, savedLegNode.url);
    await globeGuidanceJourney(browser, savedLegNode.url);
    await globeBounds(browser, savedLegNode.url);
    await globeScrollSafeJourney(browser, savedLegNode.url);
  } finally {
    await savedLegNode.close();
  }
  // auth_required from Atelier is answered by the gate inside the Atelier
  // document, from /next.html and from the root entry, with the requested
  // fragment kept in the address bar so a sign-in reloads onto it.
  const authRequired = (route) =>
    route.fulfill({
      status: 401,
      contentType: 'application/json',
      body: JSON.stringify({
        error: 'Authentication required',
        code: 'auth_required',
        hosted: true,
        claim: false,
        signup: 'invite',
        github: { configured: false },
      }),
    });
  for (const [start, pathname, returnHash] of [
    [url + '/next.html#/flights', '/next.html', '#/flights'],
    [url + '/#/capture', '/', '#/capture'],
  ]) {
    const gate = await browser.newPage({ locale: 'zh-CN' });
    await gate.route('**/api/session', authRequired);
    await gate.goto(start);
    await gate.getByRole('heading', { name: '打开飞行档案' }).waitFor();
    const landed = new URL(gate.url());
    assert.equal(landed.pathname, pathname);
    assert.equal(landed.hash, returnHash);
    assert.equal(await gate.locator('#atelier-account-gate').isVisible(), true);
    assert.equal(await gate.locator('#atelier-gate-accept').isVisible(), true);
    assert.equal(await gate.locator('#atelier-gate-github').isVisible(), false, 'this node configures no provider');
    assert.equal(await gate.locator('#view').isVisible(), false);
    await gate.close();
  }
  // Failed gate imports keep the original location for retry.
  for (const [start, returnHash] of [
    [url + '/next.html#/flights', '#/flights'],
    [url + '/#/capture', '#/capture'],
  ]) {
    const fallback = await browser.newPage({ locale: 'zh-CN', serviceWorkers: 'block' });
    await fallback.route('**/api/session', authRequired);
    await fallback.route('**/next/account-gate.mjs', (route) => route.abort());
    await fallback.goto(start);
    await fallback.getByRole('button', { name: '重试连接' }).first().waitFor();
    assert.equal(new URL(fallback.url()).pathname, new URL(start).pathname);
    assert.equal(new URL(fallback.url()).hash, returnHash);
    await fallback.close();
  }
  console.log('PASS: auth_required is gated inside Atelier, and offers retry when the gate module cannot load');
  // An invitation link opens the gate in the Atelier document: the token is in
  // the form, it is gone from the address bar, and the classic document is
  // never requested.
  for (const start of [url + '/#/join/invite-token', url + '/next.html#/join/invite-token']) {
    const join = await browser.newPage({ locale: 'zh-CN' });
    const joinClassic = [];
    join.on('request', (request) => {
      if (request.resourceType() === 'document' && new URL(request.url()).pathname.endsWith('/classic.html')) {
        joinClassic.push(request.url());
      }
    });
    await join.goto(start);
    await join.getByRole('heading', { name: '打开飞行档案' }).waitFor();
    assert.equal(await join.locator('#atelier-gate-accept [name=token]').inputValue(), 'invite-token');
    assert.equal(await join.locator('#atelier-gate-claim').isVisible(), false);
    assert.equal(await join.locator('#atelier-gate-github').isVisible(), false, 'a join link offers the invitation only');
    assert.equal(await join.locator('#view').isVisible(), false);
    assert.match(await join.locator('#atelier-gate-status').innerText(), /已从邀请链接读取令牌/);
    assert.equal(new URL(join.url()).hash, '', 'the single-use token leaves the address bar');
    assert.deepEqual(joinClassic, []);
    await join.close();
  }
  const joinFallback = await browser.newPage({ locale: 'zh-CN', serviceWorkers: 'block' });
  await joinFallback.route('**/next/account-gate.mjs', (route) => route.abort());
  await joinFallback.goto(url + '/#/join/invite-token');
  await joinFallback.getByRole('button', { name: '重试连接' }).first().waitFor();
  assert.equal(new URL(joinFallback.url()).pathname, '/');
  assert.equal(new URL(joinFallback.url()).hash, '#/join/invite-token');
  await joinFallback.close();
  // A callback the node sent back is consumed in the Atelier document: the
  // query leaves the address bar, the sentence is said once in the browser's
  // language, and the routine answer of /api/session is not quoted as the
  // request that failed.
  for (const [locale, sentence] of [
    ['zh-CN', '已取消 GitHub 授权。'],
    ['en-US', 'GitHub authorization was cancelled.'],
  ]) {
    const callback = await browser.newPage({ locale });
    await callback.route('**/api/session', authRequired);
    await callback.goto(url + '/?github_error=denied');
    await callback.getByRole('heading', { name: /打开飞行档案|Open your flight archive/ }).waitFor();
    assert.equal(await callback.locator('#atelier-gate-status').innerText(), sentence);
    assert.equal(new URL(callback.url()).search, '');
    await callback.reload();
    await callback.getByRole('heading', { name: /打开飞行档案|Open your flight archive/ }).waitFor();
    assert.equal(await callback.locator('#atelier-gate-status').innerText(), '', 'the sentence is said once');
    await callback.close();
  }
  // A callback that came back with a session open is said once on the shell's
  // own status line, and a reload no longer carries it.
  const linked = await browser.newPage({ locale: 'zh-CN' });
  await linked.goto(url + '/?github=linked');
  await linked.locator('.lounge').waitFor();
  await linked.locator('#status').filter({ hasText: '已关联 GitHub 账户。' }).waitFor();
  assert.equal(new URL(linked.url()).search, '');
  await linked.reload();
  await linked.locator('.lounge').waitFor();
  await linked.locator('#status').filter({ hasText: '档案已连接。' }).waitFor();
  await linked.close();
  console.log('PASS: an invitation link and a callback the node sent back are answered inside Atelier');
  // Real session boundary: a fresh tenancy node with no signed-in session
  // answers /api/session with 401, and Atelier gates its own document, keeping
  // the validated requested fragment.
  const tenancyTemp = await mkdtemp(join(tmpdir(), 'aerion-next-tenancy-'));
  const tenancyPort = await freePort();
  const tenancy = spawn(
    'python3',
    ['server/service.py', '--port', String(tenancyPort), '--tenancy', '--db', join(tenancyTemp, 'workspace.db')],
    {
      stdio: 'ignore',
      env: {
        ...env,
        AERION_GITHUB_CLIENT_ID: 'Iv1.0000000000000000',
        AERION_GITHUB_CLIENT_SECRET: 'placeholder-client-secret-0123456789',
        AERION_PUBLIC_ORIGIN: '',
        AERION_BOOTSTRAP_TOKEN: '',
      },
    },
  );
  try {
    const tenancyUrl = 'http://127.0.0.1:' + tenancyPort;
    let tenancyReady = false;
    for (let i = 0; i < 150; i++) {
      try {
        if ((await fetch(tenancyUrl + '/readyz')).ok) {
          tenancyReady = true;
          break;
        }
      } catch {}
      await delay(100);
    }
    assert.ok(tenancyReady, 'isolated tenancy node must be ready');
    for (const [start, pathname, returnHash] of [
      ['/next.html#/flights', '/next.html', '#/flights'],
      ['/#/capture', '/', '#/capture'],
    ]) {
      const sessionGate = await browser.newPage({ locale: 'zh-CN' });
      await sessionGate.goto(tenancyUrl + start);
      await sessionGate.getByRole('heading', { name: '打开飞行档案' }).waitFor();
      const landed = new URL(sessionGate.url());
      assert.equal(landed.pathname, pathname);
      assert.equal(landed.hash, returnHash);
      // An unclaimed local node: the claim form, and never a bootstrap token.
      assert.equal(await sessionGate.locator('#atelier-gate-claim').isVisible(), true);
      assert.equal(await sessionGate.locator('#atelier-gate-token-label').isVisible(), false);
      assert.equal(await sessionGate.locator('#atelier-gate-reenter').isVisible(), false);
      assert.equal(await sessionGate.locator('#view').isVisible(), false);
      await sessionGate.close();
    }
    console.log('PASS: a real tenancy session boundary is gated inside Atelier with the requested fragment preserved');
    // A real read-only viewer of the same tenancy node sees the explanation,
    // cannot submit from the home composer and triggers no research write.
    const claimResponse = await fetch(tenancyUrl + '/api/session/claim', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Owner', email: 'owner@example.com', workspaceName: 'Composer smoke' }),
    });
    assert.ok(claimResponse.ok, 'owner claim on isolated tenancy node');
    const claim = await claimResponse.json();
    const inviteResponse = await fetch(tenancyUrl + '/api/workspaces/' + claim.workspace.id + '/invites', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + claim.token },
      body: JSON.stringify({ email: 'viewer@example.com', name: 'Viewer', role: 'viewer' }),
    });
    assert.ok(inviteResponse.ok, 'viewer invite on isolated tenancy node');
    const invite = await inviteResponse.json();
    const viewerContext = await browser.newContext({ locale: 'zh-CN', timezoneId: 'Asia/Shanghai', viewport: { width: 1440, height: 900 } });
    const viewerPage = await viewerContext.newPage();
    const viewerPosts = [];
    viewerPage.on('request', (r) => {
      if (r.method() === 'POST') viewerPosts.push(new URL(r.url()).pathname);
    });
    const accepted = await viewerContext.request.post(tenancyUrl + '/api/session/accept', { data: { token: invite.token } });
    assert.ok(accepted.ok(), 'viewer session accepted');
    await viewerPage.goto(tenancyUrl + '/next.html#/today');
    await viewerPage.locator('.lounge').waitFor();
    await viewerPage.locator('.composer').waitFor();
    const viewerInput = viewerPage.locator('.composer input');
    assert.equal(await viewerInput.isDisabled(), true, 'viewer research input disabled');
    assert.equal(await viewerPage.locator('.composer button[type=submit]').isDisabled(), true, 'viewer submit disabled');
    assert.equal(await viewerPage.locator('.composer button[type=button]').count(), 3);
    assert.deepEqual(
      await viewerPage.locator('.composer button[type=button]').evaluateAll((nodes) => nodes.map((n) => n.disabled)),
      [true, true, true],
      'viewer picker controls disabled',
    );
    assert.deepEqual(
      await viewerPage.locator('.composer-inputs input[type=file]').evaluateAll((nodes) => nodes.map((n) => n.disabled)),
      [true, true],
      'viewer file inputs disabled',
    );
    const viewerChooser = viewerPage.waitForEvent('filechooser', { timeout: 250 }).catch(() => null);
    await viewerPage.evaluate(() => document.querySelector('.composer button[type=button]').click());
    assert.equal(await viewerChooser, null, 'disabled viewer cannot start a file picker');
    assert.equal(await viewerPage.locator('.composer-evidence').isHidden(), true);
    assert.equal(
      await viewerPage.locator('.composer-note').innerText(),
      '只读成员无法提交研究问题。',
      'viewer sees why submission is unavailable',
    );
    await viewerPage.locator('.brand').focus();
    await viewerPage.keyboard.press('Control+K');
    assert.equal(await viewerInput.evaluate((el) => el === document.activeElement), false, 'viewer shortcut is not a dead focus action');
    await viewerPage.evaluate(() => document.querySelector('.composer').requestSubmit());
    await viewerPage.waitForTimeout(80);
    assert.equal(new URL(viewerPage.url()).hash, '#/today', 'viewer cannot submit the form');
    assert.deepEqual(viewerPosts.filter((p) => p.includes('research')), [], 'viewer triggers no research POST');
    await viewerPage.locator('#language-trigger').click();
    await viewerPage.locator('#language-choices button[data-value="en"]').click();
    await viewerPage.getByLabel('Research question').waitFor();
    assert.equal(
      await viewerPage.locator('.composer-note').innerText(),
      'Read-only members cannot submit research questions.',
      'viewer explanation is localized',
    );
    // #210 PR 1: Explore presents read-only for a viewer — the reason shows
    // and none of the research write controls render at all.
    await viewerPage.locator('#nav a[href="#/explore"]').click();
    await viewerPage.locator('.plan-readonly').waitFor();
    assert.equal(
      await viewerPage.locator('.plan-readonly').innerText(),
      'Read-only members cannot submit research questions.',
      'viewer sees why Explore offers no research actions',
    );
    assert.equal(await viewerPage.getByRole('button', { name: 'Enable scheduled research' }).count(), 0);
    assert.equal(await viewerPage.getByRole('button', { name: 'Save review' }).count(), 0);
    assert.equal(await viewerPage.getByRole('button', { name: 'Submit evidence' }).count(), 0);
    await viewerContext.close();
    console.log('PASS: real tenancy viewer sees the read-only explanation and cannot submit the home composer');
  } finally {
    tenancy.kill();
    await new Promise((resolve) => {
      if (tenancy.exitCode !== null || tenancy.signalCode !== null) resolve();
      else tenancy.once('exit', resolve);
    });
    await rm(tenancyTemp, { recursive: true, force: true });
  }
  // A hosted GitHub sign-in returns at the root with ?github=signed_in and no
  // fragment. The gate keeps the validated Atelier fragment in tab-scoped
  // storage when the sign-in link is clicked; the callback consumes and clears
  // it and lands on the requested route. The provider hop at
  // /api/auth/github/start is stubbed here; no real GitHub round-trip runs.
  const returnGate = await browser.newPage({ locale: 'zh-CN' });
  await returnGate.route('**/api/session', (route) =>
    route.fulfill({
      status: 401,
      contentType: 'application/json',
      body: JSON.stringify({
        error: 'Authentication required',
        code: 'auth_required',
        hosted: true,
        claim: false,
        signup: 'invite',
        github: { configured: true },
      }),
    }),
  );
  await returnGate.goto(url + '/classic.html?return=atelier&returnHash=%23%2Fflights');
  await returnGate.getByRole('heading', { name: '打开飞行档案' }).waitFor();
  assert.equal(
    await returnGate.locator('#github-signin').getAttribute('href'),
    '/api/auth/github/start?intent=signin',
  );
  await returnGate.route(
    (u) => u.pathname === '/api/auth/github/start' && u.searchParams.get('intent') === 'signin',
    (route) => route.fulfill({ status: 302, headers: { location: '/?github=signed_in' } }),
  );
  await returnGate.unroute('**/api/session');
  await Promise.all([
    returnGate.waitForURL((u) => u.pathname === '/next.html' && u.hash === '#/flights'),
    returnGate.locator('#github-signin').click(),
  ]);
  await returnGate.locator('#nav a[aria-current="page"][href="#/flights"]').waitFor();
  await returnGate.locator('#heading').filter({ hasText: '飞行档案' }).waitFor();
  assert.equal(await returnGate.locator('#heading').innerText(), '飞行档案');
  assert.equal(new URL(returnGate.url()).search, '');
  assert.equal(await returnGate.evaluate(() => sessionStorage.getItem('aerion.atelier.returnHash')), null);
  await returnGate.close();
  console.log('PASS: GitHub sign-in callback restores and clears the validated Atelier fragment');
  // The same return, started from the gate inside the Atelier document: the
  // validated fragment is remembered before the provider hop, and the callback
  // restores and clears it. The provider hop is stubbed here as well; no real
  // GitHub round-trip runs.
  const atelierReturn = await browser.newPage({ locale: 'zh-CN' });
  await atelierReturn.route('**/api/session', (route) =>
    route.fulfill({
      status: 401,
      contentType: 'application/json',
      body: JSON.stringify({
        error: 'Authentication required',
        code: 'auth_required',
        hosted: true,
        claim: false,
        signup: 'invite',
        github: { configured: true },
      }),
    }),
  );
  await atelierReturn.goto(url + '/next.html#/flights');
  await atelierReturn.getByRole('heading', { name: '打开飞行档案' }).waitFor();
  assert.equal(
    await atelierReturn.locator('#atelier-gate-github').getAttribute('href'),
    '/api/auth/github/start?intent=signin',
  );
  await atelierReturn.route(
    (u) => u.pathname === '/api/auth/github/start' && u.searchParams.get('intent') === 'signin',
    (route) => route.fulfill({ status: 302, headers: { location: '/?github=signed_in' } }),
  );
  await atelierReturn.unroute('**/api/session');
  await Promise.all([
    atelierReturn.waitForURL((u) => u.pathname === '/next.html' && u.hash === '#/flights'),
    atelierReturn.locator('#atelier-gate-github').click(),
  ]);
  await atelierReturn.locator('#nav a[aria-current="page"][href="#/flights"]').waitFor();
  assert.equal(new URL(atelierReturn.url()).search, '');
  assert.equal(await atelierReturn.evaluate(() => sessionStorage.getItem('aerion.atelier.returnHash')), null);
  await atelierReturn.close();
  console.log('PASS: a GitHub sign-in started from the Atelier gate restores and clears the validated fragment');
  // The #192 clock journeys and their seeded rows run on their own
  // disposable node, so their API requests do not share the main journey
  // node's 240 requests / 60 s rate-limit budget with the route matrix.
  const nextNode = await startAtelierNode();
  try {
    const seed = await browser.newPage({ locale: 'zh-CN' });
    seed.setDefaultTimeout(10000);
    await seed.goto(nextNode.url + '/classic.html#/ledger');
    const seedForm = seed.locator('#flight-form');
    await seedForm.waitFor();
    for (const leg of timedLegs) {
      for (const [field, value] of Object.entries(leg)) {
        if (field === 'status') continue;
        await seedForm.locator('[name=' + field + ']').fill(value);
      }
      await seedForm.locator('[name=status]').selectOption('scheduled');
      const savedTimed = seed.waitForResponse((r) => r.url() === nextNode.url + '/api/state' && r.request().method() === 'POST');
      await seedForm.locator('button[type=submit]').click();
      assert.ok((await savedTimed).ok());
      await seed.waitForFunction(() => document.querySelector('#flight-form [name=date]').value === '');
    }
    await seed.close();
    await nextFlightSyncJourney(browser, nextNode.url);
    await archiveImportJourney(browser, nextNode.url);
    await nativeLedgerJourney(browser, nextNode.url);
    await staticHistoryJourney(browser, nextNode.url);
    await nextFlightLongHorizonJourney(browser, nextNode.url);
    await homeComposerJourney(browser, nextNode.url);
    await captureFileJourney(browser, nextNode.url);
  } finally {
    await nextNode.close();
  }
  const detailsNode = await startAtelierNode();
  try {
    await nextFlightDetailsJourney(browser, detailsNode.url);
  } finally {
    await detailsNode.close();
  }
  const selectionNode = await startAtelierNode();
  try {
    await selectionPickerJourney(browser, selectionNode.url);
  } finally {
    await selectionNode.close();
  }
  const dockNode = await startAtelierNode();
  try {
    const dockSeed = await browser.newPage({ locale: 'zh-CN' });
    try {
      dockSeed.setDefaultTimeout(10000);
      await dockSeed.goto(dockNode.url + '/classic.html#/ledger');
      const dockForm = dockSeed.locator('#flight-form');
      await dockForm.waitFor();
      const dockDate = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
      for (const [field, value] of Object.entries({ date: dockDate, from: 'PVG', to: 'HKG', aircraftPlanned: 'B789', operatingCarrier: 'MU' })) {
        await dockForm.locator('[name=' + field + ']').fill(value);
      }
      await dockForm.locator('[name=status]').selectOption('scheduled');
      const dockSaved = dockSeed.waitForResponse((r) => r.url() === dockNode.url + '/api/state' && r.request().method() === 'POST');
      await dockForm.locator('button[type=submit]').click();
      assert.ok((await dockSaved).ok());
    } finally {
      await dockSeed.close();
    }
    await homeDockJourney(browser, dockNode.url);
  } finally {
    await dockNode.close();
  }
  const detailNode = await startAtelierNode();
  try {
    const detailSeed = await browser.newPage({ locale: 'zh-CN' });
    try {
      detailSeed.setDefaultTimeout(10000);
      await detailSeed.goto(detailNode.url + '/classic.html#/ledger');
      const detailForm = detailSeed.locator('#flight-form');
      await detailForm.waitFor();
      for (const [field, value] of Object.entries({
        date: '2025-05-01', from: 'PVG', to: 'HKG', aircraft: 'B789', airline: 'MU', number: 'MU501',
      })) {
        await detailForm.locator('[name=' + field + ']').fill(value);
      }
      await detailForm.locator('[name=status]').selectOption('flown');
      const detailSaved = detailSeed.waitForResponse((r) => r.url() === detailNode.url + '/api/state' && r.request().method() === 'POST');
      await detailForm.locator('button[type=submit]').click();
      assert.ok((await detailSaved).ok());
    } finally {
      await detailSeed.close();
    }
    await exhibitDetailJourney(browser, detailNode.url);
  } finally {
    await detailNode.close();
  }
  const atelierPassportNode = await startAtelierNode();
  try {
    await atelierPassportJourney(browser, atelierPassportNode.url);
  } finally {
    await atelierPassportNode.close();
  }
  const annualNode = await startAtelierNode();
  try {
    const annualSeed = await browser.newPage({ locale: 'zh-CN' });
    try {
      annualSeed.setDefaultTimeout(10000);
      await annualSeed.goto(annualNode.url + '/classic.html#/ledger');
      const annualForm = annualSeed.locator('#flight-form');
      await annualForm.waitFor();
      const annualLegs = [
        { date: '2024-03-10', from: 'PVG', to: 'HKG', aircraft: 'B789', airline: 'MU', number: 'MU501', status: 'flown' },
        { date: '2025-03-12', from: 'PVG', to: 'HKG', aircraft: 'B789', airline: 'MU', number: 'MU501', status: 'flown', seat: '32A', registration: 'B-1234', note: 'PRIVATE-ANNUAL-NOTE' },
        { date: '2025-08-20', from: 'HKG', to: 'PEK', aircraft: 'A359', airline: 'CA', number: 'CA108', status: 'flown' },
        { date: '2025-11-05', from: 'PEK', to: 'PVG', aircraft: 'B789', airline: 'MU', number: 'MU510', status: 'flown' },
        { date: '2025-12-24', from: 'PVG', to: 'NRT', aircraft: 'B789', airline: 'MU', number: 'MU523', status: 'unknown' },
        { date: '2023-04-01', from: 'PVG', to: 'PEK', aircraft: 'A359', airline: 'MU', number: 'MU5101', status: 'scheduled' },
      ];
      for (const leg of annualLegs) {
        for (const [field, value] of Object.entries(leg)) {
          if (field === 'status') continue;
          await annualForm.locator('[name=' + field + ']').fill(value);
        }
        await annualForm.locator('[name=status]').selectOption(leg.status);
        const annualSaved = annualSeed.waitForResponse((r) => r.url() === annualNode.url + '/api/state' && r.request().method() === 'POST');
        await annualForm.locator('button[type=submit]').click();
        assert.ok((await annualSaved).ok());
        await annualSeed.waitForFunction(() => document.querySelector('#flight-form [name=date]').value === '');
      }
    } finally {
      await annualSeed.close();
    }
    await annualJourney(browser, annualNode.url);
  } finally {
    await annualNode.close();
  }
  const homeScanNode = await startAtelierNode();
  try {
    await homeScanJourney(browser, homeScanNode.url);
  } finally {
    await homeScanNode.close();
  }
  const unsupportedScanNode = await startAtelierNode();
  try {
    await unsupportedScanJourney(browser, unsupportedScanNode.url);
  } finally {
    await unsupportedScanNode.close();
  }
  await page.close();
  assert.deepEqual(errors, []);
  console.log('PASS: real node capture/proposal/approval/reload, 10 routes × 4 widths');
} finally {
  await browser?.close();
  server.kill();
  await new Promise((resolve) => {
    if (server.exitCode !== null || server.signalCode !== null) resolve();
    else server.once('exit', resolve);
  });
  await rm(temp, { recursive: true, force: true });
}

// Inspect raster output, independently of the projection formula. A centred
// canvas alone says nothing about whether the actual globe fits inside it.
async function globeBounds(browser, base) {
  const page = await browser.newPage({ reducedMotion: 'reduce', deviceScaleFactor: 1.5 });
  try {
    await page.goto(base + '/next.html#/today');
    const canvas = page.locator('.orb canvas[data-surface]');
    await canvas.waitFor();
    for (const [width, height] of [[390,844],[768,900],[1024,768],[1366,768],[1440,900],[1920,1080]]) {
      await page.setViewportSize({width, height});
      let initial;
      for (const key of ['Home', '+']) {
        for (let i = 0; i < (key === '+' ? 6 : 1); i++) await canvas.press(key);
        const diameter = await canvas.evaluate(async el => {
          await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
          const {width:w,height:h} = el;
          const data = el.getContext('2d').getImageData(0,0,w,h).data;
          let left=w, right=-1, top=h, bottom=-1;
          for (let i=0; i<w*h; i++) {
            if (data[i*4+3] <= 20) continue;
            const x=i%w, y=Math.floor(i/w);
            left=Math.min(left,x); right=Math.max(right,x);
            top=Math.min(top,y); bottom=Math.max(bottom,y);
          }
          const rect=el.getBoundingClientRect();
          const stand=document.querySelector('.plinth').getBoundingClientRect();
          const buttons=document.querySelector('.camera-tools').getBoundingClientRect();
          const center=rect.left+(left+right+1)*rect.width/(2*w);
          if (left<1 || right>=w-1 || top<1 || bottom>=h-1 || right<=left ||
              Math.abs(center-stand.left-stand.width/2)>1 ||
              rect.top+top*rect.height/h<0 || rect.left+(right+1)*rect.width/w>buttons.left)
            throw Error('Clipped or misaligned globe at ' + innerWidth);
          return right-left;
        });
        if (key === 'Home') initial=diameter;
        else assert.ok(diameter > initial, 'zoom must increase the visible diameter');
      }
    }
    console.log('PASS globe pixels: six sizes, reset and max zoom');
  } finally { await page.close(); }
}

// Reuse the built dist/ tree with the same health response as a fresh static host.
async function staticHistoryJourney(browser, url) {
  const context = await browser.newContext({
    locale: 'en-US', viewport: { width: 390, height: 844 }, serviceWorkers: 'block',
  });
  try {
    const page = await context.newPage();
    await page.route('**/healthz', route => route.fulfill({ status: 404, body: '' }));
    const requests = [];
    let historyLoads = 0;
    page.on('request', request => {
      const target = new URL(request.url());
      if (target.pathname === '/next/route-history.mjs') historyLoads++;
      if (target.pathname === '/direct-history.json' || target.pathname.startsWith('/api/')) {
        requests.push([request.method(), target.pathname + target.search, request.postData()]);
      }
    });
    const documents = [];
    context.on('request', request => {
      if (request.resourceType() === 'document') documents.push(new URL(request.url()).pathname);
    });
    await page.goto(url + '/next.html#/today');
    const field = page.locator('form.composer input[type=search]');
    await field.fill('PVG-HKG');
    await field.press('Enter');
    const log = page.locator('.archive-log');
    await log.getByText(/PVG-HKG.*0 confirmed flights/).waitFor();
    await field.fill('Return?');
    await field.press('Enter');
    await log.getByText(/HKG-PVG.*0 confirmed flights/).waitFor();
    assert.equal(await page.locator('.copilot a[href*="classic.html"]').count(), 0);
    await page.getByRole('button', { name: 'Clear chat' }).click();
    assert.equal(await log.locator('.archive-turn').count(), 0);
    await field.focus();
    await page.locator('.itinerary-toggle').click();
    await page.locator('.itinerary-text').waitFor();
    await page.locator('#nav a[href="#/settings"]').click();
    await page.locator('#view a[href="#/favorites"]').click();
    await page.locator('.wish-editor summary').click();
    const wishes = page.locator('.wish-form');
    await wishes.locator('select').selectOption('airport');
    await wishes.locator('input').first().fill('hkg');
    await wishes.locator('button').click();
    await page.locator('#view .row strong').filter({ hasText: 'HKG' }).waitFor();
    await page.reload();
    await page.locator('#view .row strong').filter({ hasText: 'HKG' }).waitFor();
    await page.locator('#nav a[href="#/settings"]').click();
    await page.locator('#view a[href="#/sync"]').click();
    const backup = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Back up JSON' }).click();
    const stream = await (await backup).createReadStream();
    let content = '';
    stream.setEncoding('utf8');
    for await (const chunk of stream) content += chunk;
    assert.equal(JSON.parse(content).wishes[0].code, 'HKG');
    assert.equal(JSON.parse(content).flights.length, 0);
    await page.locator('#nav a[href="#/atlas"]').click();
    await page.locator('.atlas-options summary').click();
    await page.locator('.atlas-filters button').click();
    assert.equal(historyLoads, 0, 'history code stays off the initial visit');
    await page.locator('#nav a[href="#/explore"]').click();
    assert.ok(documents.every(path => path === '/next.html'), documents.join(', '));
    const panel = page.locator('details.panel').filter({ has: page.locator('.plan-history-results') });
    for (const [name, value] of Object.entries({
      origin: 'PVG', destination: 'LAX', dateFrom: '2027-02-01', dateTo: '2027-02-28',
    })) await panel.locator('[name="' + name + '"]').fill(value);
    assert.equal(historyLoads, 1, 'Explore loads its history panel once');
    assert.deepEqual(requests, [], 'typing does not load the snapshot or call a node');
    await panel.locator('button').click();
    const records = panel.locator('.plan-history-results');
    await records.getByText(/bts-t100-intl:.*:PVG:LAX:/).first().waitFor();
    assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await panel.locator('[name="destination"]').fill('ICN');
    assert.equal(await records.innerText(), '');
    await panel.locator('button').click();
    await panel.getByText(/美国以外|outside the US/).waitFor();
    assert.deepEqual(requests, [['GET', '/direct-history.json', null]],
      'two comparisons share a public snapshot without sending the query');
  } finally {
    await context.close();
  }
}
