import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { ATELIER_LOCALES, ATELIER_PAGES, ATELIER_READY, ATELIER_THEMES, ATELIER_VIEWPORTS, EDITIONS, EDITION_PAGES, PAGES, READY, ROOMS, ROOM_VIEWPORTS, THEMES, VIEWPORTS, pagesFor, roomViewports, wearsEdition } from '../scripts/design-matrix.mjs';

const audit = await readFile('scripts/a11y.mjs', 'utf8');
const visual = await readFile('scripts/visual.mjs', 'utf8');
const gallery = await readFile('src/gallery.html', 'utf8');
const nextHtml = await readFile('src/next.html', 'utf8');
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

test('the a11y gate audits the surfaces that still ship, the visual gate the retired journal matrix', () => {
  // The journal app was retired by the atelier-only release (#314): the
  // a11y gate audits the static gallery/passport documents and the Atelier;
  // the visual gate still carries the retired journal matrix for its
  // snapshot history, so the journal assertions apply to it alone.
  assert.match(audit, /from '\.\/design-matrix\.mjs'/, 'a11y must read the shared matrix');
  assert.match(audit, /staticPages/, 'a11y must audit the static pages the server still ships');
  assert.match(audit, /\['gallery', 'gallery\.html'\]/, 'a11y must audit the gallery document');
  assert.match(audit, /\['passport', 'passport\.html'\]/, 'a11y must audit the passport document');
  assert.match(audit, /for \(const theme of THEMES\)/, 'a11y must walk both themes');
  assert.match(audit, /A11Y_PORT/, 'a11y must start its own static server on a known port');
  for (const source of [audit, visual]) {
    assert.match(source, /from '\.\/design-matrix\.mjs'/, 'every gate must read the shared matrix');
  }
  assert.match(visual, /for \(const width of VIEWPORTS\)/, 'visual must walk every viewport');
  assert.match(visual, /for \(const edition of EDITIONS\)/, 'visual must walk every edition');
  assert.match(visual, /for \(const theme of THEMES\)/, 'visual must walk both themes');
  assert.match(visual, /pagesFor\(edition\)/, 'visual must audit the pages that wear the edition');
  assert.match(visual, /for \(const room of ROOMS\.slice\(1\)\)/, 'visual must open every Hangar room');
  assert.match(visual, /roomViewports\(edition\)/, 'visual must open the rooms at the widths the matrix gives the edition');
  assert.match(visual, /dataset\.edition/, 'visual must check the edition the page wears');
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
  // The gallery is the one document that wears no edition, and the gates
  // must know it instead of failing on it.
  assert.equal(wearsEdition('gallery'), false);
  assert.equal(wearsEdition('passport'), false);
  assert.equal(wearsEdition('overview'), true);
  assert.match(visual, /wearsEdition\(name\)/);
  // The visual gate records computed styles, so it must not measure the hover
  // state a click on a room left behind: the cover map is a link, and its hover
  // colour is inherited by the map and by the land path inside it.
  assert.match(visual, /page\.mouse\.move\(0, 0\)/, 'the visual gate must park the pointer before it measures');
  assert.match(visual, /selector === '\.identity'\).*values\.margin = 'auto 0px 0px'/s, 'the visual gate must record the declared auto margin of .identity, not font-dependent pixels');
});

test('the audit keeps the structural contract explicit', () => {
  assert.match(audit, /expected lang="\$\{expectedLang\}"/);
  assert.match(audit, /expected one main landmark/);
  assert.match(audit, /no aria-live region for status updates/);
  assert.match(audit, /nav without an accessible name/);
  assert.match(audit, /positive tabindex/);
  assert.match(audit, /skip link target/);
  assert.match(audit, /target-size/);
  assert.match(audit, /text-contrast/);
  assert.match(audit, /await audit\(page, scope, width, locale, true\)/);
});

test('both gates audit every Atelier route against an isolated node at both languages', () => {
  assert.deepEqual(ATELIER_PAGES.map(([name]) => name), [
    'today', 'flights', 'atlas', 'hangar', 'capture', 'explore', 'passport', 'favorites', 'sync', 'settings',
  ]);
  for (const [name] of ATELIER_PAGES) assert.ok(ATELIER_READY[name], `Atelier gate must wait for ${name}`);
  assert.deepEqual([...ATELIER_VIEWPORTS], [390, 768, 1024, 1440]);
  assert.deepEqual([...ATELIER_THEMES], ['dark']);
  assert.deepEqual([...ATELIER_LOCALES], ['zh', 'en']);
  for (const [gate, source] of [['a11y', audit], ['visual', visual]]) {
    assert.match(source, /import \{ startAtelierNode \} from '\.\/atelier-node\.mjs'/, `${gate} must use an isolated node`);
    assert.match(source, /await startAtelierNode\(\)/, `${gate} must start an isolated node`);
    assert.match(source, /for \(const locale of ATELIER_LOCALES\)/, `${gate} must walk both Atelier languages`);
    assert.match(source, /for \(const width of ATELIER_VIEWPORTS\)/, `${gate} must walk every Atelier viewport`);
    assert.match(source, /for \(const theme of ATELIER_THEMES\)/, `${gate} must walk every Atelier theme`);
    assert.match(source, /for \(const \[name, (?:hash|suffix)\] of ATELIER_PAGES\)/, `${gate} must audit every Atelier route`);
    assert.match(source, /atelierKey\(name, width, theme, locale\)/, `${gate} must key every Atelier snapshot`);
    assert.match(source, /ATELIER_READY\[name\]/, `${gate} must wait for the Atelier route content`);
    assert.match(source, /useAtelier\(context, locale\)/, `${gate} must fix the Atelier language and scene before load`);
    assert.match(source, /await atelier\?\.close\(\)/, `${gate} must close the isolated node`);
  }
  assert.match(nextHtml, /<a class="skip-link" id="skip" href="#main-content">/);
  assert.match(nextHtml, /<main id="main-content" tabindex="-1">/);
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
