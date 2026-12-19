import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { researchShortcutAllowed } from '../src/next/lounge.mjs';

const field = { tagName: 'INPUT', isContentEditable: false };
const body = { tagName: 'BODY', isContentEditable: false };
const key = (over = {}) => ({ key: 'k', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, repeat: false, isComposing: false, defaultPrevented: false, ...over });

test('the home research shortcut accepts only one clean Cmd/Ctrl+K on the active page', () => {
  assert.equal(researchShortcutAllowed(key(), field, field, false), true);
  assert.equal(researchShortcutAllowed(key({ ctrlKey: false, metaKey: true }), field, body, false), true);
  assert.equal(researchShortcutAllowed(key({ ctrlKey: false, metaKey: false }), field, body, false), false);
  assert.equal(researchShortcutAllowed(key({ ctrlKey: true, metaKey: true }), field, body, false), false);
  assert.equal(researchShortcutAllowed(key({ shiftKey: true }), field, body, false), false);
  assert.equal(researchShortcutAllowed(key({ altKey: true }), field, body, false), false);
  assert.equal(researchShortcutAllowed(key({ repeat: true }), field, body, false), false);
  assert.equal(researchShortcutAllowed(key({ isComposing: true }), field, body, false), false);
  assert.equal(researchShortcutAllowed(key({ keyCode: 229 }), field, body, false), false);
  assert.equal(researchShortcutAllowed(key({ defaultPrevented: true }), field, body, false), false);
  assert.equal(researchShortcutAllowed(key({ key: 'j' }), field, body, false), false);
  assert.equal(researchShortcutAllowed(key(), field, field, true), false, 'open dialog or popover');
  assert.equal(researchShortcutAllowed(key(), field, { tagName: 'INPUT', isContentEditable: false }, false), false);
  assert.equal(researchShortcutAllowed(key(), field, { tagName: 'TEXTAREA', isContentEditable: false }, false), false);
  assert.equal(researchShortcutAllowed(key(), field, { tagName: 'SELECT', isContentEditable: false }, false), false);
  assert.equal(researchShortcutAllowed(key(), field, { tagName: 'DIV', isContentEditable: true }, false), false);
  assert.equal(researchShortcutAllowed(key(), field, { tagName: 'BUTTON', isContentEditable: false }, false), true);
});

test('the home Ask bar and its grid track are gone; one form owns the composer', () => {
  const css = readFileSync('src/next/lounge.css', 'utf8');
  const lounge = readFileSync('src/next/lounge.mjs', 'utf8');
  assert.doesNotMatch(css, /\.ask\b/, 'lounge.css keeps no Ask bar rules');
  assert.doesNotMatch(lounge, /['"]ask['"]/, 'lounge.mjs creates no Ask bar');
  assert.doesNotMatch(css, /grid-template-rows:[^;]*\b5[46]px\//, 'no dedicated Ask grid track remains');
  assert.match(css, /grid-template-rows:\s*minmax\(370px,\s*52svh\) auto auto/);
  assert.match(css, /grid-template-rows:\s*minmax\(336px,\s*51svh\) auto auto/);
  assert.match(css, /\.composer kbd\s*\{/);
  assert.match(lounge, /const composer = el\('form', undefined, 'composer'\)/);
  assert.match(lounge, /composer\.setAttribute\('aria-label', t\('航空助手'\)\)/);
  assert.match(lounge, /composer\.addEventListener\('submit'/);
  assert.match(lounge, /send\.type = 'submit'/);
  assert.match(lounge, /input\.maxLength = 160/);
  assert.match(lounge, /attachNextFlight\(block\('lounge', block\('panorama'/);
});
