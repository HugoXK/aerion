#!/usr/bin/env node
// Pinned passenger library.
//
//   npm run library:fetch    one explicit network call per pinned query
//   npm run library:build    rebuild the library pack from the cached results
//   npm run library:check    fail when the pack, the manifest or a hash drifts
//   npm run library:verify   check query and cached-result hashes only
//   npm run library:report   what the rule listed, what it left out, and why
//
// The app never calls SPARQL at request time. The cached JSON in
// data/library/raw is the reproducibility boundary; its hash is pinned in
// data/sources/library.json, and the pack is generated from it and from the
// registries alone. The rule that decides what the library lists lives in
// scripts/lib/passenger.mjs and is versioned with the pack.
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as curated from './lib/cargo.mjs';
import {
  LIBRARY_FORMAT,
  buildAircraftItems,
  buildAirlineItems,
  buildLibrary,
  registryCoverage,
  sharedNames,
} from './lib/library.mjs';
import { PASSENGER_RULE_VERSION } from './lib/passenger.mjs';
import { canonicalJson, provenanceErrors, sha256 } from './lib/entities.mjs';

const ENDPOINT = 'https://wikidata.demo.openlinksw.com/sparql';
const USER_AGENT = 'AerionDataBot/0.1 (+https://github.com/HugoXK/aerion)';
const SOURCE_MANIFEST = 'data/sources/library.json';
const QUERY_DIR = 'data/library/query';
const RAW_DIR = 'data/library/raw';
const PACK = 'data/library/passenger-library.json';
const AIRLINE_REGISTRY = 'data/registry/airlines.json';
const AIRCRAFT_REGISTRY = 'data/registry/aircraft.json';
const metaPath = name => `${RAW_DIR}/${name}.meta.json`;

// Every query the pack is built from. The list is the contract: a raw the
// manifest does not pin is not read, and a query without a raw fails the
// build instead of quietly shrinking the library.
const QUERIES = [
  { name: 'aircraft-airliners', group: 'aircraft' },
  { name: 'aircraft-airliner-labels-zh', group: 'aircraft' },
  { name: 'aircraft-airliner-makers', group: 'aircraft' },
  { name: 'aircraft-airliner-classes', group: 'aircraft' },
  { name: 'aircraft-airliner-aliases', group: 'aircraft' },
  { name: 'aircraft-airliner-roles', group: 'aircraft' },
  { name: 'aircraft-airliner-descriptions', group: 'aircraft' },
  { name: 'airlines', group: 'airlines' },
  { name: 'airline-aliases', group: 'airlines' },
  { name: 'airline-classes', group: 'airlines' },
  { name: 'airline-status', group: 'airlines' },
  { name: 'airline-descriptions', group: 'airlines' },
];

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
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

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

// The mirror answers a form POST. A proxy in front of it may refuse the body
// or the long URL, and the same query then goes as a GET.
async function request(query, timeout) {
  const body = new URLSearchParams({ query });
  const headers = { Accept: 'application/sparql-results+json', 'User-Agent': USER_AGENT };
  const signal = AbortSignal.timeout(timeout);
  let response = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
    body,
    signal,
  });
  if ([404, 405, 413, 414, 415].includes(response.status)) {
    response = await fetch(`${ENDPOINT}?${body}`, { headers, signal: AbortSignal.timeout(timeout) });
  }
  return response;
}

