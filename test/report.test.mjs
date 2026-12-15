import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { REPORT_ENDPOINT, REPORT_NOTE_LIMIT, REPORT_REASONS, buildReport } from '../src/domain/report.mjs';

const domain = await readFile('src/domain/report.mjs', 'utf8');
const block = await readFile('src/report.mjs', 'utf8');

test('a report names the entity, the reason and the cutoff of the data', () => {
  const report = buildReport({ kind: 'aircraft', code: 'B741', name: '747-400', reason: 'stale', note: '  这家公司的 747 已经退役  ', asOf: '2026-09', tier: '证据包' });
  assert.equal(report.title, '[数据反馈] 机型 B741 · 747-400：数据过时');
  const lines = report.body.split('\n');
  assert.equal(lines[0], '条目：机型 B741 · 747-400');
  assert.equal(lines[1], `问题：数据过时（${REPORT_REASONS[0][2]}）`);
  assert.equal(lines[2], '数据截止：2026-09（证据包）');
  assert.equal(lines[4], '说明：');
  assert.equal(lines[5], '这家公司的 747 已经退役');
  assert.match(lines[lines.length - 1], /不包含任何飞行记录/);
});

test('the link carries the same text and nothing else', () => {
  const report = buildReport({ kind: 'airline', code: 'MU', name: 'China Eastern', reason: 'wrong', note: '名称有误', asOf: '2026-12-10' });
  const url = new URL(report.url);
  assert.equal(url.origin + url.pathname, REPORT_ENDPOINT);
  assert.equal(url.searchParams.get('title'), report.title);
  assert.equal(url.searchParams.get('body'), report.body);
  assert.equal(url.search, url.search.replace(/[^=&\u0020-\u007e]/g, ''), 'the query is percent-encoded');
  assert.deepEqual([...url.searchParams.keys()], ['title', 'body']);
});

test('every reason is offered with a hint, and an unknown reason falls back', () => {
  assert.deepEqual(REPORT_REASONS.map(([value]) => value), ['stale', 'wrong', 'missing', 'artwork']);
  for (const [, label, hint] of REPORT_REASONS) assert.ok(label.trim() && hint.trim());
  const report = buildReport({ kind: 'airport', code: 'PVG', reason: 'no-such-reason' });
  assert.match(report.title, new RegExp(`：${REPORT_REASONS[0][1]}$`));
});

test('a note is trimmed to the limit and a cutoff that is not a date is never printed', () => {
  const long = buildReport({ note: '字'.repeat(REPORT_NOTE_LIMIT + 200) });
  assert.equal(long.body.split('\n')[5].length, REPORT_NOTE_LIMIT);
  // A version label is not a date: the report says the cutoff is unknown.
  assert.match(buildReport({ asOf: '2026.12.1' }).body, /数据截止：未标注/);
  assert.match(buildReport({ asOf: '2026-12-10' }).body, /数据截止：2026-12-10/);
  assert.match(buildReport({ asOf: '2026-12-10', tier: '精选核心' }).body, /数据截止：2026-12-10（精选核心）/);
});

test('a report about the data in general names no entity', () => {
  const report = buildReport({});
  assert.equal(report.title, `[数据反馈] 整体数据：${REPORT_REASONS[0][1]}`);
  assert.match(report.body, /^条目：整体数据\n/);
  assert.match(report.body, /说明：\n（未填写）/);
  // A name that only repeats the code is not printed twice.
  assert.equal(buildReport({ kind: 'airline', code: 'MU', name: 'MU' }).body.split('\n')[0], '条目：航司 MU');
});

test('nothing is uploaded and nothing is kept', () => {
  for (const [name, source] of [['src/domain/report.mjs', domain], ['src/report.mjs', block]]) {
    assert.doesNotMatch(source, /\bfetch\(|XMLHttpRequest|sendBeacon|EventSource|WebSocket/, `${name} must not call the network`);
    assert.doesNotMatch(source, /localStorage|sessionStorage|indexedDB|document\.cookie/, `${name} must not keep a record`);
  }
  assert.match(block, /navigator\.clipboard\.writeText/, 'the only way out is the clipboard');
  assert.match(block, /应用不会自动上传任何内容/);
});
