import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { APP_LOCALE, formatClock, formatDateTime, formatNumber, formatPercent, textDirection } from '../src/i18n.mjs';

test('numbers use the app locale explicitly', () => {
  assert.equal(APP_LOCALE, 'zh-CN');
  assert.equal(formatNumber(8455), '8,455');
  assert.equal(formatNumber(8455, 'en-US'), '8,455');
  assert.equal(formatNumber(8455, 'de-DE'), '8.455');
  assert.equal(formatNumber('1265'), '1,265');
  assert.equal(formatNumber(null), '—');
  assert.equal(formatNumber(''), '—');
  assert.equal(formatNumber('unknown'), '—');
});

test('percentages name one decimal and survive a locale change', () => {
  assert.equal(formatPercent(0.8), '80.0%');
  assert.equal(formatPercent(0.81234), '81.2%');
  assert.equal(formatPercent(0.81234, 'en-US'), '81.2%');
  assert.equal(formatPercent(1), '100.0%');
  assert.equal(formatPercent(null), '未知');
  assert.equal(formatPercent('n/a'), '未知');
});

test('month/day timestamps are deterministic and readable', () => {
  const stamp = new Date(2026, 11, 12, 9, 5, 0);
  const formatted = formatDateTime(stamp);
  assert.match(formatted, /2026/);
  assert.match(formatted, /12/);
  assert.match(formatted, /09:05/);
  assert.equal(formatClock(stamp), '09:05');
  assert.equal(formatDateTime('not-a-date'), '未知');
  assert.equal(formatClock(undefined), '未知');
});

test('direction is declared rather than guessed', () => {
  assert.equal(textDirection('zh-CN'), 'ltr');
  assert.equal(textDirection('en-US'), 'ltr');
  assert.equal(textDirection('ar'), 'rtl');
  assert.equal(textDirection('he-IL'), 'rtl');
});

test('workspace formatting does not fall back to the host locale', async () => {
  const source = await readFile('src/workspace.mjs', 'utf8');
  assert.doesNotMatch(source, /\.toLocaleString\(\)/);
  assert.doesNotMatch(source, /\.toLocaleTimeString\(\)/);
  assert.match(source, /import \{formatClock,formatDateTime,formatNumber,formatPercent\} from '\.\/i18n\.mjs'/);
  assert.match(source, /const percent=value=>value==null\?'—':formatPercent\(value\)/);
  assert.match(source, /const numberText=value=>formatNumber\(value\|\|0\)/);
  assert.match(source, /formatClock\(new Date\(\)\)/);
});
