// The performance report contract of docs/METRICS.md: the options, the mobile
// profile and the report shape. No browser and no server run here; the script
// that drives them is covered by `npm run test:perf`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { MOBILE, DEFAULT_REPORT, buildReport, nearestRank, parseOptions, summariseMobile } from '../scripts/perf-lib.mjs';

const runs = [
  { fcpMs: 944, atlasBuildMs: 843.4 },
  { fcpMs: 948, atlasBuildMs: 832.6 },
  { fcpMs: 1004, atlasBuildMs: 870 },
  { fcpMs: 944, atlasBuildMs: 855.6 },
  { fcpMs: 948, atlasBuildMs: 1080.2 }
];

test('the default run writes no report and collects no mobile profile', () => {
  assert.deepEqual(parseOptions([]), { outPath: null, mobile: false });
  assert.deepEqual(parseOptions(['--mobile']), { outPath: null, mobile: true });
});

test('--out names the report file and falls back to the default path', () => {
  assert.equal(parseOptions(['--out']).outPath, DEFAULT_REPORT);
  assert.equal(DEFAULT_REPORT, '.aerion/metrics/perf-report.json');
  assert.deepEqual(parseOptions(['--out', '.tmp/other.json']), { outPath: '.tmp/other.json', mobile: false });
  assert.deepEqual(parseOptions(['--out', '--mobile']), { outPath: DEFAULT_REPORT, mobile: true });
  const standard = parseOptions(['--mobile', '--out', '.aerion/metrics/perf-report.json']);
  assert.deepEqual(standard, { outPath: DEFAULT_REPORT, mobile: true });
});

test('an option the script does not know is refused', () => {
  for (const argv of [['--outt'], ['extra'], ['--out', 'a.json', 'extra'], ['--OUT', 'a.json']]) {
    assert.throws(() => parseOptions(argv), /unknown option/);
  }
});

test('the mobile profile is the approved one, in decimal units', () => {
  assert.equal(MOBILE.runs, 5);
  assert.equal(MOBILE.viewport, '390x800');
  assert.equal(MOBILE.cpuThrottlingRate, 4);
  assert.deepEqual({ ...MOBILE.network }, { name: 'Slow 4G', downloadMbps: 1.6, uploadKbps: 750, latencyMs: 150 });
  assert.equal(MOBILE.downloadBytesPerSecond, 200000);
  assert.equal(MOBILE.uploadBytesPerSecond, 93750);
});

test('the nearest-rank p75 of five values is the fourth after sorting', () => {
  assert.equal(nearestRank(runs.map(run => run.fcpMs), 0.75), 948);
  assert.equal(nearestRank(runs.map(run => run.atlasBuildMs), 0.75), 870);
  assert.equal(nearestRank([5], 0.75), 5);
});

test('one missing value leaves that p75 null and the count at five', () => {
  const samples = runs.map((run, index) => index === 2 ? { ...run, fcpMs: null } : run);
  const mobile = summariseMobile(samples);
  assert.equal(mobile.runs, 5);
  assert.equal(mobile.rawRuns.length, 5);
  assert.equal(mobile.p75.fcpMs, null);
  assert.equal(mobile.p75.atlasBuildMs, 870);
  assert.equal(nearestRank([1, null, 3, 4, 5], 0.75), null);
  assert.equal(nearestRank([], 0.75), null);
});

test('the mobile block carries the profile, the raw runs and no target', () => {
  const mobile = summariseMobile(runs);
  assert.deepEqual(Object.keys(mobile).sort(), ['cpuThrottlingRate', 'network', 'p75', 'profile', 'rawRuns', 'runs', 'target', 'viewport']);
  assert.equal(mobile.runs, 5);
  assert.deepEqual(mobile.rawRuns, runs);
  assert.deepEqual(mobile.p75, { fcpMs: 948, atlasBuildMs: 870 });
  assert.deepEqual(mobile.network, MOBILE.network);
  assert.equal(mobile.target, null);
});

test('the report is aerion-perf-report-v1 and mobile is null when it was not collected', () => {
  const firstVisit = { gzipBytes: 160558, rawBytes: 524532, files: 49, budgetBytes: 204800 };
  const report = buildReport({ commit: 'abc', browser: 'chromium 1', firstVisit, mobile: null });
  assert.equal(report.format, 'aerion-perf-report-v1');
  assert.equal(report.mobile, null);
  assert.deepEqual(report.firstVisit, firstVisit);
  assert.deepEqual(buildReport({ commit: null, browser: 'chromium 1', firstVisit, mobile: summariseMobile(runs) }).mobile.p75, { fcpMs: 948, atlasBuildMs: 870 });
});
