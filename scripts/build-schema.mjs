// Generate runtime schema data and the migration manifest from the single
// source of truth: schema/archive.json.
//
// Usage:
//   node scripts/build-schema.mjs            write generated files
//   node scripts/build-schema.mjs --check    fail when generated files drift
import { readFile, writeFile, mkdir } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const check = process.argv.includes('--check');
const spec = JSON.parse(await readFile(new URL('schema/archive.json', root), 'utf8'));
const encoded = JSON.stringify(spec, null, 2);
if (!check) await mkdir(new URL('migrations/', root), { recursive: true });

const js = `${[
  '// Generated from schema/archive.json by scripts/build-schema.mjs. Do not edit by hand.',
  '// Run `npm run schema:build` after changing the schema.',
  `export default ${encoded};`,
  '',
].join('\n')}`;

if (encoded.includes("'''")) {
  throw new Error('Schema JSON must not contain a triple single quote');
}
const py = `${[
  '"""Generated from schema/archive.json by scripts/build-schema.mjs. Do not edit by hand."""',
  'import json',
  '',
  `SCHEMA = json.loads(r'''${encoded}''')`,
  '',
].join('\n')}`;

const manifest = `${JSON.stringify({ version: spec.version, migrations: spec.migrations }, null, 2)}\n`;

const outputs = [
  ['src/schema-data.mjs', js],
  ['server/schema_data.py', py],
  ['migrations/manifest.json', manifest],
];

let drifted = false;
for (const [file, content] of outputs) {
  const url = new URL(file, root);
  if (check) {
    let current = '';
    try {
      current = await readFile(url, 'utf8');
    } catch {
      current = '';
    }
    if (current !== content) {
      console.error(`schema:check: ${file} is out of date`);
      drifted = true;
    }
  } else {
    await writeFile(url, content);
    console.log(`schema: wrote ${file}`);
  }
}

if (drifted) {
  console.error('Run `npm run schema:build` and commit the generated files.');
  process.exit(1);
}
if (check) console.log(`schema:check: generated files match schema v${spec.version}`);
else console.log(`schema: v${spec.version}, ${Object.keys(spec.flight.fields).length} flight fields`);
