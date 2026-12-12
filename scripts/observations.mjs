#!/usr/bin/env node
// BTS T-100 International Segment adapter. Fetch, build, verify and report the
// observed-route pack. The network is only touched by `fetch`; every other
// command reads the pinned CSV cache and the committed pack.
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { validateManifest, verifySources } from './data.mjs';
import {
  COLUMNS,
  CROSSWALK_FORMAT,
  DATASET_ID,
  LOOKUP_FORMAT,
  PACK_FORMAT,
  SOURCE_URL,
  MAX_PARSE_FAILURE_RATE,
  buildIndex,
  buildPart,
  canonicalJson,
  equipmentReport,
  indexTotals,
  parseCsvRecords,
  parseDelimited,
  parseMonth,
  parseT100Csv,
  partErrors,
  previousMonths,
  sha256,
  zipText,
  assertUpstreamRevision,
} from './lib/observations.mjs';

const MANIFEST = 'data/sources/bts-t100-intl.json';
const CROSSWALK = 'data/crosswalk/bts-aircraft-types.json';
const LOOKUP_INDEX = 'data/observations/lookup/index.json';
const PACK_DIR = 'data/observations/bts-t100-intl';
const INDEX = `${PACK_DIR}/index.json`;
const RAW_DIR = 'data/observations/raw';
const LOOKUP_DIR = 'data/observations/lookup';
const CACHE_CSV = 'T_T100I_SEGMENT_ALL_CARRIER.csv';
const PAGE_URL = SOURCE_URL;

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const REQUEST_FIELDS = [
  'CARRIER',
  'CARRIER_NAME',
  'ORIGIN',
  'ORIGIN_COUNTRY',
  'DEST',
  'DEST_COUNTRY',
  'AIRCRAFT_TYPE',
  'AIRCRAFT_CONFIG',
  'CLASS',
  'DEPARTURES_PERFORMED',
  'DEPARTURES_SCHEDULED',
  'SEATS',
  'PASSENGERS',
  'DISTANCE',
  'YEAR',
  'MONTH',
];

const sha = value => createHash('sha256').update(value).digest('hex');

async function writeAtomic(path, value) {
  const next = typeof value === 'string' ? value : canonicalJson(value);
  const previous = await readFile(path, 'utf8').catch(() => null);
  if (previous === next) return false;
  await writeFile(`${path}.tmp`, next);
  await rename(`${path}.tmp`, path);
  return true;
}

// Pretty-print the part metadata but keep every observation row on one line.
// Indenting each cell would triple the pack size without improving diffs.
function serializePart(part) {
  const { rows, ...meta } = part;
  const head = JSON.stringify(meta, null, 2);
  const body = rows.map(row => `    ${JSON.stringify(row)}`).join(',\n');
  return `${head.slice(0, head.lastIndexOf('}'))},\n  "rows": [\n${body}\n  ]\n}\n`;
}

async function readJson(path, fallback = null) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return fallback;
  }
}

async function readBuffer(path) {
  try {
    return await readFile(path);
  } catch {
    return null;
  }
}

function parseArgs(argv) {
  const positional = [];
  const options = {};
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index];
    if (value.startsWith('--')) {
      const key = value.slice(2);
      if (['all', 'accept-revision', 'json', 'check', 'force'].includes(key)) options[key] = true;
      else options[key] = argv[++index];
    } else positional.push(value);
  }
  return { positional, options };
}

function hidden(html, name) {
  const match = new RegExp(`<input[^>]*name="${name}"[^>]*value="([^"]*)"`, 'i').exec(html);
  if (!match) throw new Error(`BTS page has no ${name} field; the download form changed`);
  return match[1].replace(/&amp;/g, '&');
}

function latestAvailable(html) {
  const match = /Latest Available Data:\s*([A-Z][a-z]+)\s+(\d{4})/.exec(html.replace(/<[^>]+>/g, ' '));
  if (!match) throw new Error('BTS page does not state the latest available month');
  const month = MONTHS.indexOf(match[1]) + 1;
  if (!month) throw new Error(`unknown month name ${match[1]}`);
  return `${match[2]}-${String(month).padStart(2, '0')}`;
}