async function fetchQuery(name, { timeout = 400000, attempts = 4 } = {}) {
  const text = await readText(`${QUERY_DIR}/${name}.rq`);
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let response;
    try {
      response = await request(text, timeout);
    } catch (error) {
      lastError = error;
      if (attempt === attempts) break;
      console.log(`library:fetch ${name}: ${error.name || 'network error'}, retrying in ${attempt * 15}s`);
      await pause(attempt * 15000);
      continue;
    }
    if (response.ok) {
      let parsed;
      try {
        parsed = await response.json();
      } catch (error) {
        lastError = new Error(`${name}: response is not valid JSON (${error.message})`);
        if (attempt === attempts) break;
        console.log(`library:fetch ${name}: invalid JSON, retrying in ${attempt * 15}s`);
        await pause(attempt * 15000);
        continue;
      }
      if (parsed.exception) throw new Error(`${name}: ${String(parsed.exception).slice(0, 200)}`);
      return {
        head: { vars: parsed.head?.vars || [] },
        results: { bindings: canonicalBindings(parsed.results?.bindings || []) },
      };
    }
    const detail = (await response.text()).slice(0, 200).replace(/\s+/g, ' ');
    const retriable = response.status === 429 || response.status >= 500;
    lastError = new Error(`${name}: HTTP ${response.status} ${detail}`);
    if (!retriable || attempt === attempts) break;
    console.log(`library:fetch ${name}: HTTP ${response.status}, retrying in ${attempt * 15}s`);
    await pause(attempt * 15000);
  }
  throw lastError || new Error(`${name}: retries exhausted`);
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
    // One query at a time, with a pause between them: the mirror is a shared
    // public endpoint, and a full refresh stays a polite sequence of calls.
    if (previous) await pause(1000);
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
    console.log(`library:fetch ${query.name}: ${meta.rows} rows, ${(meta.bytes / 1024).toFixed(1)} KB`);
  }
  return results;
}

async function loadInputs() {
  const manifest = await readJson(SOURCE_MANIFEST);
  const raw = {};
  for (const query of QUERIES) raw[query.name] = await readJson(`${RAW_DIR}/${query.name}.json`);
  const airlineRegistry = await readJson(AIRLINE_REGISTRY);
  const aircraftRegistry = await readJson(AIRCRAFT_REGISTRY);
  return { manifest, raw, airlineRegistry, aircraftRegistry };
}

// The dataset date and the success stamp are derived from the fetch metadata,
// never typed by hand: a partial refresh reports the newest evidence, and a
// stale cache cannot inherit a future date from an edited manifest.
async function withProvenance() {
  const queries = [];
  const results = [];
  for (const query of QUERIES) {
    const path = `${QUERY_DIR}/${query.name}.rq`;
    const text = await readText(path);
    const rawPath = `${RAW_DIR}/${query.name}.json`;
    const rawText = await readText(rawPath);
    const meta = await readOptionalJson(metaPath(query.name));
    const errors = provenanceErrors({ queryText: text, rawText, meta });
    if (errors.length) throw new Error(`${query.name}: ${errors.join('; ')}`);
    queries.push({ name: query.name, path, sha256: meta.querySha256 });
    results.push({ name: query.name, path: rawPath, rows: meta.rows, sha256: meta.sha256, fetchedAt: meta.fetchedAt });
  }
  const lastSuccessAt = results.map(result => result.fetchedAt).sort().at(-1);
  const retrievedAt = String(lastSuccessAt).slice(0, 10);
  return { queries, results, lastSuccessAt, retrievedAt };
}

function buildFromInputs({ manifest, raw, airlineRegistry, aircraftRegistry, retrievedAt }) {
  const aircraftItems = buildAircraftItems(raw);
  const { items: airlineItems, dropped } = buildAirlineItems(raw);
  // A code the active registry lists as an observed passenger carrier is
  // evidence; a BTS-only code is not, because that extract is a US survey of
  // one service class and not a statement about the carrier.
  const evidence = new Set(airlineRegistry.airlines
    .filter(airline => airline.included && airline.codeType !== 'bts')
    .map(airline => String(airline.code).toUpperCase()));
  const designatorAuthority = new Set(aircraftRegistry.types.map(type => type.code));
  const { pack, stats } = buildLibrary({
    aircraftItems,
    airlineItems,
    evidence,
    curated,
    designatorAuthority,
    outOfScopeAirlines: dropped,
    meta: {
      version: manifest.version,
      source: manifest.id,
      sourceUrl: manifest.sourceUrl,
      licence: manifest.licence,
      licenceUrl: manifest.licenceUrl,
      attribution: manifest.attribution,
      retrievedAt,
    },
  });
  return { pack, stats, aircraftItems, airlineItems, evidence, designatorAuthority };
}

