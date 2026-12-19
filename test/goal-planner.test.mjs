import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { formatPrice, planSummary } from '../src/goal-planner.mjs';

test('an unavailable or missing price never shows an amount', () => {
  assert.match(formatPrice({ status: 'not_configured', amount: 999, available: false }), /未配置报价提供方/);
  assert.doesNotMatch(formatPrice({ status: 'not_configured', amount: 999, available: false }), /999/);
  assert.match(formatPrice({ status: 'expired', amount: 999, available: false }), /过期/);
  assert.doesNotMatch(formatPrice({ status: 'expired', amount: 999, available: false }), /999/);
  assert.doesNotMatch(formatPrice({ status: 'ok', amount: 999, available: false }), /999/);
});

test('an available price always carries source, retrieved-at and expiry', () => {
  const text = formatPrice({ status: 'ok', available: true, amount: 980, currency: 'CNY', source: 'fixture',
    retrievedAt: '2026-12-18T11:00:00+00:00', expiresAt: '2026-12-18T13:00:00+00:00' });
  assert.match(text, /980 CNY/);
  assert.match(text, /来源 fixture/);
  assert.match(text, /检索于 2026-12-18T11:00:00\+00:00/);
  assert.match(text, /有效至 2026-12-18T13:00:00\+00:00/);
  assert.match(formatPrice({ status: 'ok', available: true, amount: 980, currency: 'CNY' }), /信息不完整/);
});

test('planner summary reports no provider and multiple Pareto items', () => {
  const summary = planSummary({ offers: { status: 'not_configured' }, candidates: [{ id: 'a' }, { id: 'b' }], pareto: ['a', 'b'] });
  assert.match(summary.offersLine, /未配置报价提供方/);
  assert.match(summary.frontLine, /2 项/);
  assert.match(summary.frontLine, /不返回唯一/);
});

test('the planner panel is static markup, lazily imported and precached for offline', async () => {
  const html = await readFile('src/index.html', 'utf8');
  assert.match(html, /id="goal-planner-form"/);
  assert.match(html, /id="goal-planner-offers"/);
  const workspace = await readFile('src/workspace.mjs', 'utf8');
  assert.match(workspace, /import\('\.\/goal-planner\.mjs'\)/);
  const sw = await readFile('src/sw.js', 'utf8');
  assert.match(sw, /'\.\/goal-planner\.mjs'/);
});