async function request(url, init = {}) {
  const response = await fetch(url, {
    ...init,
    headers: {
      'user-agent': 'Aerion/1.0 (+https://github.com/HugoXK/aerion) data adapter',
      ...(init.headers || {}),
    },
    signal: AbortSignal.timeout(600000),
  });
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
  return response;
}

async function fetchMonth(month, { acceptRevision }) {
  const { year, month: monthNumber } = parseMonth(month);
  const page = await request(PAGE_URL);
  const cookies = page.headers.getSetCookie?.() || [];
  const html = await page.text();
  const latest = latestAvailable(html);
  if (month > latest) {
    throw new Error(`${month} is not published yet; BTS states latest available data is ${latest}`);
  }
  const form = new URLSearchParams();
  form.set('__VIEWSTATE', hidden(html, '__VIEWSTATE'));
  form.set('__VIEWSTATEGENERATOR', hidden(html, '__VIEWSTATEGENERATOR'));
  form.set('__EVENTVALIDATION', hidden(html, '__EVENTVALIDATION'));
  form.set('cboGeography', 'All');
  form.set('cboYear', String(year));
  form.set('cboPeriod', String(monthNumber));
  form.set('chkDownloadZip', 'on');
  form.set('btnDownload', 'Download');
  for (const field of REQUEST_FIELDS) form.set(field, 'on');
  const response = await request(PAGE_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      ...(cookies.length ? { cookie: cookies.map(value => value.split(';')[0]).join('; ') } : {}),
    },
    body: form.toString(),
  });
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.subarray(0, 2).toString() !== 'PK') {
    throw new Error(`BTS returned ${response.headers.get('content-type')} instead of a zip for ${month}`);
  }
  const csv = zipText(buffer, CACHE_CSV);
  const csvSha256 = sha(csv);
  const directory = join(RAW_DIR, month);
  await mkdir(directory, { recursive: true });
  const fetchedAt = new Date().toISOString();
  const existing = await readJson(join(PACK_DIR, `${month}.json`), null);
  assertUpstreamRevision({ month, previous: existing?.upstream?.csvSha256, next: csvSha256, accept: acceptRevision });
  await writeAtomic(join(directory, CACHE_CSV), csv);
  const rows = parseCsvRecords(csv).length;
  await writeAtomic(
    join(directory, 'meta.json'),
    {
      month,
      url: PAGE_URL,
      request: { cboYear: year, cboPeriod: monthNumber, fields: REQUEST_FIELDS },
      fetchedAt,
      bytes: { zip: buffer.length, csv: Buffer.byteLength(csv) },
      sha256: { zip: sha(buffer), csv: csvSha256 },
      rows,
    }
  );
  return { month, csvSha256, rows, fetchedAt, bytes: buffer.length };
}

function parseIndexableCsv(text) {
  const [header, ...body] = parseDelimited(text);
  if (!header) throw new Error('lookup CSV is empty');
  const names = header.map(name => name.trim());
  const codeIndex = names.indexOf('Code');
  const descriptionIndex = names.indexOf('Description');
  if (codeIndex < 0 || descriptionIndex < 0) throw new Error('lookup CSV needs Code and Description columns');
  const table = new Map();
  for (const values of body) {
    const code = String(values[codeIndex] ?? '').trim();
    if (code) table.set(code, String(values[descriptionIndex] ?? '').trim());
  }
  return table;
}

async function loadLookups() {
  const index = await readJson(LOOKUP_INDEX);
  if (!index) throw new Error(`${LOOKUP_INDEX} is missing; lookups are pinned inputs`);
  if (index.format !== LOOKUP_FORMAT) throw new Error(`${LOOKUP_INDEX} has an unexpected format`);
  const csv = new Map();
  for (const entry of index.rows) {
    const buffer = await readBuffer(entry.path);
    if (!buffer) throw new Error(`${entry.path} is missing`);
    const digest = sha(buffer);
    if (digest !== entry.sha256) throw new Error(`${entry.path} does not match ${LOOKUP_INDEX}`);
    csv.set(entry.name, parseIndexableCsv(buffer.toString('utf8')));
  }
  for (const name of ['aircraft-types', 'aircraft-config', 'service-class']) {
    if (!csv.has(name)) throw new Error(`${LOOKUP_INDEX} does not pin ${name}`);
  }
  return { index, types: csv.get('aircraft-types'), config: csv.get('aircraft-config'), serviceClass: csv.get('service-class') };
}

