import { readFile, writeFile, rename } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { parseAirportsCsv, planAirportsUpdate, mergeRetired } from './lib/airports-csv.mjs';

const DATA = 'data/airports.json';
const RETIRED = 'data/airports.retired.json';
const METADATA = 'data/airports.metadata.json';
const MANIFEST = 'data/sources/ourairports.json';

const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');
const writeJson = async (path, value) => {
  await writeFile(path + '.tmp', JSON.stringify(value, null, 2) + '\n');
  await rename(path + '.tmp', path);
};
const readJson = async (path, fallback) => {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return fallback;
  }
};

function parseArgs(argv) {
  const options = { ledger: null, allowLargeRemoval: false, dryRun: false, restoreRetired: false };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i];
    if (value === '--allow-large-removal') options.allowLargeRemoval = true;
    else if (value === '--dry-run') options.dryRun = true;
    else if (value === '--restore-retired') options.restoreRetired = true;
    else if (value === '--ledger') options.ledger = argv[++i];
    else if (!value.startsWith('--')) positional.push(value);
  }
  return { positional, options };
}

async function updateProvenance(rows, upstreamSha, report) {
  const now = new Date().toISOString();
  const contentSha256 = sha256(await readFile(DATA));
  const day = now.slice(0, 10);
  const version = day.replace(/-/g, '.');
  const metadata = await readJson(METADATA, {});
  await writeJson(METADATA, {
    ...metadata,
    source: metadata.source || 'https://davidmegginson.github.io/ourairports-data/airports.csv',
    terms: metadata.terms || 'https://ourairports.com/data/',
    license: metadata.license || 'Public domain',
    retrieved: day,
    upstreamSha256: upstreamSha,
    datasetId: 'ourairports',
    datasetVersion: version,
    contentSha256,
    records: rows.length,
    transform: 'IATA code present, uppercase ASCII 3-letter, airport not closed, coordinates in range, first occurrence per code; ICAO and municipality retained where available.',
    diff: { added: report.added, removed: report.removed, changed: report.changed, removedReferencedByLedger: report.removedReferencedByLedger },
  });
  const manifest = await readJson(MANIFEST, null);
  if (manifest) {
    await writeJson(MANIFEST, {
      ...manifest,
      version: version,
      latestAvailable: day,
      retrievedAt: day,
      lastSuccessAt: now,
      contentSha256,
      rowCount: rows.length,
    });
  }
}

async function restoreRetired() {
  const rows = await readJson(DATA, []);
  const retired = await readJson(RETIRED, []);
  if (!retired.length) {
    console.log('No retired airports to restore.');
    return;
  }
  const merged = mergeRetired(rows, retired);
  const added = merged.length - rows.length;
  await writeJson(DATA, merged);
  await writeJson(RETIRED, []);
  await updateProvenance(merged, undefined, { added, removed: 0, changed: 0, removedReferencedByLedger: [] });
  console.log(`Restored ${added} retired airport(s) into ${DATA}.`);
}

async function main() {
  const { positional, options } = parseArgs(process.argv.slice(2));
  if (options.restoreRetired) return restoreRetired();
  const file = positional[0];
  if (!file) {
    console.error('usage: node scripts/airports.mjs <airports.csv> [--ledger archive.json] [--allow-large-removal] [--dry-run]');
    console.error('       node scripts/airports.mjs --restore-retired');
    process.exit(2);
  }
  const ledger = options.ledger ? (await readJson(options.ledger, {})).flights || [] : [];
  const oldRows = await readJson(DATA, []);
  const rows = parseAirportsCsv(file);
  const plan = planAirportsUpdate(oldRows, rows, { ledger, allowLargeRemoval: options.allowLargeRemoval });
  const report = plan.report;
  console.log(JSON.stringify({
    added: report.added,
    removed: report.removed,
    changed: report.changed,
    removalRatio: report.removalRatio,
    removedReferencedByLedger: report.removedReferencedByLedger,
    coverage: report.coverage,
  }, null, 2));
  if (!plan.ok) {
    console.error('airports: removal above 10%; re-run with --allow-large-removal after reviewing the report.');
    process.exit(1);
  }
  if (plan.noop) {
    console.log('airports: no changes; snapshot left untouched.');
    return;
  }
  if (options.dryRun) {
    console.log('airports: dry run; nothing written.');
    return;
  }
  if (plan.retained.length) {
    const retired = await readJson(RETIRED, []);
    const byCode = new Map(retired.map(entry => [Array.isArray(entry) ? entry[0] : entry.code, entry]));
    for (const entry of plan.retained) byCode.set(entry.code, entry);
    await writeJson(RETIRED, [...byCode.values()].sort((a, b) => (a.code || a[0]).localeCompare(b.code || b[0])));
    console.error(`airports: retained ${plan.retained.length} removed code(s) referenced by the ledger in ${RETIRED}.`);
    console.error('airports: run `npm run airports:restore` to merge them back after review.');
  }
  await writeJson(DATA, rows);
  await updateProvenance(rows, sha256(await readFile(file)), report);
  console.log(`airports: wrote ${rows.length} rows to ${DATA}.`);
}

main().catch(error => {
  console.error('airports: ' + error.message);
  process.exit(1);
});
