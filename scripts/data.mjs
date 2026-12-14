#!/usr/bin/env node
// Data source registry: manifests, checksum verification, attribution and
// freshness. This script never fetches; it only checks what is on disk.
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildCoverage, CAPABILITIES, cadenceDays } from './lib/coverage.mjs';
import { parseAirportsCsv, diffAirports } from './lib/airports-csv.mjs';

const SOURCES = 'data/sources';
const ATTRIBUTION = 'ATTRIBUTION.md';
const ASSETS = 'assets';
const REQUIRED = [
  'id', 'version', 'sourceUrl', 'licence', 'licenceUrl', 'attribution', 'granularity',
  'anchor', 'semantics', 'latestAvailable', 'retrievedAt', 'contentSha256', 'rowCount',
  'parseFailureRate', 'lastSuccessAt', 'refreshCadence', 'redistribution', 'path', 'adapter',
];
const HEX64 = /^[0-9a-f]{64}$/;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');

async function listFiles(dir, prefix = '') {
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...await listFiles(join(dir, entry.name), relative));
    else files.push(relative);
  }
  return files;
}

export async function loadManifests(directory = SOURCES) {
  const files = (await readdir(directory)).filter(name => name.endsWith('.json')).sort();
  const manifests = [];
  for (const file of files) {
    const path = join(directory, file);
    const manifest = JSON.parse(await readFile(path, 'utf8'));
    manifests.push({ ...manifest, manifestPath: path });
  }
  return manifests;
}

