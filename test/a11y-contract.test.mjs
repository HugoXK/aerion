import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { EDITIONS, EDITION_PAGES, PAGES, READY, ROOMS, ROOM_VIEWPORTS, THEMES, VIEWPORTS, pagesFor, roomViewports, wearsEdition } from '../scripts/design-matrix.mjs';

const audit = await readFile('scripts/a11y.mjs', 'utf8');
const visual = await readFile('scripts/visual.mjs', 'utf8');
const gallery = await readFile('src/gallery.html', 'utf8');
const css = await readFile('src/style.css', 'utf8');

test('the accessibility audit covers the full workspace, not only the landing pages', () => {
  const pages = PAGES.map(([name]) => name);
  for (const page of ['overview', 'atlas', 'ledger', 'verify', 'collections', 'coverage', 'profile', 'annual', 'research', 'circle', 'settings', 'gallery', 'passport']) {
    assert.ok(pages.includes(page), `audit must visit ${page}`);
    assert.ok(READY[page], `audit must wait for ${page}`);
  }
  assert.equal(READY.profile, '#profile');
  assert.equal(READY.research, '#research-form');
  assert.equal(READY.circle, '#circle-passport');
  assert.equal(READY.settings, '#data-center');
  assert.equal(READY.verify, '#verify-summary[data-ready=true]');
});

test('both gates audit the same matrix: every edition, every room, both themes', () => {
  for (const [gate, source] of [['a11y', audit], ['visual', visual]]) {
    assert.match(source, /from '\.\/design-matrix\.mjs'/, `${gate} must read the shared matrix`);
    assert.match(source, /for \(const width of VIEWPORTS\)/, `${gate} must walk every viewport`);
    assert.match(source, /for \(const edition of EDITIONS\)/, `${gate} must walk every edition`);
    assert.match(source, /for \(const theme of THEMES\)/, `${gate} must walk both themes`);
    assert.match(source, /pagesFor\(edition\)/, `${gate} must audit the pages that wear the edition`);
    assert.match(source, /for \(const room of ROOMS\.slice\(1\)\)/, `${gate} must open every Hangar room`);
    assert.match(source, /roomViewports\(edition\)/, `${gate} must open the rooms at the widths the matrix gives the edition`);
    assert.match(source, /dataset\.edition/, `${gate} must check the edition the page wears`);
  }
  // The matrix itself: the pages that wear an edition in every edition, and
  // the rooms at the widths where a layout differs most.
  assert.deepEqual([...EDITIONS], ['journal', 'flight', 'museum']);
  assert.deepEqual([...EDITION_PAGES], ['overview', 'collections']);
  assert.deepEqual([...THEMES], ['light', 'dark']);
  assert.deepEqual([...VIEWPORTS], [390, 768, 1024, 1440, 1920]);
  assert.ok(ROOM_VIEWPORTS.every(width => VIEWPORTS.includes(width)));
  assert.deepEqual(roomViewports('journal'), VIEWPORTS, 'the default edition opens every room at every viewport');
  for (const edition of ['flight', 'museum']) assert.deepEqual(roomViewports(edition), ROOM_VIEWPORTS);
  assert.ok(ROOMS.length >= 6, 'the Hangar has more rooms than a gate may skip');
  for (const edition of EDITIONS) assert.ok(pagesFor(edition).length >= EDITION_PAGES.length);
  // The gallery is the one document that wears no edition, and both gates
  // must know it instead of failing on it.
  assert.equal(wearsEdition('gallery'), false);
  assert.equal(wearsEdition('passport'), false);
  assert.equal(wearsEdition('overview'), true);
  for (const source of [audit, visual]) assert.match(source, /wearsEdition\(name\)/);
  // The visual gate records computed styles, so it must not measure the hover
  // state a click on a room left behind: the cover map is a link, and its hover
  // colour is inherited by the map and by the land path inside it.
  assert.match(visual, /page\.mouse\.move\(0, 0\)/, 'the visual gate must park the pointer before it measures');
});

test('the audit keeps the structural contract explicit', () => {
  assert.match(audit, /expected lang="zh-CN"/);
  assert.match(audit, /expected one main landmark/);
  assert.match(audit, /no aria-live region for status updates/);
  assert.match(audit, /nav without an accessible name/);
  assert.match(audit, /positive tabindex/);
  assert.match(audit, /skip link target/);
  assert.match(audit, /target-size/);
});

test('the gallery keeps its own skip link and live status', () => {
  assert.match(gallery, /<a class="skip-link" href="#gallery-main">/);
  assert.match(gallery, /<main id="gallery-main">/);
  assert.match(gallery, /id="gallery-count"[^>]*role="status"[^>]*aria-live="polite"/);
});

test('forced colours and higher contrast keep non-colour state encoding', () => {
  assert.match(css, /@media\(forced-colors:active\)/);
  assert.match(css, /\.status,\.badge,[^{]*\{border:1px solid CanvasText/);
  assert.match(css, /:focus-visible\{outline-color:Highlight\}/);
  assert.match(css, /@media\(prefers-contrast:more\)/);
});
