#!/usr/bin/env node
// Pinned Wikidata entity pack and equipment crosswalk.
//
//   npm run entities:fetch    one explicit network call per pinned query
//   npm run entities:build    rebuild every generated file from the cached result
//   npm run entities:check    fail when a generated file or hash drifts
//   npm run entities:verify   check query and cached-result hashes only
//   npm run entities:report   resolution report for a ledger or BTS extract
//
// The app never calls SPARQL at request time. The cached JSON in
// data/entities/raw is the reproducibility boundary; its hash is pinned in
// data/sources/wikidata.json.
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  buildAircraftPack,
  buildAirlinePack,
  buildAirportPack,
  buildEntityIndex,
  buildEquipmentCrosswalk,
  buildEquipmentIndex,
  canonicalJson,
  mergeAircraftVariants,
  entityResolutionReport,
  equipmentReport,
  provenanceErrors,
  sha256,
} from './lib/entities.mjs';

const ENDPOINT = 'https://qlever.dev/api/wikidata';
const SOURCE_MANIFEST = 'data/sources/wikidata.json';
const CROSSWALK_MANIFEST = 'data/sources/equipment-crosswalk.json';
const TAXONOMY = 'data/taxonomy.json';
const QUERY_DIR = 'data/entities/query';
const RAW_DIR = 'data/entities/raw';
const metaPath = name => `${RAW_DIR}/${name}.meta.json`;

const QUERIES = [
  { name: 'airlines', builder: 'airlines' },
  { name: 'airline-aliases', builder: 'airlines' },
  { name: 'aircraft', builder: 'aircraft' },
  { name: 'aircraft-variants', builder: 'aircraft' },
  { name: 'aircraft-variant-aliases', builder: 'aircraft' },
  { name: 'aircraft-aliases', builder: 'aircraft' },
  { name: 'airports', builder: 'airports' },
  { name: 'airport-aliases', builder: 'airports' },
];

const OUTPUTS = {
  airlines: 'data/entities/airlines.json',
  aircraft: 'data/entities/aircraft.json',
  airports: 'data/entities/airports.json',
  index: 'data/entities/index.json',
  crosswalk: 'data/crosswalk/equipment.json',
};

async function readJson(path, fallback = null) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    if (fallback !== null) return fallback;
    throw new Error(`${path} is missing; run npm run entities:build`);
  }
}

async function readText(path) {
  return readFile(path, 'utf8');
}

async function readOptionalJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
}

// Write through a temporary file so a crash never leaves a half-written cache,
// generated pack or manifest that the next build would treat as authoritative.
async function writeAtomic(path, text) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, text);
  await rename(temporary, path);
}

function stableKey(value) {
  return JSON.stringify(value, Object.keys(value).sort());
}

function canonicalBindings(bindings) {
  return [...bindings].sort((a, b) => {
    const left = stableKey(a);
    const right = stableKey(b);
    return left < right ? -1 : left > right ? 1 : 0;
  });
}

function retryDelayMs(attempt, seconds) {
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000 + 3000, 900000);
  return Math.min(15000 * attempt, 120000);
}

function retrySeconds(text) {
  const match = /retry in (\d+)\s*s/i.exec(String(text || ''));
  return match ? Number(match[1]) : null;
}

