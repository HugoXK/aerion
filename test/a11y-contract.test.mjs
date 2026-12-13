import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const audit = await readFile('scripts/a11y.mjs', 'utf8');
const gallery = await readFile('src/gallery.html', 'utf8');
const css = await readFile('src/style.css', 'utf8');

test('the accessibility audit covers the full workspace, not only the landing pages', () => {
  for (const page of ['overview', 'atlas', 'ledger', 'collections', 'coverage', 'profile', 'annual', 'research', 'circle', 'settings', 'gallery']) {
    assert.match(audit, new RegExp(`\\['${page}', `), `audit must visit ${page}`);
  }
  assert.match(audit, /profile: '#profile'/);
  assert.match(audit, /research: '#research-form'/);
  assert.match(audit, /circle: '#circle-passport'/);
  assert.match(audit, /settings: '#data-center'/);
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