async function loadCrosswalk(lookups) {
  const crosswalk = await readJson(CROSSWALK);
  if (!crosswalk) throw new Error(`${CROSSWALK} is missing`);
  if (crosswalk.format !== CROSSWALK_FORMAT) throw new Error(`${CROSSWALK} has an unexpected format`);
  if (crosswalk.lookup?.path !== LOOKUP_INDEX || crosswalk.lookup?.sha256 !== sha(await readFile(LOOKUP_INDEX))) {
    throw new Error(`${CROSSWALK} is pinned to a different lookup index`);
  }
  const byCode = new Map();
  for (const row of crosswalk.rows) {
    const description = lookups.types.get(row.code);
    if (!description) throw new Error(`${CROSSWALK}: code ${row.code} is not in the pinned aircraft type lookup`);
    byCode.set(row.code, { ...row, description });
  }
  return { ...crosswalk, byCode };
}

async function fetchCommand(options, positional) {
  let months = options.month ? [parseMonth(options.month).label] : positional.slice();
  if (options.latest) {
    const html = await (await request(PAGE_URL)).text();
    months = previousMonths(latestAvailable(html), Number(options.latest));
  }
  if (!months.length) throw new Error('usage: observations.mjs fetch --month YYYY-MM | --latest N');
  for (const month of months) parseMonth(month);
  const results = [];
  for (const [index, month] of months.entries()) {
    if (index) await delay(Number(options.delay ?? 1500));
    const result = await fetchMonth(month, { acceptRevision: Boolean(options['accept-revision']) });
    results.push(result);
    console.error(`fetched ${month}: ${result.rows} reported rows (${(result.bytes / 1024).toFixed(0)} KB zip)`);
  }
  console.log(JSON.stringify({ fetched: results }, null, 2));
}

async function partFile(month) {
  return join(PACK_DIR, `${month}.json`);
}

async function buildMonth(month, { lookups, crosswalk }) {
  const csv = await readBuffer(join(RAW_DIR, month, CACHE_CSV));
  if (!csv) throw new Error(`no cached CSV for ${month}; run npm run observations:fetch -- --month ${month}`);
  const meta = await readJson(join(RAW_DIR, month, 'meta.json'));
  if (!meta) throw new Error(`no fetch metadata for ${month}`);
  const parsed = parseT100Csv(csv.toString('utf8'), { month });
  const csvSha256 = sha(csv);
  if (meta.month !== month) throw new Error(`${month}: cached fetch metadata belongs to ${meta.month}`);
  if (meta.sha256?.csv !== csvSha256) throw new Error(`${month}: cached CSV no longer matches its fetch metadata`);
  if (meta.rows !== parsed.total) throw new Error(`${month}: cached metadata says ${meta.rows} rows, CSV has ${parsed.total}`);
  if (!Number.isFinite(Date.parse(meta.fetchedAt))) throw new Error(`${month}: cached fetch metadata has no timestamp`);
  if (parsed.excluded.otherMonth > 0) {
    throw new Error(`${month}: CSV contains ${parsed.excluded.otherMonth} row(s) for another month; the download form did not filter by month`);
  }
  if (!parsed.records.length) throw new Error(`${month}: CSV has no observable segments with a U.S. endpoint`);
  if (parsed.parseFailureRate > MAX_PARSE_FAILURE_RATE) {
    throw new Error(`${month}: parse failure rate ${(parsed.parseFailureRate * 100).toFixed(2)}% exceeds the ${(MAX_PARSE_FAILURE_RATE * 100).toFixed(2)}% limit`);
  }
  const part = buildPart({ parsed, crosswalk, types: lookups.types, upstream: { csvSha256, rows: meta.rows, fetchedAt: meta.fetchedAt } });
  const changed = await writeAtomic(await partFile(month), serializePart(part));
  return { month, part, changed, parsed };
}