async function build({ write = true } = {}) {
  const inputs = await loadInputs();
  const provenance = await withProvenance();
  const { pack, stats } = buildFromInputs({ ...inputs, retrievedAt: provenance.retrievedAt });
  const text = canonicalJson(pack);
  const nextManifest = {
    ...inputs.manifest,
    path: PACK,
    // The mirror publishes no dump date, so the date the product may print is
    // the day the pinned extract was taken — the same basis as the entity pack.
    latestAvailable: provenance.retrievedAt,
    retrievedAt: provenance.retrievedAt,
    lastSuccessAt: provenance.lastSuccessAt,
    contentSha256: sha256(text),
    rowCount: pack.totals.rows,
    rule: PASSENGER_RULE_VERSION,
    queries: provenance.queries,
    results: provenance.results,
  };

  if (!write) {
    const checks = [];
    let current = null;
    try {
      current = await readText(PACK);
    } catch {}
    if (current !== text) checks.push(`${PACK} is stale`);
    const currentManifest = await readJson(SOURCE_MANIFEST);
    for (const key of ['path', 'latestAvailable', 'retrievedAt', 'lastSuccessAt', 'contentSha256', 'rowCount', 'rule']) {
      if (currentManifest[key] !== nextManifest[key]) checks.push(`${SOURCE_MANIFEST} ${key} is stale`);
    }
    if (JSON.stringify(currentManifest.queries) !== JSON.stringify(nextManifest.queries)) checks.push(`${SOURCE_MANIFEST} query hashes are stale`);
    if (JSON.stringify(currentManifest.results) !== JSON.stringify(nextManifest.results)) checks.push(`${SOURCE_MANIFEST} result hashes are stale`);
    return { checks, pack, stats };
  }

  await writeAtomic(PACK, text);
  await writeAtomic(SOURCE_MANIFEST, canonicalJson(nextManifest));
  return { pack, stats };
}

async function verify() {
  const manifest = await readJson(SOURCE_MANIFEST);
  const errors = [];
  const metas = new Map();
  const expected = new Set(QUERIES.map(query => query.name));
  if (!Array.isArray(manifest.queries) || manifest.queries.length !== QUERIES.length) {
    errors.push(`${SOURCE_MANIFEST}: expected ${QUERIES.length} pinned queries`);
  }
  const seenQueries = new Set();
  for (const query of manifest.queries || []) {
    if (seenQueries.has(query.name)) errors.push(`${SOURCE_MANIFEST}: duplicate query ${query.name}`);
    seenQueries.add(query.name);
    if (!expected.has(query.name)) errors.push(`${SOURCE_MANIFEST}: unexpected query ${query.name}`);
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
      errors.push(`${query.path}: missing fetch metadata; run npm run library:fetch`);
      continue;
    }
    metas.set(query.name, meta);
    if (meta.name !== query.name) errors.push(`${query.path}: fetch metadata names ${meta.name}`);
    if (meta.queryPath !== query.path) errors.push(`${query.path}: fetch metadata points at ${meta.queryPath}`);
    if (meta.endpoint !== ENDPOINT) errors.push(`${query.path}: fetch metadata uses a different endpoint`);
    if (meta.querySha256 !== query.sha256) errors.push(`${query.path}: fetch metadata query hash mismatch`);
    if (!meta.fetchedAt || Number.isNaN(Date.parse(meta.fetchedAt))) errors.push(`${query.path}: fetch metadata has no valid fetchedAt`);
  }
  for (const name of expected) {
    if (!seenQueries.has(name)) errors.push(`${SOURCE_MANIFEST}: query ${name} is not pinned`);
  }
  const seenResults = new Set();
  if (!Array.isArray(manifest.results) || manifest.results.length !== QUERIES.length) {
    errors.push(`${SOURCE_MANIFEST}: expected ${QUERIES.length} cached results`);
  }
  for (const result of manifest.results || []) {
    if (seenResults.has(result.name)) errors.push(`${SOURCE_MANIFEST}: duplicate result ${result.name}`);
    seenResults.add(result.name);
    if (!expected.has(result.name)) errors.push(`${SOURCE_MANIFEST}: unexpected result ${result.name}`);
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
  for (const name of expected) {
    if (!seenResults.has(name)) errors.push(`${SOURCE_MANIFEST}: result ${name} is not pinned`);
  }

  let packText;
  try {
    packText = await readText(PACK);
  } catch {
    errors.push(`${PACK}: generated pack is missing`);
    return errors;
  }
  if (sha256(packText) !== manifest.contentSha256) errors.push(`${PACK}: content hash mismatch`);
  let pack;
  try {
    pack = JSON.parse(packText);
  } catch {
    errors.push(`${PACK}: generated pack is not valid JSON`);
    return errors;
  }
  if (pack.format !== LIBRARY_FORMAT) errors.push(`${PACK}: unexpected format ${pack.format}`);
  if (pack.version !== manifest.version) errors.push(`${PACK}: version does not match the manifest`);
  if (pack.retrievedAt !== manifest.retrievedAt) errors.push(`${PACK}: retrievedAt does not match the manifest`);
  if (pack.rule?.version !== manifest.rule) errors.push(`${PACK}: rule version does not match the manifest`);
  if (pack.totals?.rows !== manifest.rowCount) errors.push(`${PACK}: row count does not match the manifest`);
  if (pack.aircraft?.length !== pack.counts?.aircraft) errors.push(`${PACK}: aircraft count does not match the entries`);
  if (pack.airlines?.length !== pack.counts?.airlines) errors.push(`${PACK}: airline count does not match the entries`);
  if (pack.excluded?.aircraft?.length !== pack.counts?.excludedAircraft) errors.push(`${PACK}: excluded aircraft count does not match the entries`);
  if (pack.excluded?.airlines?.length !== pack.counts?.excludedAirlines) errors.push(`${PACK}: excluded airline count does not match the entries`);
  return errors;
}