export function validateManifest(manifest) {
  const errors = [];
  for (const field of REQUIRED) {
    if (manifest[field] === undefined || manifest[field] === null || manifest[field] === '') errors.push(`${manifest.id || manifest.manifestPath}: missing ${field}`);
  }
  if (manifest.id && !/^[a-z0-9][a-z0-9-]*$/.test(manifest.id)) errors.push(`${manifest.id}: id must be kebab-case`);
  if (manifest.sourceUrl && !/^https?:\/\//.test(manifest.sourceUrl)) errors.push(`${manifest.id}: sourceUrl must be http(s)`);
  if (manifest.licence && typeof manifest.licence !== 'string') errors.push(`${manifest.id}: licence must be text`);
  if (manifest.attribution && typeof manifest.attribution !== 'string') errors.push(`${manifest.id}: attribution must be text`);
  if (manifest.contentSha256 && !HEX64.test(manifest.contentSha256)) errors.push(`${manifest.id}: contentSha256 must be 64 hex characters`);
  if (manifest.rowCount !== undefined && (!Number.isSafeInteger(manifest.rowCount) || manifest.rowCount < 1)) errors.push(`${manifest.id}: rowCount must be a positive integer`);
  if (manifest.parseFailureRate !== undefined && (typeof manifest.parseFailureRate !== 'number' || manifest.parseFailureRate < 0 || manifest.parseFailureRate > 1)) errors.push(`${manifest.id}: parseFailureRate must be between 0 and 1`);
  for (const field of ['latestAvailable', 'retrievedAt']) {
    if (manifest[field] && !ISO_DAY.test(manifest[field])) errors.push(`${manifest.id}: ${field} must be YYYY-MM-DD`);
  }
  if (manifest.lastSuccessAt && Number.isNaN(Date.parse(manifest.lastSuccessAt))) errors.push(`${manifest.id}: lastSuccessAt is not a timestamp`);
  if (manifest.refreshCadence && cadenceDays(manifest.refreshCadence) === null) errors.push(`${manifest.id}: unknown refreshCadence`);
  if (manifest.redistribution && !['allowed', 'restricted'].includes(manifest.redistribution)) errors.push(`${manifest.id}: redistribution must be allowed or restricted`);
  for (const entry of manifest.coverage || []) {
    if (!entry.region || typeof entry.region !== 'string') errors.push(`${manifest.id}: coverage entry needs a region`);
    for (const item of entry.capabilities || []) {
      const capability = typeof item === 'string' ? item : item.capability;
      const status = typeof item === 'string' ? 'covered' : item.status;
      if (!CAPABILITIES.includes(capability)) errors.push(`${manifest.id}: unknown capability ${capability}`);
      if (!['covered', 'unknown'].includes(status)) errors.push(`${manifest.id}: invalid coverage status ${status}`);
    }
  }
  return errors;
}

// A dataset file is a JSON array, an object with a `rows` array, or a
// partitioned index whose `totals.rows` is the record count. Manifests always
// describe the aggregate, so the index and every partition are checked together.
function recordCount(parsed) {
  if (Array.isArray(parsed)) return parsed.length;
  if (parsed && Array.isArray(parsed.rows)) return parsed.rows.length;
  if (parsed && parsed.totals && Number.isSafeInteger(parsed.totals.rows)) return parsed.totals.rows;
  return null;
}

export async function verifySources(directory = SOURCES) {
  const manifests = await loadManifests(directory);
  const errors = [];
  const ids = new Set();
  for (const manifest of manifests) {
    errors.push(...validateManifest(manifest));
    if (ids.has(manifest.id)) errors.push(`${manifest.id}: duplicate id`);
    ids.add(manifest.id);
    let buffer;
    try {
      buffer = await readFile(manifest.path);
    } catch {
      errors.push(`${manifest.id}: dataset file ${manifest.path} is missing`);
      continue;
    }
    const digest = sha256(buffer);
    if (digest !== manifest.contentSha256) errors.push(`${manifest.id}: checksum mismatch (manifest ${manifest.contentSha256.slice(0, 12)}…, file ${digest.slice(0, 12)}…)`);
    try {
      const parsed = JSON.parse(buffer.toString('utf8'));
      const count = recordCount(parsed);
      if (count !== null && count !== manifest.rowCount) errors.push(`${manifest.id}: rowCount ${manifest.rowCount} does not match ${count} rows`);
    } catch {
      errors.push(`${manifest.id}: dataset is not valid JSON`);
    }
  }
  return { manifests, errors };
}

/**
 * The shipped asset pack. Every mark and profile must carry its source, its
 * attribution and its licence note, every file it names must exist with the
 * recorded checksum, and the directory must not contain a file the manifest
 * does not list: an unlisted file is an asset nobody can attribute.
 */
export async function verifyAssetPack(directory = ASSETS) {
  const errors = [];
  let manifest;
  let checksums = null;
  try {
    manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'));
  } catch {
    return { manifest: null, checksums: null, errors: [`${directory}/manifest.json is missing or unreadable`] };
  }
  try {
    checksums = JSON.parse(await readFile(join(directory, 'manifest.sha256.json'), 'utf8'));
  } catch {
    errors.push(`${directory}/manifest.sha256.json is missing`);
  }
  if (manifest.format !== 'aerion-asset-pack-v1') errors.push('asset pack: unexpected format');
  if (!manifest.policy) errors.push('asset pack: missing policy');
  const sources = new Set((manifest.sources || []).map(source => source.id));
  const listed = new Map();
  for (const [key, entry] of Object.entries(manifest.assets || {})) {
    if (!entry || !entry.attribution || !entry.licence || !entry.source) {
      errors.push(`${key}: missing attribution, licence or source`);
      continue;
    }
    if (!sources.has(entry.source)) errors.push(`${key}: unknown source ${entry.source}`);
    const paths = entry.kind === 'aircraft' ? [entry.src] : Object.values(entry.variants || {}).map(variant => variant?.src);
    if (!paths.length || paths.some(path => !path)) {
      errors.push(`${key}: no file`);
      continue;
    }
    for (const path of paths) {
      if (listed.has(path)) errors.push(`${key}: ${path} is claimed twice`);
      listed.set(path, key);
    }
  }
  for (const [path, key] of listed) {
    let buffer;
    try {
      buffer = await readFile(path);
    } catch {
      errors.push(`${key}: ${path} is missing`);
      continue;
    }
    const record = checksums?.files?.[path];
    if (!record) errors.push(`${key}: ${path} has no checksum`);
    else if (record.sha256 !== sha256(buffer) || record.bytes !== buffer.length) errors.push(`${key}: ${path} does not match its checksum`);
  }
  let onDisk = [];
  try {
    onDisk = await listFiles(directory);
  } catch {
    errors.push(`${directory} is missing`);
  }
  for (const relative of onDisk) {
    if (relative === 'manifest.json' || relative === 'manifest.sha256.json') continue;
    const path = `${directory}/${relative}`;
    if (!listed.has(path)) errors.push(`asset pack: ${path} is not listed in the manifest`);
  }
  return { manifest, checksums, errors };
}

export function freshness(manifests, now = new Date()) {
  return manifests.map(manifest => {
    const days = cadenceDays(manifest.refreshCadence);
    const last = new Date(manifest.lastSuccessAt);
    const ageDays = Math.max(0, Math.floor((now - last) / 86400000));
    return {
      id: manifest.id,
      lastSuccessAt: manifest.lastSuccessAt,
      refreshCadence: manifest.refreshCadence,
      ageDays,
      stale: days !== null && ageDays > days,
      parseFailureRate: manifest.parseFailureRate,
    };
  });
}

export function assetCredits(manifest) {
  const count = Object.keys(manifest.assets || {}).length;
  const lines = ['', '## Asset credits', '', manifest.policy, ''];
  lines.push('| Source | Version | Licence | Upstream | Note |', '|---|---|---|---|---|');
  for (const source of manifest.sources || []) {
    lines.push(`| ${source.name} | ${source.version} | ${source.licence} | ${source.url || '—'} | ${source.note || ''} |`);
  }
  lines.push(
    '',
    `The pack carries ${count} assets and was generated on ${manifest.generated}. Per-asset provenance is in \`assets/manifest.json\`; the checksums are in \`assets/manifest.sha256.json\`.`,
    '',
    'A mark owner can ask for a mark to be removed by opening an issue at https://github.com/HugoXK/aerion/issues with the airline or aircraft code. The next pack build drops it, and an entity without a mark is still listed and still collectable.',
  );
  return lines;
}

export function attributionMarkdown(manifests, pack = null) {
  const lines = [
    '# Attribution',
    '',
    'Generated by `npm run data:attribution` from `data/sources/*.json` and `assets/manifest.json`. Do not edit by hand.',
    '',
    '| Dataset | Attribution | Licence | Source | Retrieved | Redistribution |',
    '|---|---|---|---|---|---|',
  ];
  for (const manifest of [...manifests].sort((a, b) => a.id.localeCompare(b.id))) {
    lines.push(`| ${manifest.id} | ${manifest.attribution} | [${manifest.licence}](${manifest.licenceUrl}) | ${manifest.sourceUrl} | ${manifest.retrievedAt} | ${manifest.redistribution} |`);
  }
  const notices = manifests.flatMap(manifest => (manifest.notices || []).map(notice => `- **${manifest.id}**: ${notice}`));
  if (notices.length) lines.push('', '## Dataset notices', '', ...notices);
  if (pack?.manifest) lines.push(...assetCredits(pack.manifest));
  lines.push('');
  return lines.join('\n');
}

function parseArgs(argv) {
  const positional = [];
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i];
    if (value.startsWith('--')) {
      const key = value.slice(2);
      if (['allow-large-removal', 'check', 'json', 'quiet'].includes(key)) options[key] = true;
      else options[key] = argv[++i];
    } else positional.push(value);
  }
  return { positional, options };
}

