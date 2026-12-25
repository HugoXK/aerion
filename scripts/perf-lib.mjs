// The pure parts of the performance gate: its options, the mobile profile,
// the nearest-rank percentile and the report shape. scripts/perf.mjs runs the
// browser and calls these; nothing here starts a process or opens a connection.

export const REPORT_FORMAT = 'aerion-perf-report-v1';
export const DEFAULT_REPORT = '.aerion/metrics/perf-report.json';
export const OPTIONS = ['--out', '--mobile'];

// Slow 4G in decimal units: 1 Mbps is 1,000,000 bit/s and 1 kbps is 1,000
// bit/s. The browser takes a throughput in bytes per second, so each rate is
// handed over as bit/s ÷ 8: 1.6 Mbps is 200,000 bytes/s and 750 kbps is
// 93,750 bytes/s.
export const MOBILE = Object.freeze({
  runs: 5,
  profile: 'cold-mobile',
  viewport: '390x800',
  cpuThrottlingRate: 4,
  network: Object.freeze({ name: 'Slow 4G', downloadMbps: 1.6, uploadKbps: 750, latencyMs: 150 }),
  downloadBytesPerSecond: 1.6e6 / 8,
  uploadBytesPerSecond: 750e3 / 8
});

// `--out [path]` names the report file and falls back to the default path;
// `--mobile` asks for the mobile profile. Anything else is refused, so a
// misspelt option never leaves a stale report behind.
export function parseOptions(argv) {
  const args = Array.from(argv, String);
  const outIndex = args.indexOf('--out');
  const valueIndex = outIndex === -1 ? -1 : outIndex + 1;
  const hasValue = valueIndex > 0 && valueIndex < args.length && !args[valueIndex].startsWith('--');
  const unknown = args.filter((arg, index) => !(OPTIONS.includes(arg) || (hasValue && index === valueIndex)));
  if (unknown.length) throw new Error(`perf: unknown option ${unknown.join(' ')}`);
  return {
    outPath: outIndex === -1 ? null : hasValue ? args[valueIndex] : DEFAULT_REPORT,
    mobile: args.includes('--mobile')
  };
}

// Nearest-rank percentile: of five sorted values the p75 is the fourth. One
// missing value leaves the percentile unset rather than dropping that run
// from the count.
export function nearestRank(values, share) {
  if (!values.length || values.some(value => value == null)) return null;
  return values.slice().sort((a, b) => a - b)[Math.ceil(share * values.length) - 1];
}

// The `mobile` block of the report: the profile, the raw runs and their p75.
// There is no target, so `target` stays null until the Owner sets one.
export function summariseMobile(samples) {
  const p75 = key => nearestRank(samples.map(sample => sample[key]), 0.75);
  return {
    runs: samples.length,
    profile: MOBILE.profile,
    viewport: MOBILE.viewport,
    cpuThrottlingRate: MOBILE.cpuThrottlingRate,
    network: { ...MOBILE.network },
    rawRuns: samples.map(sample => ({ fcpMs: sample.fcpMs ?? null, atlasBuildMs: sample.atlasBuildMs ?? null })),
    p75: { fcpMs: p75('fcpMs'), atlasBuildMs: p75('atlasBuildMs') },
    target: null
  };
}

// `mobile` is null when the profile was not collected: the mobile metric is
// then unmeasured, never a number.
export function buildReport({ commit, browser, firstVisit, mobile }) {
  return { format: REPORT_FORMAT, commit, browser, firstVisit, mobile };
}
