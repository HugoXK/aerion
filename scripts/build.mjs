import {cp, mkdir, rm, readFile, readdir} from 'node:fs/promises';
import {dirname, join} from 'node:path';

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
for (const file of ['index.html', 'app.mjs', 'core.mjs', 'domain/assets.mjs', 'domain/catalogue.mjs', 'domain/collection.mjs', 'domain/geo.mjs', 'domain/registry.mjs', 'domain/semantics.mjs', 'domain/wishes.mjs', 'explore.mjs', 'hangar.mjs', 'schema.mjs', 'schema-data.mjs', 'import.mjs', 'profile.mjs', 'profile-schema.mjs', 'taxonomy.mjs', 'taxonomy-data.mjs', 'atlas.mjs', 'i18n.mjs', 'style.css', 'noscript.css', 'tokens.css', 'shell/worlds.mjs', 'shell/nav.mjs', 'shell/command-palette.mjs', 'shell/dom.mjs', 'gallery.html', 'gallery.mjs', 'gallery.css', 'widget.html', 'widget.mjs', 'discovery.mjs', 'storage.mjs', 'offline.mjs', 'sw.js', 'manifest.webmanifest', 'brand/icon-192.png', 'brand/icon-512.png', 'data/airports.json', 'data/airports.metadata.json', 'data/world.json', 'data/search-index.json', 'data/registry/aircraft.json', 'data/registry/airlines.json', 'data/registry/index.json', 'data/catalogue/airlines.json', 'assets/manifest.json', 'assets/manifest.sha256.json', 'design/tokens.json', 'design/components.json', 'design/surfaces.json', 'design/motion.json', 'ATTRIBUTION.md']) await readFile(`dist/${file}`);
const shipped = await listFiles('dist/data');
const unexpected = shipped.filter(name => !runtimeData.includes(name));
const missing = runtimeData.filter(name => !shipped.includes(name));
if (unexpected.length) throw new Error(`runtime bundle contains unsupported data assets: ${unexpected.join(', ')}`);
if (missing.length) throw new Error(`runtime bundle is missing data assets: ${missing.join(', ')}`);
console.log('Static build complete: dist/');