async function readPartFiles() {
  const names = (await readdir(PACK_DIR)).filter(name => /^\d{4}-\d{2}\.json$/.test(name)).sort();
  const parts = [];
  for (const name of names) {
    const month = name.slice(0, 7);
    const buffer = await readFile(join(PACK_DIR, name));
    const part = JSON.parse(buffer.toString('utf8'));
    parts.push({ month, path: join(PACK_DIR, name), sha256: sha(buffer), part });
  }
  return parts;
}

async function writeIndexAndManifest(lookups, crosswalk, { check }) {
  const parts = await readPartFiles();
  if (!parts.length) throw new Error('no observation parts exist');
  const months = parts.map(({ month, path, sha256, part }) => ({
    month,
    path,
    rows: part.rows.length,
    sha256,
    upstream: part.upstream,
    counts: part.counts,
    excluded: part.excluded,
  }));
  const lastSuccessAt = months.map(entry => entry.upstream.fetchedAt).sort().at(-1);
  const index = buildIndex({
    months,
    version: months.at(-1).month,
    retrievedAt: `${lastSuccessAt.slice(0, 10)}`,
    lastSuccessAt,
    lookups: { path: LOOKUP_INDEX, sha256: sha(await readFile(LOOKUP_INDEX)) },
    crosswalk: { path: CROSSWALK, sha256: sha(await readFile(CROSSWALK)), taxonomyVersion: crosswalk.taxonomy.version, taxonomySha256: crosswalk.taxonomy.sha256 },
  });
  if (check) {
    const current = await readJson(INDEX);
    if (canonicalJson(current) !== canonicalJson(index)) throw new Error(`${INDEX} is stale; run npm run observations:build -- --all`);
    const manifest = await readJson(MANIFEST);
    const digest = sha(await readFile(INDEX));
    if (manifest.contentSha256 !== digest) throw new Error(`${MANIFEST}: contentSha256 does not match ${INDEX}`);
    if (manifest.rowCount !== index.totals.rows) throw new Error(`${MANIFEST}: rowCount does not match the pack total`);
    return index;
  }
  await writeAtomic(INDEX, index);
  const manifest = await readJson(MANIFEST);
  const next = {
    ...manifest,
    version: index.version,
    latestAvailable: `${index.months.at(-1).month}-01`,
    retrievedAt: index.retrievedAt,
    lastSuccessAt,
    contentSha256: sha(await readFile(INDEX)),
    rowCount: index.totals.rows,
    parseFailureRate: Math.max(...index.months.map(entry => entry.counts.parseFailureRate || 0)),
    path: INDEX,
  };
  await writeAtomic(MANIFEST, next);
  return index;
}

async function buildCommand(options) {
  await mkdir(PACK_DIR, { recursive: true });
  const lookups = await loadLookups();
  const crosswalk = await loadCrosswalk(lookups);
  const rawMonths = (await readdir(RAW_DIR).catch(() => [])).filter(name => /^\d{4}-\d{2}$/.test(name)).sort();
  let months;
  if (options.all) months = rawMonths;
  else if (options.month) months = [parseMonth(options.month).label];
  else months = rawMonths;
  if (!months.length) throw new Error('no cached months to build; run npm run observations:fetch first');
  const changed = [];
  for (const month of months) {
    const result = await buildMonth(month, { lookups, crosswalk });
    if (result.changed) changed.push(month);
    console.error(
      `built ${month}: ${result.part.counts.rows} observations, ` +
        `${result.part.counts.mapped} mapped (${result.part.counts.rows ? ((result.part.counts.mapped / result.part.counts.rows) * 100).toFixed(1) : 0}%), ` +
        `${result.part.excluded.foreignToForeign} foreign-to-foreign and ${result.part.excluded.zeroDepartures} zero-departure rows excluded`
    );
  }
  const index = await writeIndexAndManifest(lookups, crosswalk, { check: false });
  console.log(JSON.stringify({ rebuilt: changed, months: index.months.length, rows: index.totals.rows, version: index.version }, null, 2));
}

async function loadPack() {
  const manifest = await readJson(MANIFEST);
  if (!manifest) throw new Error(`${MANIFEST} is missing`);
  const index = await readJson(INDEX);
  if (!index) throw new Error(`${INDEX} is missing`);
  const lookups = await loadLookups();
  const crosswalk = await loadCrosswalk(lookups);
  return { manifest, index, lookups, crosswalk };
}