async function fetchQuery(query, { timeout = 240000 } = {}) {
  const text = await readText(`${QUERY_DIR}/${query}.rq`);
  for (let attempt = 1; attempt <= 20; attempt++) {
    let response;
    try {
      response = await fetch(ENDPOINT, {
        method: 'POST',
        headers: {
          Accept: 'application/sparql-results+json',
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
          'User-Agent': 'AerionDataBot/0.1 (+https://github.com/HugoXK/aerion)',
        },
        body: new URLSearchParams({ query: text }),
        signal: AbortSignal.timeout(timeout),
      });
    } catch (error) {
      if (attempt >= 20) throw error;
      const wait = retryDelayMs(attempt, null);
      console.log(`entities:fetch ${query}: ${error.name || 'network error'}, retrying in ${Math.round(wait / 1000)}s`);
      await new Promise(resolve => setTimeout(resolve, wait));
      continue;
    }
    if (response.ok) {
      let parsed;
      try {
        parsed = await response.json();
      } catch (error) {
        if (attempt >= 20) throw new Error(`${query}: response is not valid JSON (${error.message})`);
        const wait = retryDelayMs(attempt, null);
        console.log(`entities:fetch ${query}: invalid JSON, retrying in ${Math.round(wait / 1000)}s`);
        await new Promise(resolve => setTimeout(resolve, wait));
        continue;
      }
      if (parsed.exception) {
        const detail = String(parsed.exception);
        const seconds = retrySeconds(detail);
        if (attempt < 20 && (seconds !== null || /budget|timed out|timeout|429|unavailable/i.test(detail))) {
          const wait = retryDelayMs(attempt, seconds);
          console.log(`entities:fetch ${query}: ${detail.slice(0, 80)}, retrying in ${Math.round(wait / 1000)}s`);
          await new Promise(resolve => setTimeout(resolve, wait));
          continue;
        }
        throw new Error(`${query}: ${detail}`);
      }
      return {
        head: { vars: parsed.head?.vars || [] },
        results: { bindings: canonicalBindings(parsed.results?.bindings || []) },
      };
    }
    const detail = await response.text();
    const headerRetry = Number(response.headers.get('retry-after'));
    const seconds = retrySeconds(detail) ?? (Number.isFinite(headerRetry) ? headerRetry : null);
    const retriable = response.status === 429 || response.status >= 500 || seconds !== null;
    if (attempt < 20 && retriable) {
      const wait = retryDelayMs(attempt, seconds);
      console.log(`entities:fetch ${query}: HTTP ${response.status}, retrying in ${Math.round(wait / 1000)}s`);
      await new Promise(resolve => setTimeout(resolve, wait));
      continue;
    }
    throw new Error(`${query}: HTTP ${response.status} ${detail.slice(0, 300)}`);
  }
  throw new Error(`${query}: retries exhausted`);
}

async function fetchAll({ only = null } = {}) {
  if (only && !QUERIES.some(query => query.name === only)) {
    throw new Error(`unknown query ${only}; expected one of ${QUERIES.map(query => query.name).join(', ')}`);
  }
  await mkdir(RAW_DIR, { recursive: true });
  const results = [];
  let previous = false;
  for (const query of QUERIES) {
    if (only && query.name !== only) continue;
    // QLever publishes a 30s/60s client budget. A short pause between pinned
    // queries keeps a full refresh well inside it instead of relying on 429s.
    if (previous) await new Promise(resolve => setTimeout(resolve, 2500));
    previous = true;
    const path = `${RAW_DIR}/${query.name}.json`;
    const queryPath = `${QUERY_DIR}/${query.name}.rq`;
    const queryText = await readText(queryPath);
    const payload = await fetchQuery(query.name);
    if (!payload.results.bindings.length) throw new Error(`${query.name}: pinned query returned no rows; refusing to overwrite the cache`);
    const text = JSON.stringify(payload);
    const fetchedAt = new Date().toISOString();
    const meta = {
      name: query.name,
      endpoint: ENDPOINT,
      queryPath,
      querySha256: sha256(queryText),
      fetchedAt,
      rows: payload.results.bindings.length,
      bytes: Buffer.byteLength(text),
      sha256: sha256(text),
    };
    await writeAtomic(path, text);
    await writeAtomic(metaPath(query.name), canonicalJson(meta));
    results.push({ name: query.name, path, rows: meta.rows, bytes: meta.bytes, sha256: meta.sha256, fetchedAt });
    console.log(`entities:fetch ${query.name}: ${meta.rows} rows, ${(meta.bytes / 1024).toFixed(1)} KB`);
  }
  return results;
}

async function loadInputs() {
  const manifest = await readJson(SOURCE_MANIFEST);
  const taxonomy = await readJson(TAXONOMY);
  const raw = {};
  for (const query of QUERIES) raw[query.name] = await readJson(`${RAW_DIR}/${query.name}.json`);
  return { manifest, taxonomy, raw };
}