const USAGE = 'usage: library.mjs fetch|build|check|verify|report [--only name] [--json]';
const OPTION_NAMES = new Set(['only', 'json', 'help']);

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

function summarize(pack, stats, coverage, duplicates) {
  const kinds = rows => {
    const counts = {};
    for (const row of rows) {
      const key = `${row.kind}/${row.via}`;
      counts[key] = (counts[key] || 0) + 1;
    }
    return counts;
  };
  const gaps = {
    aircraftWithoutChineseLabel: pack.aircraft.filter(entry => !entry.names.zh).length,
    airlinesWithoutChineseLabel: pack.airlines.filter(entry => !entry.names.zh).length,
    aircraftWithoutDescription: pack.aircraft.filter(entry => !entry.description).length,
    airlinesWithoutDescription: pack.airlines.filter(entry => !entry.description).length,
  };
  return {
    version: pack.version,
    rule: pack.rule.version,
    retrievedAt: pack.retrievedAt,
    aircraft: {
      inScope: pack.counts.aircraft + pack.counts.excludedAircraft,
      listed: pack.counts.aircraft,
      excluded: pack.counts.excludedAircraft,
      excludedBy: kinds(pack.excluded.aircraft),
      designators: pack.counts.designators,
    },
    airlines: {
      inScope: pack.counts.airlines + pack.counts.excludedAirlines,
      listed: pack.counts.airlines,
      excluded: pack.counts.excludedAirlines,
      outOfScope: pack.counts.outOfScopeAirlines,
      excludedBy: kinds(pack.excluded.airlines),
    },
    listedByRegistryEvidence: stats.byEvidence,
    curatedOverridden: stats.curatedOverridden,
    lineageRounds: stats.lineageRounds,
    civilOperators: stats.civilOperators,
    registry: {
      note: 'notNamed means no listed item carries this designator or this name; the type can still be listed under another name.',
      aircraft: {
        designator: coverage.aircraft.filter(row => row.via === 'designator').map(row => row.code),
        name: coverage.aircraft.filter(row => row.via === 'name').map(row => row.code),
        related: coverage.aircraft.filter(row => row.via === 'loose').map(row => row.code),
        notNamed: coverage.aircraft.filter(row => row.via === 'not-named').map(row => row.code),
      },
      airlinesWithoutListedItem: coverage.airlines.filter(row => !row.listed.length).map(row => row.code),
    },
    sharedAircraftNames: duplicates.map(items => ({ name: items[0].name, ids: items.map(item => item.id) })),
    gaps,
  };
}