function printErrors(errors, prefix = 'observations') {
  for (const error of errors.slice(0, 40)) console.error(`${prefix}: ${error}`);
  if (errors.length > 40) console.error(`${prefix}: ${errors.length - 40} more error(s)`);
  process.exit(1);
}

async function verifyCommand({ quiet = false } = {}) {  const errors = [];
  const { manifest, index, lookups, crosswalk } = await loadPack();
  const { manifests, errors: registryErrors } = await verifySources();
  errors.push(...registryErrors);
  const registered = manifests.find(entry => entry.id === DATASET_ID);
  if (!registered) errors.push(`${MANIFEST}: manifest is not registered`);
  errors.push(...validateManifest(manifest));
  if (manifest.path !== INDEX) errors.push(`${MANIFEST}: path must be ${INDEX}`);
  const indexBuffer = await readFile(INDEX);
  if (sha(indexBuffer) !== manifest.contentSha256) errors.push(`${MANIFEST}: contentSha256 does not match ${INDEX}`);
  if (index.totals?.rows !== manifest.rowCount) errors.push(`${MANIFEST}: rowCount does not match totals.rows`);
  if (index.format !== PACK_FORMAT) errors.push(`${INDEX}: unexpected format`);
  if (index.datasetId !== DATASET_ID) errors.push(`${INDEX}: unexpected dataset id`);
  if (!Array.isArray(index.months) || !index.months.length) {
    errors.push(`${INDEX}: months must be a non-empty array`);
    printErrors(errors);
    return { index, crosswalk, lookups };
  }
  if (index.version !== index.months.at(-1)?.month) errors.push(`${INDEX}: version is not the newest month`);
  if (manifest.version !== index.version) errors.push(`${MANIFEST}: version does not match the newest month`);
  if (manifest.latestAvailable !== `${index.months.at(-1)?.month}-01`) errors.push(`${MANIFEST}: latestAvailable does not match the newest month`);
  if (index.retrievedAt !== String(index.lastSuccessAt || '').slice(0, 10)) errors.push(`${INDEX}: retrievedAt is not the last success date`);
  if (JSON.stringify(index.columns) !== JSON.stringify(COLUMNS)) errors.push(`${INDEX}: column set changed`);
  if (index.crosswalk?.sha256 !== sha(await readFile(CROSSWALK))) errors.push(`${INDEX}: crosswalk hash is stale`);
  if (index.crosswalk?.taxonomySha256 !== crosswalk.taxonomy.sha256) errors.push(`${INDEX}: taxonomy hash does not match the crosswalk`);
  if (index.lookups?.sha256 !== sha(await readFile(LOOKUP_INDEX))) errors.push(`${INDEX}: lookup hash is stale`);
  const recomputed = indexTotals(index.months);
  for (const [key, value] of Object.entries(recomputed)) {
    if (index.totals?.[key] !== value) errors.push(`${INDEX}: totals.${key} is ${index.totals?.[key]}, months sum to ${value}`);
  }
  let previous = '';
  for (const entry of index.months || []) {
    if (!/^\d{4}-\d{2}$/.test(entry.month || '')) errors.push(`${INDEX}: invalid month ${entry.month}`);
    if (previous && entry.month <= previous) errors.push(`${INDEX}: months are not strictly increasing at ${entry.month}`);
    previous = entry.month;
    if (entry.path !== `${PACK_DIR}/${entry.month}.json`) errors.push(`${entry.month}: unexpected part path`);
    const buffer = await readBuffer(entry.path);
    if (!buffer) {
      errors.push(`${entry.month}: part file is missing`);
      continue;
    }
    if (sha(buffer) !== entry.sha256) errors.push(`${entry.month}: part hash does not match the index`);
    let part;
    try {
      part = JSON.parse(buffer.toString('utf8'));
    } catch {
      errors.push(`${entry.month}: part is not valid JSON`);
      continue;
    }
    errors.push(...partErrors({ entry, part, crosswalk }));
    for (const code of Object.keys(part.types || {})) {
      if (lookups.types.get(code) !== part.types[code]) errors.push(`${entry.month}: description for ${code} does not match the pinned lookup`);
    }
  }
  const observedCodes = new Set();
  for (const entry of index.months || []) {
    const part = await readJson(entry.path);
    for (const code of Object.keys(part?.types || {})) observedCodes.add(code);
  }
  for (const code of observedCodes) {
    const row = crosswalk.byCode.get(code);
    if (!row) errors.push(`crosswalk has no decision for observed type ${code}`);
    else if (row.description !== lookups.types.get(code)) errors.push(`crosswalk description for ${code} is stale`);
  }
  if (errors.length) {
    printErrors(errors, 'observations:verify');
  }
  if (!quiet) {
    const coverage = index.totals.rows ? ((index.totals.mapped / index.totals.rows) * 100).toFixed(1) : '0.0';
    console.log(
      `observations:verify: ${index.months.length} month(s), ${index.totals.rows} observations, ` +
        `${index.totals.mapped} mapped (${coverage}%), ${observedCodes.size} distinct BTS type codes`
    );
  }
  return { index, crosswalk, lookups };
}

