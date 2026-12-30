import { buildDirectHistory } from './lib/direct-history.mjs';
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
// The production workspace has one shell. The retired document is a test
// fixture outside src and cannot be selected by an environment variable.
const worker = await readFile('src/sw.js', 'utf8');
const shellList = worker.match(/const SHELL = \[([\s\S]*?)\];/);
if (!shellList) throw Error('src/sw.js must declare SHELL');
const shell = [...shellList[1].matchAll(/'([^']+)'/g)]
  .map(entry => entry[1].replace(/^\.\//, ''))
  .filter(Boolean);
const publicFiles = new Set([...shell, 'sw.js', 'tokens.css', 'style.css', 'noscript.css',
  'gallery.html', 'gallery.mjs', 'gallery.css', 'admin.html', 'admin.mjs', 'admin.css',
  'widget.html', 'widget.mjs', 'passport.html', 'passport.mjs', 'passport.css']);
for (const file of publicFiles) {
  if (file.startsWith('data/') || file.startsWith('brand/')) continue;
  await mkdir(dirname('dist/' + file), { recursive: true });
  await cp('src/' + (file === 'index.html' ? 'next.html' : file), 'dist/' + file);
}
await writeFile('dist/direct-history.json', JSON.stringify(await buildDirectHistory()));
console.log('Aerion entry: atelier');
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
const runtimeData = ['airports.json', 'airports.retired.json', 'airports.metadata.json', 'world.json', 'search-index.json', 'registry/aircraft.json', 'registry/airlines.json', 'registry/index.json', 'catalogue/airlines.json', 'library/passenger-library.json'];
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

// Everything the service worker precaches must exist in the bundle: a shell
// entry that 404s leaves the offline page without that file, and nothing else
// would notice. The list is read from sw.js itself, so a new shell file cannot
// be added without this check. The second list is what ships but is never
// precached: the gallery, the operator console, the widget, the design
// contract and the asset index.
const notPrecached = ['noscript.css', 'gallery.html', 'gallery.mjs', 'gallery.css', 'admin.html', 'admin.mjs', 'admin.css', 'widget.html', 'widget.mjs', 'passport.html', 'passport.mjs', 'passport.css', 'passport-view.mjs', 'assets/manifest.json', 'assets/manifest.sha256.json', 'design/tokens.json', 'design/components.json', 'design/surfaces.json', 'design/motion.json', 'data/search-index.json', 'data/registry/aircraft.json', 'data/registry/airlines.json', 'data/registry/index.json', 'data/library/passenger-library.json', 'ATTRIBUTION.md'];
for (const file of new Set([...shell, ...notPrecached])) await readFile(`dist/${file}`);
const shipped = await listFiles('dist/data');
const unexpected = shipped.filter(name => !runtimeData.includes(name));
const missing = runtimeData.filter(name => !shipped.includes(name));
if (unexpected.length) throw new Error(`runtime bundle contains unsupported data assets: ${unexpected.join(', ')}`);
if (missing.length) throw new Error(`runtime bundle is missing data assets: ${missing.join(', ')}`);
console.log(`Static build complete: dist/ (${stripped.length} files shipped without comments)`);
