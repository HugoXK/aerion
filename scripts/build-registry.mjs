#!/usr/bin/env node
// Build the evidence-bounded entity registry packs from the pinned sources.
//
//   node scripts/build-registry.mjs            build and write data/registry/
//   node scripts/build-registry.mjs --check    fail when the packs on disk are not what the inputs produce
//   node scripts/build-registry.mjs --report   print every admission decision
//
// Nothing here reaches the network and nothing is guessed: a designator the
// evidence admits without curated facts, an input whose checksum does not match
// the pinned index, or curated data the evidence never uses all fail the build.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  AIRCRAFT_FACTS_FORMAT,
  AIRLINE_CURATION_FORMAT,
  buildAircraftPack,
  buildAirlinePack,
  buildIndex,
  buildLifecycleModule,
  canonicalJson,
  sha256,
} from './lib/registry.mjs';

const flags = new Set(process.argv.slice(2));
const CHECK = flags.has('--check');
const REPORT = flags.has('--report');

const PATHS = {
  taxonomy: 'data/taxonomy.json',
  crosswalk: 'data/crosswalk/bts-aircraft-types.json',
  observations: 'data/observations/bts-t100-intl/index.json',
  entities: 'data/entities/airlines.json',
  entitiesIndex: 'data/entities/index.json',
  facts: 'data/curation/aircraft-facts.json',
  curation: 'data/curation/airlines.json',
};
const OUTPUTS = {
  aircraft: 'data/registry/aircraft.json',
  airlines: 'data/registry/airlines.json',
  index: 'data/registry/index.json',
  lifecycle: 'src/lifecycle-data.mjs',
};

async function readJson(path) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    throw new Error(`registry: ${path} is missing`);
  }
  try {
    return { path, text, value: JSON.parse(text) };
  } catch {
    throw new Error(`registry: ${path} is not valid JSON`);
  }
}

export async function loadInputs() {
  const taxonomy = await readJson(PATHS.taxonomy);
  const crosswalk = await readJson(PATHS.crosswalk);
  const observations = await readJson(PATHS.observations);
  const entities = await readJson(PATHS.entities);
  const entitiesIndex = await readJson(PATHS.entitiesIndex);
  const facts = await readJson(PATHS.facts);
  const curation = await readJson(PATHS.curation);

  const index = observations.value;
  if (index.format !== 'aerion-observations-v1') throw new Error(`registry: ${PATHS.observations} is not an observation index`);
  if (index.crosswalk?.sha256 !== sha256(crosswalk.text)) {
    throw new Error('registry: the aircraft crosswalk does not match the hash pinned in the observation index; run npm run observations:build');
  }
  if (index.crosswalk?.taxonomySha256 !== sha256(taxonomy.text)) {
    throw new Error('registry: data/taxonomy.json does not match the hash pinned in the observation index; run npm run observations:build');
  }
  const entitiesPack = entitiesIndex.value.packs?.airlines;
  if (!entitiesPack || entitiesPack.sha256 !== sha256(entities.text)) {
    throw new Error('registry: data/entities/airlines.json does not match the hash pinned in data/entities/index.json; run npm run entities:build');
  }
  if (facts.value.format !== AIRCRAFT_FACTS_FORMAT) throw new Error(`registry: ${PATHS.facts} must declare format ${AIRCRAFT_FACTS_FORMAT}`);
  if (curation.value.format !== AIRLINE_CURATION_FORMAT) throw new Error(`registry: ${PATHS.curation} must declare format ${AIRLINE_CURATION_FORMAT}`);

  // Only the months the pinned index lists, each verified against its hash, so
  // a stray file in the directory can never widen the window.
  const months = [];
  for (const entry of index.months || []) {
    const part = await readJson(entry.path);
    if (sha256(part.text) !== entry.sha256) throw new Error(`registry: ${entry.path} does not match the hash pinned in the observation index`);
    if (part.value.month !== entry.month) throw new Error(`registry: ${entry.path} reports month ${part.value.month}, the index says ${entry.month}`);
    months.push(part);
  }
  if (!months.length) throw new Error('registry: the observation index lists no months');

  const files = [taxonomy, crosswalk, observations, entities, facts, curation, ...months];
  return {
    taxonomy: taxonomy.value,
    crosswalk: crosswalk.value,
    parts: months.map(month => month.value),
    entities: entities.value.entities,
    facts: facts.value,
    curation: { ...curation.value, wikidataVersion: entitiesIndex.value.version },
    datasetId: index.datasetId,
    datasetVersion: index.version,
    inputs: files.map(file => ({ path: file.path, sha256: sha256(file.text) })),
  };
}

export async function buildRegistry() {
  const input = await loadInputs();
  const aircraft = buildAircraftPack({ ...input, core: input.taxonomy });
  const airlines = buildAirlinePack({ ...input, core: input.taxonomy });
  const aircraftText = canonicalJson(aircraft.pack), airlinesText = canonicalJson(airlines.pack);
  const index = buildIndex({
    aircraft: aircraft.pack,
    airlines: airlines.pack,
    aircraftText,
    airlinesText,
    inputs: input.inputs,
    coreVersion: input.taxonomy.version,
  });
  return {
    aircraft,
    airlines,
    index,
    files: {
      [OUTPUTS.aircraft]: aircraftText,
      [OUTPUTS.airlines]: airlinesText,
      [OUTPUTS.index]: canonicalJson(index),
      [OUTPUTS.lifecycle]: buildLifecycleModule(airlines.pack, input.curation.version),
    },
  };
}

function tally(list, key) {
  return list.reduce((counts, item) => {
    counts[item[key]] = (counts[item[key]] || 0) + 1;
    return counts;
  }, {});
}

function summarise({ aircraft, airlines, index }) {
  return [
    `window ${index.window.firstMonth}..${index.window.lastMonth} (${index.window.months} months, service class ${index.window.serviceClass})`,
    `aircraft ${index.packs.aircraft.types} types (${index.packs.aircraft.included} in the denominator, ${index.packs.aircraft.reference} reference entries) · tiers ${JSON.stringify(tally(aircraft.pack.types, 'tier'))}`,
    `airlines ${index.packs.airlines.airlines} (${index.packs.airlines.included} in the denominator) · tiers ${JSON.stringify(tally(airlines.pack.airlines, 'tier'))} · names ${JSON.stringify(tally(airlines.pack.airlines, 'nameSource'))}`,
  ];
}

async function main() {
  const result = await buildRegistry();
  if (CHECK) {
    const stale = [];
    for (const [path, text] of Object.entries(result.files)) {
      let current = '';
      try {
        current = await readFile(path, 'utf8');
      } catch {}
      if (current !== text) stale.push(path);
    }
    if (stale.length) {
      for (const path of stale) console.error(`registry:check: ${path} is stale; run npm run registry:build`);
      process.exit(1);
    }
    console.log(`registry:check: ${Object.keys(result.files).length} generated file(s) match the pinned inputs`);
    return;
  }
  for (const [path, text] of Object.entries(result.files)) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
  }
  for (const line of summarise(result)) console.log(line);
  if (REPORT) console.log(JSON.stringify({ aircraft: result.aircraft.decisions, airlines: result.airlines.decisions }, null, 1));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.message);
    process.exit(1);
  });
}