function buildFromInputs({ manifest, taxonomy, raw }) {
  const airlines = buildAirlinePack(raw.airlines.results.bindings, raw['airline-aliases'].results.bindings);
  const variants = mergeAircraftVariants(raw.aircraft.results.bindings, [
    ...raw['aircraft-variants'].results.bindings,
    ...raw['aircraft-variant-aliases'].results.bindings,
  ]);
  const aircraft = buildAircraftPack(
    variants.bindings,
    [...raw['aircraft-aliases'].results.bindings, ...variants.aliases],
  );
  const airports = buildAirportPack(raw.airports.results.bindings, raw['airport-aliases'].results.bindings);
  const crosswalk = buildEquipmentCrosswalk(taxonomy, aircraft);
  crosswalk.version = manifest.version;
  const queries = QUERIES.map(query => ({
    name: query.name,
    path: `${QUERY_DIR}/${query.name}.rq`,
    sha256: null,
  }));
  return {
    packs: { airlines, aircraft, airports },
    crosswalk,
    queries,
    files: {
      airlines: canonicalJson(airlines),
      aircraft: canonicalJson(aircraft),
      airports: canonicalJson(airports),
      crosswalk: canonicalJson(crosswalk),
    },
  };
}

async function withHashes(built, manifest) {
  const files = { ...built.files };
  const queries = [];
  const results = [];
  for (const query of built.queries) {
    const text = await readText(query.path);
    const path = `${RAW_DIR}/${query.name}.json`;
    const rawText = await readText(path);
    const meta = await readOptionalJson(metaPath(query.name));
    const errors = provenanceErrors({ queryText: text, rawText, meta });
    if (errors.length) throw new Error(`${query.name}: ${errors.join('; ')}`);
    queries.push({ ...query, sha256: meta.querySha256 });
    results.push({ name: query.name, path, rows: meta.rows, sha256: meta.sha256, fetchedAt: meta.fetchedAt });
  }
  // The dataset date and success stamp are derived from the fetch metadata, not
  // typed by hand. A partial refresh therefore reports the newest evidence and
  // a stale cache cannot inherit a future date from an edited manifest.
  const lastSuccessAt = results.map(result => result.fetchedAt).sort().at(-1) || manifest.lastSuccessAt;
  const retrievedAt = String(lastSuccessAt).slice(0, 10);
  const index = buildEntityIndex({
    version: manifest.version,
    source: manifest.id,
    sourceUrl: manifest.sourceUrl,
    licence: manifest.licence,
    licenceUrl: manifest.licenceUrl,
    attribution: manifest.attribution,
    retrievedAt,
    packs: built.packs,
    queries,
    results,
    crosswalk: built.crosswalk,
  });
  files.index = canonicalJson(index);
  return { files, index, queries, results, retrievedAt, lastSuccessAt };
}

async function build({ write = true } = {}) {
  const { manifest, taxonomy, raw } = await loadInputs();
  const built = buildFromInputs({ manifest, taxonomy, raw });
  const { files, index, queries, results, retrievedAt, lastSuccessAt } = await withHashes(built, manifest);

  const nextManifest = {
    ...manifest,
    path: OUTPUTS.index,
    retrievedAt,
    lastSuccessAt,
    contentSha256: sha256(files.index),
    rowCount: index.counts.total,
    queries,
    results,
    crosswalk: index.crosswalk,
  };
  const nextCrosswalkManifest = {
    ...(await readJson(CROSSWALK_MANIFEST)),
    path: OUTPUTS.crosswalk,
    contentSha256: sha256(files.crosswalk),
    rowCount: built.crosswalk.rows.length,
    version: manifest.version,
    latestAvailable: manifest.latestAvailable,
    retrievedAt,
    lastSuccessAt,
  };

  if (!write) {
    const checks = [];
    for (const [key, path] of Object.entries(OUTPUTS)) {
      let current = null;
      try {
        current = await readText(path);
      } catch {}
      if (current !== files[key]) checks.push(`${path} is stale`);
    }
    const currentManifest = await readJson(SOURCE_MANIFEST);
    for (const [key, value] of Object.entries({
      contentSha256: nextManifest.contentSha256,
      rowCount: nextManifest.rowCount,
      retrievedAt: nextManifest.retrievedAt,
      lastSuccessAt: nextManifest.lastSuccessAt,
    })) {
      if (currentManifest[key] !== value) checks.push(`${SOURCE_MANIFEST} ${key} is stale`);
    }
    if (JSON.stringify(currentManifest.queries) !== JSON.stringify(queries)) checks.push(`${SOURCE_MANIFEST} query hashes are stale`);
    if (JSON.stringify(currentManifest.results) !== JSON.stringify(results)) checks.push(`${SOURCE_MANIFEST} result hashes are stale`);
    const currentCrosswalk = await readJson(CROSSWALK_MANIFEST);
    for (const key of ['contentSha256', 'rowCount', 'version', 'latestAvailable', 'retrievedAt', 'lastSuccessAt']) {
      if (currentCrosswalk[key] !== nextCrosswalkManifest[key]) checks.push(`${CROSSWALK_MANIFEST} ${key} is stale`);
    }
    return { checks, index, crosswalk: built.crosswalk };
  }

  for (const [key, path] of Object.entries(OUTPUTS)) {
    await writeAtomic(path, files[key]);
  }
  await writeAtomic(SOURCE_MANIFEST, canonicalJson(nextManifest));
  await writeAtomic(CROSSWALK_MANIFEST, canonicalJson(nextCrosswalkManifest));
  return { index, crosswalk: built.crosswalk };
}

