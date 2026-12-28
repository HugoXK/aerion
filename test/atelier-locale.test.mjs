import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { english, resolveLocale } from '../src/next/messages.mjs';
test('automatic language selection and explicit device overrides', () => {
  for (const name of ['zh-CN', 'zh-Hant', 'zh', 'ZH-tw']) assert.equal(resolveLocale('auto', name), 'zh');
  for (const name of ['en-US', 'fr', 'de-DE', undefined]) assert.equal(resolveLocale('auto', name), 'en');
  assert.equal(resolveLocale('en', 'zh-CN'), 'en');
  assert.equal(resolveLocale('zh', 'en-GB'), 'zh');
});
test('Atelier interface literals have English messages', () => {
  for (const name of ['main', 'lounge', 'boarding-pass', 'research-plan', 'settings']) {
    const source = readFileSync('src/next/' + name + '.mjs', 'utf8');
    for (const [, key] of source.matchAll(/\bt\('([^']+)'\)/g)) assert.ok(english[key], key);
  }
});