async function checkCommand() {
  const { crosswalk, lookups } = await verifyCommand({ quiet: true });
  const errors = [];
  const taxonomy = await readJson('data/taxonomy.json');
  if (crosswalk.taxonomy.version !== taxonomy.version) errors.push(`${CROSSWALK}: taxonomy version ${crosswalk.taxonomy.version} is not ${taxonomy.version}`);
  if (crosswalk.taxonomy.sha256 !== sha(await readFile('data/taxonomy.json'))) errors.push(`${CROSSWALK}: taxonomy hash is stale`);
  const catalogue = new Map(taxonomy.variants.map(item => [item.code, item]));
  const seen = new Set();
  const counts = { total: 0, mapped: 0, ambiguous: 0, unclassified: 0, catalogue: 0 };
  let previousCode = '';
  for (const row of crosswalk.rows) {
    if (seen.has(row.code)) errors.push(`${CROSSWALK}: duplicate code ${row.code}`);
    if (row.code <= previousCode) errors.push(`${CROSSWALK}: codes are not strictly increasing at ${row.code}`);
    previousCode = row.code;
    seen.add(row.code);
    if (!/^\d{3}$/.test(row.code || '')) errors.push(`${CROSSWALK}: ${row.code} is not a three-digit BTS type code`);
    if (!lookups.types.has(row.code)) errors.push(`${CROSSWALK}: ${row.code} is not in the pinned lookup`);
    else if (row.description !== lookups.types.get(row.code)) errors.push(`${CROSSWALK}: description for ${row.code} is stale`);
    counts.total++;
    if (row.status === 'mapped') counts.mapped++;
    else if (row.status === 'ambiguous') counts.ambiguous++;
    else if (row.status === 'unclassified') counts.unclassified++;
    if (row.catalogue === true) counts.catalogue++;
    if (row.status === 'mapped') {
      if (!/^[A-Z0-9]{3,4}$/.test(row.icao8643 || '')) errors.push(`${CROSSWALK}: ${row.code} has an invalid ICAO designator`);
      if ((row.candidates || []).length) errors.push(`${CROSSWALK}: mapped ${row.code} must not carry candidates`);
      const variant = catalogue.get(row.icao8643);
      const expected = Boolean(variant && variant.included !== false);
      if (row.catalogue !== expected) errors.push(`${CROSSWALK}: ${row.code} catalogue flag should be ${expected}`);
    } else if (row.status === 'ambiguous') {
      const candidates = [...new Set(row.candidates || [])];
      if (candidates.length < 2) errors.push(`${CROSSWALK}: ambiguous ${row.code} needs at least two candidates`);
      if (row.icao8643) errors.push(`${CROSSWALK}: ambiguous ${row.code} must not assert a single designator`);
      if (row.catalogue !== null) errors.push(`${CROSSWALK}: ambiguous ${row.code} must not assert catalogue membership`);
      for (const candidate of candidates) {
        if (!/^[A-Z0-9]{3,4}$/.test(candidate)) errors.push(`${CROSSWALK}: ambiguous ${row.code} has an invalid candidate ${candidate}`);
      }
    } else if (row.status === 'unclassified') {
      if (!['generic_label', 'waiver', 'bundle', 'unclear_description'].includes(row.reason)) errors.push(`${CROSSWALK}: unclassified ${row.code} has an unknown reason`);
      if (row.icao8643) errors.push(`${CROSSWALK}: unclassified ${row.code} must not assert a designator`);
      if ((row.candidates || []).length) errors.push(`${CROSSWALK}: unclassified ${row.code} must not carry candidates`);
      if (row.catalogue !== null) errors.push(`${CROSSWALK}: unclassified ${row.code} must not assert catalogue membership`);
    } else {
      errors.push(`${CROSSWALK}: unknown status ${row.status} for ${row.code}`);
    }
  }
  for (const [key, value] of Object.entries(counts)) {
    if (crosswalk.counts?.[key] !== value) errors.push(`${CROSSWALK}: counts.${key} is ${crosswalk.counts?.[key]}, rows sum to ${value}`);
  }
  const index = await readJson(INDEX);
  for (const entry of index.months) {
    const part = await readJson(entry.path);
    for (const code of Object.keys(part.types || {})) {
      if (!seen.has(code)) errors.push(`${CROSSWALK}: observed type ${code} has no decision`);
    }
    const equipment = equipmentReport(
      part.rows.map(row => ({ typeCode: row[COLUMNS.indexOf('typeCode')] })),
      crosswalk
    );
    if (equipment.mapped !== entry.counts.mapped) errors.push(`${entry.month}: mapped count does not match the crosswalk`);
  }
  if (errors.length) {
    printErrors(errors, 'observations:check');
  }
  const coverage = index.totals.rows ? ((index.totals.mapped / index.totals.rows) * 100).toFixed(1) : '0.0';
  console.log(
    `observations:check: ${crosswalk.rows.length} crosswalk decisions, ${index.totals.rows} observations, ` +
      `${index.totals.mapped} mapped (${coverage}%), ${index.months.length} month(s)`
  );
}