async function verify() {
  const manifest = await readJson(SOURCE_MANIFEST);
  const errors = [];
  const metas = new Map();
  const expectedQueries = new Set(QUERIES.map(query => query.name));
  const seenQueries = new Set();
  if (!Array.isArray(manifest.queries) || manifest.queries.length !== QUERIES.length) {
    errors.push(`${SOURCE_MANIFEST}: expected ${QUERIES.length} pinned queries`);
  }
  for (const query of manifest.queries || []) {
    if (seenQueries.has(query.name)) errors.push(`${SOURCE_MANIFEST}: duplicate query ${query.name}`);
    seenQueries.add(query.name);
    if (!expectedQueries.has(query.name)) errors.push(`${SOURCE_MANIFEST}: unexpected query ${query.name}`);
    const expectedPath = `${QUERY_DIR}/${query.name}.rq`;
    if (query.path !== expectedPath) errors.push(`${query.path}: query path should be ${expectedPath}`);
    let text;
    try {
      text = await readText(query.path);
    } catch {
      errors.push(`${query.path}: query file is missing`);
      continue;
    }
    if (sha256(text) !== query.sha256) errors.push(`${query.path}: query hash mismatch`);
    const meta = await readOptionalJson(metaPath(query.name));
    if (!meta) {
      errors.push(`${query.path}: missing fetch metadata; run npm run entities:fetch`);
      continue;
    }
    metas.set(query.name, meta);
    if (meta.name !== query.name) errors.push(`${query.path}: fetch metadata names ${meta.name}`);
    if (meta.queryPath !== query.path) errors.push(`${query.path}: fetch metadata points at ${meta.queryPath}`);
    if (meta.endpoint !== ENDPOINT) errors.push(`${query.path}: fetch metadata uses a different endpoint`);
    if (meta.querySha256 !== query.sha256) errors.push(`${query.path}: fetch metadata query hash mismatch`);
    if (!meta.fetchedAt || Number.isNaN(Date.parse(meta.fetchedAt))) errors.push(`${query.path}: fetch metadata has no valid fetchedAt`);
  }
  for (const name of expectedQueries) {
    if (!seenQueries.has(name)) errors.push(`${SOURCE_MANIFEST}: query ${name} is not pinned`);
  }
  const expectedResults = new Set(QUERIES.map(query => query.name));
  const seenResults = new Set();
  if (!Array.isArray(manifest.results) || manifest.results.length !== QUERIES.length) {
    errors.push(`${SOURCE_MANIFEST}: expected ${QUERIES.length} cached results`);
  }
  for (const result of manifest.results || []) {
    if (seenResults.has(result.name)) errors.push(`${SOURCE_MANIFEST}: duplicate result ${result.name}`);
    seenResults.add(result.name);
    if (!expectedResults.has(result.name)) errors.push(`${SOURCE_MANIFEST}: unexpected result ${result.name}`);
    const expectedPath = `${RAW_DIR}/${result.name}.json`;
    if (result.path !== expectedPath) errors.push(`${result.path}: result path should be ${expectedPath}`);
    let text;
    try {
      text = await readText(result.path);
    } catch {
      errors.push(`${result.path}: cached result is missing`);
      continue;
    }
    if (sha256(text) !== result.sha256) errors.push(`${result.path}: cached result hash mismatch`);
    let rows;
    try {
      rows = JSON.parse(text).results.bindings.length;
    } catch {
      errors.push(`${result.path}: cached result is not valid JSON`);
      continue;
    }
    if (rows !== result.rows) errors.push(`${result.path}: row count mismatch`);
    const meta = metas.get(result.name);
    if (meta) {
      if (meta.sha256 !== result.sha256) errors.push(`${result.path}: fetch metadata result hash mismatch`);
      if (meta.rows !== result.rows) errors.push(`${result.path}: fetch metadata row count mismatch`);
      if (meta.bytes !== Buffer.byteLength(text)) errors.push(`${result.path}: fetch metadata byte count mismatch`);
    }
  }
  for (const name of expectedResults) {
    if (!seenResults.has(name)) errors.push(`${SOURCE_MANIFEST}: result ${name} is not pinned`);
  }

  let indexText;
  try {
    indexText = await readText(OUTPUTS.index);
  } catch {
    errors.push(`${OUTPUTS.index}: generated index is missing`);
    return errors;
  }
  if (sha256(indexText) !== manifest.contentSha256) errors.push(`${OUTPUTS.index}: content hash mismatch`);
  let index;
  try {
    index = JSON.parse(indexText);
  } catch {
    errors.push(`${OUTPUTS.index}: generated index is not valid JSON`);
    return errors;
  }
  if (index.version !== manifest.version) errors.push(`${OUTPUTS.index}: version does not match the manifest`);
  if (index.retrievedAt !== manifest.retrievedAt) errors.push(`${OUTPUTS.index}: retrievedAt does not match the manifest`);
  if (index.counts?.total !== manifest.rowCount) errors.push(`${OUTPUTS.index}: row count does not match the manifest`);
  for (const name of ['airlines', 'aircraft', 'airports']) {
    const path = OUTPUTS[name];
    let text;
    try {
      text = await readText(path);
    } catch {
      errors.push(`${path}: generated pack is missing`);
      continue;
    }
    if (index.packs?.[name]?.sha256 !== sha256(text)) errors.push(`${path}: content hash does not match the generated index`);
  }
  let crosswalkText;
  try {
    crosswalkText = await readText(OUTPUTS.crosswalk);
  } catch {
    errors.push(`${OUTPUTS.crosswalk}: generated crosswalk is missing`);
  }
  if (crosswalkText) {
    if (index.crosswalk?.sha256 !== sha256(crosswalkText)) errors.push(`${OUTPUTS.crosswalk}: content hash does not match the generated index`);
    const crosswalkManifest = await readJson(CROSSWALK_MANIFEST);
    if (crosswalkManifest.contentSha256 !== sha256(crosswalkText)) errors.push(`${CROSSWALK_MANIFEST}: content hash does not match the generated crosswalk`);
    if (crosswalkManifest.rowCount !== index.crosswalk?.rows) errors.push(`${CROSSWALK_MANIFEST}: row count does not match the generated index`);
  }
  return errors;
}

