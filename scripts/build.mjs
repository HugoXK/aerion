import {cp, mkdir, rm, readFile, readdir} from 'node:fs/promises';
await rm('dist', {recursive: true, force: true});
await mkdir('dist/data', {recursive: true});
await cp('src', 'dist', {recursive: true});
await cp('design', 'dist/design', {recursive: true});
await cp('brand', 'dist/brand', {recursive: true});
await cp('ATTRIBUTION.md', 'dist/ATTRIBUTION.md');
// The browser only fetches these snapshots. Copying all of data/ would ship
// the pinned SPARQL cache and every source manifest as public static assets.
const runtimeData = ['airports.json', 'airports.metadata.json', 'world.json', 'search-index.json'];
for (const file of runtimeData) await cp(`data/${file}`, `dist/data/${file}`);
for (const file of ['index.html', 'app.mjs', 'core.mjs', 'schema.mjs', 'schema-data.mjs', 'import.mjs', 'profile.mjs', 'profile-schema.mjs', 'taxonomy.mjs', 'taxonomy-data.mjs', 'atlas.mjs', 'i18n.mjs', 'style.css', 'tokens.css', 'shell/worlds.mjs', 'shell/nav.mjs', 'shell/command-palette.mjs', 'gallery.html', 'gallery.mjs', 'gallery.css', 'widget.html', 'widget.mjs', 'discovery.mjs', 'storage.mjs', 'offline.mjs', 'sw.js', 'manifest.webmanifest', 'brand/icon-192.png', 'brand/icon-512.png', 'data/airports.json', 'data/airports.metadata.json', 'data/world.json', 'data/search-index.json', 'design/tokens.json', 'design/components.json', 'design/surfaces.json', 'design/motion.json', 'ATTRIBUTION.md']) await readFile(`dist/${file}`);
const unexpected = (await readdir('dist/data')).filter(name => !runtimeData.includes(name));
if (unexpected.length) throw new Error(`runtime bundle contains unsupported data assets: ${unexpected.join(', ')}`);
console.log('Static build complete: dist/');