async function main() {
  const command = process.argv[2];
  const { positional, options } = parseArgs(process.argv.slice(3));
  if (command === 'verify') {
    const { manifests, errors } = await verifySources();
    const pack = await verifyAssetPack();
    errors.push(...pack.errors);
    if (errors.length) {
      for (const error of errors) console.error('data:verify: ' + error);
      process.exit(1);
    }
    console.log(`data:verify: ${manifests.length} source(s) OK · asset pack ${Object.keys(pack.manifest.assets).length} assets OK`);
    return;
  }
  if (command === 'attribution') {
    const { manifests, errors } = await verifySources();
    const pack = await verifyAssetPack();
    errors.push(...pack.errors);
    if (errors.length) {
      for (const error of errors) console.error('data:attribution: ' + error);
      process.exit(1);
    }
    const markdown = attributionMarkdown(manifests, pack);
    if (options.check) {
      let current = '';
      try {
        current = await readFile(ATTRIBUTION, 'utf8');
      } catch {}
      if (current !== markdown) {
        console.error(`data:attribution: ${ATTRIBUTION} is stale; run npm run data:attribution`);
        process.exit(1);
      }
      console.log(`data:attribution: ${ATTRIBUTION} matches ${manifests.length} source(s)`);
      return;
    }
    await writeFile(ATTRIBUTION, markdown);
    console.log(`data:attribution: wrote ${ATTRIBUTION} from ${manifests.length} source(s)`);
    return;
  }
  if (command === 'report') {
    const { manifests } = await verifySources();
    const rows = freshness(manifests, options.now ? new Date(options.now) : new Date());
    if (options.json) console.log(JSON.stringify({ generatedAt: new Date().toISOString(), sources: rows }, null, 2));
    else {
      console.log('source              lastSuccessAt              cadence    age(d)  stale');
      for (const row of rows) console.log(`${row.id.padEnd(19)} ${row.lastSuccessAt.padEnd(26)} ${row.refreshCadence.padEnd(10)} ${String(row.ageDays).padStart(6)}  ${row.stale ? 'STALE' : 'ok'}`);
    }
    if (options.check && rows.some(row => row.stale || row.parseFailureRate > 0.05)) {
      console.error('data:report: stale dataset or parse failure rate above 5%');
      process.exit(1);
    }
    return;
  }
  if (command === 'coverage') {
    const { manifests } = await verifySources();
    const coverage = buildCoverage(manifests, options.now ? new Date(options.now).toISOString() : new Date().toISOString());
    if (options.out) await writeFile(options.out, JSON.stringify(coverage, null, 2) + '\n');
    console.log(JSON.stringify(coverage, null, 2));
    return;
  }
  if (command === 'diff') {
    const [oldFile, newFile] = positional;
    if (!oldFile || !newFile) throw Error('usage: data.mjs diff <old.csv> <new.csv> [--ledger archive.json] [--allow-large-removal] [--out report.json]');
    const oldRows = parseAirportsCsv(oldFile);
    const newRows = parseAirportsCsv(newFile);
    const ledger = options.ledger ? JSON.parse(await readFile(options.ledger, 'utf8')).flights || [] : [];
    const report = diffAirports(oldRows, newRows, { ledger });
    if (options.out) await writeFile(options.out, JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify(report, null, 2));
    if (report.removalRatio > 10 && !options['allow-large-removal']) {
      console.error(`data:diff: removed ${report.removalRatio}% of airports; re-run with --allow-large-removal after review`);
      process.exit(1);
    }
    return;
  }
  console.error('usage: data.mjs <verify|attribution|report|coverage|diff>');
  process.exit(2);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(error => {
    console.error('data: ' + error.message);
    process.exit(1);
  });
}