const USAGE = 'usage: wikidata.mjs fetch|build|check|verify|report [--only name] [--ledger file] [--bts file] [--json]';
const OPTION_NAMES = new Set(['only', 'ledger', 'bts', 'json', 'help']);

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i];
    if (!value.startsWith('--')) throw new Error(`unexpected argument ${value}; ${USAGE}`);
    const name = value.slice(2);
    if (!OPTION_NAMES.has(name)) throw new Error(`unknown option --${name}; ${USAGE}`);
    const next = argv[i + 1];
    if (name === 'json' || name === 'help') {
      options[name] = true;
      continue;
    }
    if (next === undefined || next.startsWith('--')) throw new Error(`--${name} needs a value; ${USAGE}`);
    options[name] = next;
    i++;
  }
  return options;
}

async function report(options) {
  const packs = {
    airlines: await readJson(OUTPUTS.airlines),
    aircraft: await readJson(OUTPUTS.aircraft),
    airports: await readJson(OUTPUTS.airports),
  };
  const crosswalk = await readJson(OUTPUTS.crosswalk);
  const index = buildEquipmentIndex(crosswalk);
  const unresolved = crosswalk.rows
    .filter(row => row.status !== 'mapped')
    .map(({ icao8643, name, status, reason, candidates, familyCandidates }) => ({ icao8643, name, status, reason, candidates, familyCandidates }));
  const output = { crosswalk: { ...crosswalk.summary, unresolved } };
  if (options.ledger) {
    const archive = await readJson(options.ledger);
    output.ledger = entityResolutionReport(archive.flights || [], { ...packs, equipment: index });
    const { airlines, airports, aircraft } = output.ledger;
    console.log(`airlines: ${airlines.resolved.length} resolved / ${airlines.unresolved.length} unresolved (${airlines.unresolved.reduce((sum, item) => sum + item.count, 0)} rows)`);
    console.log(`airports: ${airports.resolved.length} resolved / ${airports.unresolved.length} unresolved (${airports.unresolved.reduce((sum, item) => sum + item.count, 0)} rows)`);
    console.log(`aircraft: ${aircraft.resolved.length} resolved / ${aircraft.ambiguous.length} ambiguous / ${aircraft.unresolved.length} unresolved`);
  }
  if (options.bts) {
    const rows = await readJson(options.bts);
    output.equipment = equipmentReport(Array.isArray(rows) ? rows : rows.observations || [], index);
    console.log(`equipment: ${output.equipment.mapped} mapped / ${output.equipment.ambiguous} ambiguous / ${output.equipment.unknown} unknown of ${output.equipment.total} (${output.equipment.coverage}%), ${output.equipment.blank} blank`);
  }
  const { labelCoverage, aliasCoverage, counts } = await readJson(OUTPUTS.index);
  console.log(`labels: ${labelCoverage.en}/${counts.total} English, ${labelCoverage.zh}/${counts.total} Chinese; extra aliases: ${aliasCoverage.en} English, ${aliasCoverage.zh} Chinese`);
  console.log(`crosswalk: ${crosswalk.summary.mapped}/${crosswalk.summary.variants} variants mapped (${crosswalk.summary.coverage}%), ${crosswalk.summary.ambiguous} ambiguous, ${crosswalk.summary.unmapped} unmapped (${crosswalk.summary.familyOnly} family-only, ${crosswalk.summary.noMatch} no match)`);
  if (options.json) console.log(JSON.stringify(output, null, 2));
  return output;
}