async function reportCommand(options) {
  const { index } = await loadPack();
  const rows = index.months.map(entry => ({
    month: entry.month,
    observations: entry.rows,
    carriers: entry.counts.carriers,
    routes: entry.counts.routes,
    mapped: entry.counts.mapped,
    coverage: entry.rows ? Math.round((entry.counts.mapped / entry.rows) * 1000) / 10 : 0,
    departures: entry.counts.departuresPerformed,
    seats: entry.counts.seats,
    passengers: entry.counts.passengers,
    excludedZero: entry.excluded.zeroDepartures,
    excludedForeign: entry.excluded.foreignToForeign,
    fetchedAt: entry.upstream.fetchedAt,
    csvSha256: entry.upstream.csvSha256,
    sha256: entry.sha256,
  }));
  if (options.json) {
    console.log(JSON.stringify({ generatedAt: new Date().toISOString(), version: index.version, totals: index.totals, months: rows }, null, 2));
    return;
  }
  console.log('month    observations  carriers  routes  mapped   cov%   departures      seats   passengers  fetchedAt');
  for (const row of rows) {
    console.log(
      `${row.month}  ${String(row.observations).padStart(12)}  ${String(row.carriers).padStart(8)}  ${String(row.routes).padStart(6)}  ` +
        `${String(row.mapped).padStart(6)}  ${String(row.coverage).padStart(4)}  ${String(row.departures).padStart(10)}  ` +
        `${String(row.seats).padStart(10)}  ${String(row.passengers).padStart(10)}  ${row.fetchedAt}`
    );
  }
  console.log(
    `total    ${String(index.totals.rows).padStart(12)}  ${''.padStart(8)}  ${''.padStart(6)}  ${String(index.totals.mapped).padStart(6)}  ` +
      `${String(index.totals.rows ? ((index.totals.mapped / index.totals.rows) * 100).toFixed(1) : '0.0').padStart(4)}`
  );
}

async function main() {
  const command = process.argv[2];
  const { positional, options } = parseArgs(process.argv.slice(3));
  if (command === 'fetch') return fetchCommand(options, positional);
  if (command === 'build') return buildCommand(options);
  if (command === 'verify') return verifyCommand();
  if (command === 'check') return checkCommand();
  if (command === 'report') return reportCommand(options);
  console.error('usage: observations.mjs <fetch|build|verify|check|report>');
  process.exit(2);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(error => {
    console.error('observations: ' + error.message);
    process.exit(1);
  });
}
