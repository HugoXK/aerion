import {cp, mkdir, rm, readFile, readdir, writeFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {dirname, join} from 'node:path';
import {minify} from './minify.mjs';

async function listFiles(dir, prefix = '') {
  const files = [];
  for (const entry of await readdir(dir, {withFileTypes: true})) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...await listFiles(join(dir, entry.name), relative));
    else files.push(relative);
  }
  return files;
}

await rm('dist', {recursive: true, force: true});
await mkdir('dist/data', {recursive: true});
await cp('src', 'dist', {recursive: true});
await cp('design', 'dist/design', {recursive: true});
await cp('brand', 'dist/brand', {recursive: true});
await cp('ATTRIBUTION.md', 'dist/ATTRIBUTION.md');
// The asset pack is fetched on demand, one file at a time, and is never
// precached by the service worker. It ships as plain static files.
await cp('assets', 'dist/assets', {recursive: true});
// The browser only fetches these snapshots. Copying all of data/ would ship
// the pinned SPARQL cache and every source manifest as public static assets.
// The registry packs are fetched on first use and never precached by the
// service worker, so they ship as plain data files.
const runtimeData = ['airports.json', 'airports.metadata.json', 'world.json', 'search-index.json', 'registry/aircraft.json', 'registry/airlines.json', 'registry/index.json', 'catalogue/airlines.json'];
for (const file of runtimeData) {
  await mkdir(dirname(`dist/data/${file}`), {recursive: true});
  await cp(`data/${file}`, `dist/data/${file}`);
}
// src/ keeps its comments for the reader; the browser does not need them. The
// stripped copy is about 24 KB gzip smaller, and every module is parsed again
// before it ships, so a stripper mistake fails the build instead of the page.
const stripped = [];
for (const file of await listFiles('dist')) {
  if (!/\.(mjs|css|html)$/.test(file)) continue;
  const path = join('dist', file);
  const source = await readFile(path, 'utf8');
  const output = minify(file, source);
  if (output === source) continue;
  await writeFile(path, output);
  stripped.push(file);
}
for (const file of stripped.filter(name => name.endsWith('.mjs'))) {
  try {
    execFileSync(process.execPath, ['--check', join('dist', file)], {stdio: 'pipe'});
  } catch (error) {
    throw new Error(`stripped ${file} does not parse: ${error.stderr?.toString().split('\n').slice(0, 4).join(' ')}`);
  }
}

for (const file of ['index.html', 'app.mjs', 'core.mjs', 'domain/assets.mjs', 'domain/catalogue.mjs', 'domain/collection.mjs', 'domain/copy.mjs', 'domain/experience.mjs', 'domain/freshness.mjs', 'domain/geo.mjs', 'domain/registry.mjs', 'domain/report.mjs', 'domain/semantics.mjs', 'domain/wishes.mjs', 'explore.mjs', 'freshness-data.mjs', 'hangar.mjs', 'report.mjs', 'schema.mjs', 'schema-data.mjs', 'import.mjs', 'profile.mjs', 'profile-schema.mjs', 'taxonomy.mjs', 'taxonomy-data.mjs', 'atlas.mjs', 'i18n.mjs', 'style.css', 'noscript.css', 'tokens.css', 'shell/worlds.mjs', 'shell/nav.mjs', 'shell/command-palette.mjs', 'shell/dom.mjs', 'gallery.html', 'gallery.mjs', 'gallery.css', 'widget.html', 'widget.mjs', 'discovery.mjs', 'storage.mjs', 'offline.mjs', 'sw.js', 'manifest.webmanifest', 'brand/icon-192.png', 'brand/icon-512.png', 'data/airports.json', 'data/airports.metadata.json', 'data/world.json', 'data/search-index.json', 'data/registry/aircraft.json', 'data/registry/airlines.json', 'data/registry/index.json', 'data/catalogue/airlines.json', 'assets/manifest.json', 'assets/manifest.sha256.json', 'design/tokens.json', 'design/components.json', 'design/surfaces.json', 'design/motion.json', 'ATTRIBUTION.md']) await readFile(`dist/${file}`);
const shipped = await listFiles('dist/data');
const unexpected = shipped.filter(name => !runtimeData.includes(name));
const missing = runtimeData.filter(name => !shipped.includes(name));
if (unexpected.length) throw new Error(`runtime bundle contains unsupported data assets: ${unexpected.join(', ')}`);
if (missing.length) throw new Error(`runtime bundle is missing data assets: ${missing.join(', ')}`);
console.log(`Static build complete: dist/ (${stripped.length} files shipped without comments)`);
