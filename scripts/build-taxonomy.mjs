import { readFile, writeFile } from 'node:fs/promises';

const source = 'data/taxonomy.json';
const target = 'src/taxonomy-data.mjs';

const data = JSON.parse(await readFile(source, 'utf8'));
const ids = new Set();
const codes = new Set();
for (const variant of data.variants || []) {
  if (!variant.id || !variant.code) throw Error('taxonomy variant needs id and code');
  if (ids.has(variant.id) || codes.has(variant.code)) throw Error(`duplicate taxonomy variant ${variant.code}`);
  if (!Number.isInteger(variant.engines) || variant.engines < 1 || variant.engines > 8) throw Error(`invalid engine count for ${variant.code}`);
  if (variant.included === false && !variant.excludedReason) throw Error(`excluded variant ${variant.code} needs excludedReason`);
  ids.add(variant.id);
  codes.add(variant.code);
}
for (const airline of data.airlines || []) {
  if (!airline.id || !airline.iata) throw Error('taxonomy airline needs id and iata');
  if (ids.has(airline.id)) throw Error(`duplicate taxonomy id ${airline.id}`);
  if (airline.included === false && !airline.excludedReason) throw Error(`excluded airline ${airline.iata} needs excludedReason`);
  ids.add(airline.id);
}

const output = `// Generated from data/taxonomy.json. Do not edit by hand.\n// Run npm run taxonomy:build after changing the source dataset.\nexport default ${JSON.stringify(data, null, 2)};\n`;

if (process.argv.includes('--check')) {
  let current = '';
  try {
    current = await readFile(target, 'utf8');
  } catch {}
  if (current !== output) {
    console.error('taxonomy:check: generated file is stale; run npm run taxonomy:build');
    process.exit(1);
  }
  console.log(`taxonomy:check: ${data.version}, ${data.variants.length} variants, ${data.airlines.length} airlines`);
} else {
  await writeFile(target, output);
  console.log(`taxonomy: wrote ${target} (${data.version}, ${data.variants.length} variants, ${data.airlines.length} airlines)`);
}