async function report(options) {
  const inputs = await loadInputs();
  const provenance = await withProvenance();
  const { pack, stats } = buildFromInputs({ ...inputs, retrievedAt: provenance.retrievedAt });
  const coverage = registryCoverage(pack, {
    aircraftTypes: inputs.aircraftRegistry.types.map(type => ({ code: type.code, name: type.name })),
    airlineCodes: inputs.airlineRegistry.airlines
      .filter(airline => airline.included && airline.codeType !== 'bts')
      .map(airline => ({ code: airline.code, name: airline.name })),
  });
  const summary = summarize(pack, stats, coverage, sharedNames(pack));
  if (options.json) {
    console.log(JSON.stringify(summary, null, 2));
    return summary;
  }
  const list = (label, values) => console.log(`${label}: ${values.length ? values.join(' ') : '-'}`);
  console.log(`passenger library ${summary.version} · rule ${summary.rule} · retrieved ${summary.retrievedAt}`);
  console.log(`aircraft: ${summary.aircraft.inScope} in scope · ${summary.aircraft.listed} listed · ${summary.aircraft.excluded} excluded`);
  console.log(`airlines: ${summary.airlines.inScope} in scope · ${summary.airlines.listed} listed · ${summary.airlines.excluded} excluded · ${summary.airlines.outOfScope} out of scope`);
  console.log(`aircraft excluded by kind/via: ${JSON.stringify(summary.aircraft.excludedBy)}`);
  console.log(`airline excluded by kind/via: ${JSON.stringify(summary.airlines.excludedBy)}`);
  console.log(`designators: ${JSON.stringify(summary.aircraft.designators)} · lineage rounds ${summary.lineageRounds} · civil operators ${summary.civilOperators}`);
  console.log(`listed by registry evidence: ${summary.listedByRegistryEvidence.length}`);
  for (const row of summary.listedByRegistryEvidence) console.log(`  ${row.id} ${row.name} [${row.iata.join('/')}]`);
  console.log(`curated lines the rule overruled: ${summary.curatedOverridden.length}`);
  for (const row of summary.curatedOverridden) console.log(`  ${row.id} ${row.name} [${row.iata}] ${row.kind}: ${row.reason}`);
  list('registry aircraft types named by designator', summary.registry.aircraft.designator);
  list('registry aircraft types named by name', summary.registry.aircraft.name);
  list('registry aircraft types named by a related name', summary.registry.aircraft.related);
  list('registry aircraft types no listed item carries the designator or the name of', summary.registry.aircraft.notNamed);
  list('registry airline codes without a listed item', summary.registry.airlinesWithoutListedItem);
  console.log(`listed aircraft sharing an English name: ${summary.sharedAircraftNames.length}`);
  for (const row of summary.sharedAircraftNames) console.log(`  ${row.name}: ${row.ids.join(', ')}`);
  console.log(`without a Chinese label: aircraft ${summary.gaps.aircraftWithoutChineseLabel}, airlines ${summary.gaps.airlinesWithoutChineseLabel}`);
  console.log(`without a description: aircraft ${summary.gaps.aircraftWithoutDescription}, airlines ${summary.gaps.airlinesWithoutDescription}`);
  return summary;
}

export { ENDPOINT, PACK, QUERIES, QUERY_DIR, RAW_DIR, SOURCE_MANIFEST, build, fetchAll, report, verify };

// Imported as a module, the caller drives `build`, `verify` or `report`; run
// as a script, the command line does.
const command = process.argv[2];
const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  try {
    const options = parseArgs(process.argv.slice(3));
    if (options.help || command === 'help' || command === '--help') {
      console.log(USAGE);
    } else if (command === 'fetch') {
      await fetchAll({ only: options.only || null });
    } else if (command === 'build') {
      const { pack } = await build({ write: true });
      console.log(`library:build ${pack.counts.aircraft} aircraft, ${pack.counts.airlines} airlines, ${pack.counts.excludedAircraft + pack.counts.excludedAirlines} excluded with a reason`);
    } else if (command === 'check') {
      const { checks, pack } = await build({ write: false });
      if (checks.length) {
        for (const check of checks) console.error('library:check: ' + check);
        process.exit(1);
      }
      console.log(`library:check ${pack.counts.aircraft} aircraft, ${pack.counts.airlines} airlines`);
    } else if (command === 'verify') {
      const errors = await verify();
      if (errors.length) {
        for (const error of errors) console.error('library:verify: ' + error);
        process.exit(1);
      }
      console.log('library:verify: query, cached-result and pack hashes match');
    } else if (command === 'report') {
      await report(options);
    } else {
      console.error(USAGE);
      process.exit(1);
    }
  } catch (error) {
    console.error(`library:${command}: ${error.message}`);
    process.exit(1);
  }
}
