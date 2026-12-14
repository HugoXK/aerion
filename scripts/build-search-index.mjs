// Generate the bilingual airport name index used by the command palette.
//
// The index carries names and codes only: IATA, ICAO, the Chinese label and the
// English label from the CC0 Wikidata entity pack. An entry never asserts that
// an airport is open, scheduled or reachable, and it is not the airport
// catalogue — `data/airports.json` stays the catalogue the product resolves
// codes against. Airlines and aircraft are deliberately absent: their IATA and
// ICAO codes are not unique in the entity pack, so a code search could name the
// wrong company. They come from the curated taxonomy instead.
//
// Usage:
//   node scripts/build-search-index.mjs          write data/search-index.json
//   node scripts/build-search-index.mjs --check  fail when the committed file is stale

import { readFile, writeFile } from 'node:fs/promises';

const target = 'data/search-index.json';
const pack = JSON.parse(await readFile('data/entities/airports.json', 'utf8'));
const meta = JSON.parse(await readFile('data/entities/index.json', 'utf8'));
const catalogue = JSON.parse(await readFile('data/airports.json', 'utf8'));

const localName = new Map(catalogue.map(row => [row[0], String(row[1] || '')]));
const normalize = value => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '');

const rows = pack.entities.map(entity => {
  if (!entity.iata || !entity.icao || !entity.names?.zh || !entity.names?.en) {
    throw Error(`entity ${entity.id} lacks iata, icao or a bilingual name`);
  }
  return {
    id: entity.id,
    iata: entity.iata,
    icao: entity.icao,
    zh: entity.names.zh,
    en: entity.names.en,
    matches: normalize(entity.names.en) === normalize(localName.get(entity.iata))
  };
});

const byIata = new Map();
for (const row of rows) {
  if (!byIata.has(row.iata)) byIata.set(row.iata, []);
  byIata.get(row.iata).push(row);
}

let shared = 0;
const airports = [];
for (const group of [...byIata.values()].map(list => [...list].sort((a, b) => Number(b.matches) - Number(a.matches) || a.id.localeCompare(b.id)))) {
  group.forEach((row, index) => {
    const flag = index === 0 ? 0 : 1;
    if (flag) shared++;
    airports.push([row.iata, row.icao, row.zh, row.en, flag]);
  });
}
airports.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));

const output = {
  version: meta.retrievedAt,
  source: meta.source,
  sourceUrl: meta.sourceUrl,
  licence: meta.licence,
  attribution: meta.attribution,
  retrievedAt: meta.retrievedAt,
  note: 'Names and codes only. An entry does not assert that an airport is open, scheduled or reachable. Flag 1 marks an IATA code shared by more than one entity: reference only, no detail page.',
  counts: { airports: airports.length, sharedIataCodes: shared },
  airports
};

const text = JSON.stringify(output) + '\n';

if (process.argv.includes('--check')) {
  let current = '';
  try {
    current = await readFile(target, 'utf8');
  } catch {}
  if (current !== text) {
    console.error('search:check: generated file is stale; run npm run search:build');
    process.exit(1);
  }
  console.log(`search:check: ${output.version}, ${airports.length} airports, ${shared} shared IATA codes`);
} else {
  await writeFile(target, text);
  console.log(`search: wrote ${target} (${output.version}, ${airports.length} airports, ${shared} shared IATA codes, ${(text.length / 1024).toFixed(0)} KB)`);
}