const command = process.argv[2];
try {
  const options = parseArgs(process.argv.slice(3));
  if (options.help || command === 'help' || command === '--help') {
    console.log(USAGE);
  } else if (command === 'fetch') {
    await fetchAll({ only: options.only || null });
  } else if (command === 'build') {
    const { index, crosswalk } = await build({ write: true });
    console.log(`entities:build ${index.counts.total} entities (${index.counts.airlines} airlines, ${index.counts.aircraft} aircraft, ${index.counts.airports} airports); crosswalk ${crosswalk.summary.mapped}/${crosswalk.summary.variants} mapped`);
  } else if (command === 'check') {
    const { checks, index, crosswalk } = await build({ write: false });
    if (checks.length) {
      for (const check of checks) console.error('entities:check: ' + check);
      process.exit(1);
    }
    console.log(`entities:check ${index.counts.total} entities; crosswalk ${crosswalk.summary.mapped}/${crosswalk.summary.variants} mapped (${crosswalk.summary.coverage}%)`);
  } else if (command === 'verify') {
    const errors = await verify();
    if (errors.length) {
      for (const error of errors) console.error('entities:verify: ' + error);
      process.exit(1);
    }
    console.log('entities:verify: query and cached-result hashes match');
  } else if (command === 'report') {
    await report(options);
  } else {
    console.error(USAGE);
    process.exit(1);
  }
} catch (error) {
  console.error(`entities:${command}: ${error.message}`);
  process.exit(1);
}
