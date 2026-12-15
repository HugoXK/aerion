import { readdir, readFile, writeFile } from 'node:fs/promises';

// The dates the product is allowed to print. A version string such as
// `2026.12.1` is a build label, not a date, so every "数据截止" line reads a
// date a source manifest declares: `latestAvailable` when the source states
// how current it is, `retrievedAt` otherwise. A manifest that declares
// neither contributes no date, and a surface then says the date is unknown
// instead of inventing one.

const directory = 'data/sources';
const target = 'src/freshness-data.mjs';
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const files = (await readdir(directory)).filter(name => name.endsWith('.json')).sort();
const sources = [];
for (const file of files) {
  const parsed = JSON.parse(await readFile(`${directory}/${file}`, 'utf8'));
  const rows = Array.isArray(parsed) ? parsed : parsed.sources || [parsed];
  for (const row of rows) {
    if (!row?.id) throw Error(`${file}: a source needs an id`);
    sources.push({ file, id: row.id, version: row.version || '', latestAvailable: row.latestAvailable || '', retrievedAt: row.retrievedAt || '' });
  }
}

const seen = new Set();
const rows = {};
const undated = [];
for (const source of [...sources].sort((a, b) => a.id.localeCompare(b.id))) {
  if (seen.has(source.id)) throw Error(`duplicate source id ${source.id}`);
  seen.add(source.id);
  const declared = source.latestAvailable && DATE.test(source.latestAvailable)
    ? { date: source.latestAvailable, basis: 'latestAvailable' }
    : source.retrievedAt && DATE.test(source.retrievedAt)
      ? { date: source.retrievedAt, basis: 'retrievedAt' }
      : null;
  if (!declared) {
    undated.push(source.id);
    continue;
  }
  rows[source.id] = { version: source.version, date: declared.date, basis: declared.basis };
}

const output = `// Generated from data/sources/*.json. Do not edit by hand.\n// Run npm run freshness:build after changing a source manifest.\nexport default ${JSON.stringify(rows, null, 2)};\n`;
const summary = `${Object.keys(rows).length} dated sources (${Object.keys(rows).map(id => `${id} ${rows[id].date}`).join(', ')})${undated.length ? ` · undated: ${undated.join(', ')}` : ''}`;

if (process.argv.includes('--check')) {
  let current = '';
  try {
    current = await readFile(target, 'utf8');
  } catch {}
  if (current !== output) {
    console.error('freshness:check: generated file is stale; run npm run freshness:build');
    process.exit(1);
  }
  console.log(`freshness:check: ${summary}`);
} else {
  await writeFile(target, output);
  console.log(`freshness: wrote ${target} · ${summary}`);
}
