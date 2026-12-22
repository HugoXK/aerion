// Build the shipped asset pack and the airline catalogue from the source
// archives.
//
//   node scripts/build-assets.mjs --v4=<dir> --archive=<dir> --planes=<dir> --logos=<dir> [--out=assets] [--catalogue=data/catalogue/airlines.json]
//
// The archives are not in the repository: they carry third-party marks. This
// script copies the variants the product uses, records where every file came
// from and what its checksum is, and refuses to publish a mark whose identity
// was not verified. The generated pack is committed; the sources are not.
//
// Identity rule: an airline mark is published only when its IATA code was
// matched against a name (the vector catalogue, or `match: name+IATA` /
// `source-identity` in the archive). `IATA-only; verify` entries are skipped:
// attaching the wrong mark to an airline would be a data error, not a missing
// picture.
//
// Artwork gates: a file that draws almost nothing is refused (an empty plate
// is not artwork), a mark is never recoloured, the tone of every mark is
// measured so light ink can be placed on the inverse plate, and a vector mark
// is reframed to the box it draws so a plate shows the mark rather than the
// empty artboard around it.
//
// The catalogue is a library, never a denominator: it says which airlines the
// product can name and show, not which airlines are in service.
//
// The library is a passenger library. A cargo-only operator is not listed and
// its mark is not shipped; `scripts/lib/cargo.mjs` holds the curated list and
// the two rules that bound it (registry evidence wins, a name that says cargo
// is excluded).
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { CARGO_ONLY, NON_AIRLINE, curatedEntry, exclusionFor } from './lib/cargo.mjs';
import { clearBackground, decodePng, encodePng, opaqueShare, transparentShare } from './lib/png.mjs';
import { drawnBox, fillsArtboard, framedBox, reframe, viewBoxOf } from './lib/svg.mjs';
import { markTone, pictureTone, vectorTone } from './lib/tone.mjs';

const arg = (name, fallback) => {
  const hit = process.argv.find(item => item.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

const V4 = resolve(arg('v4', join(homedir(), 'Downloads/Aerion_Airline_Vector_Collection_v4')));
const ARCHIVE = resolve(arg('archive', join(homedir(), 'Downloads/Aerion_Global_Asset_Archive')));
const OUT = resolve(arg('out', 'assets'));
const CATALOGUE = resolve(arg('catalogue', 'data/catalogue/airlines.json'));
const REGISTRY = resolve(arg('registry', 'data/registry/airlines.json'));
const GENERATED = arg('date', new Date().toISOString().slice(0, 10));

const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');

// Only reviewed, pinned files enter the pack. Validate before clearing output.
const reviewed = JSON.parse(await readFile(new URL('./lib/reviewed-art.json', import.meta.url)));
const registryTypes = JSON.parse(await readFile('data/registry/aircraft.json')).types;
const planeRoot = arg('planes');
const logoRoot = arg('logos');
if (!planeRoot || !logoRoot) throw new Error('Supply --planes and --logos (see docs/ARTWORK.md)');
for (const [root, entries] of [[planeRoot, reviewed.profiles], [logoRoot, reviewed.logos]]) {
  for (const entry of Object.values(entries)) {
    if (sha256(await readFile(join(root, entry.path))) !== entry.sha256) throw new Error('Unreviewed bytes: ' + entry.path);
  }
}

const SOURCES = {
  vectors: {
    id: 'soaring-symbols',
    name: 'Soaring Symbols',
    version: '0.6.5',
    url: 'https://github.com/soaring-symbols/soaring-symbols',
    licence: 'MIT for the catalogue data; the marks are trademarks of their owners and are included for identification only',
    note: 'Vector logos with colour, mono and dark variants; the mono variants use currentColor. The upstream project honours removal requests from a mark owner.',
    verified: true,
  },
  planes: {
    id: 'planeimgs', name: 'PlaneIMGS', version: '9ed7534f164a087dbb44f7bb53c7d1a92fc3d2aa',
    url: 'https://github.com/abriginets/planeimgs/tree/9ed7534f164a087dbb44f7bb53c7d1a92fc3d2aa',
    licence: 'MIT (see NOTICE); manufacturer marks for identification only',
    note: 'Manufacturer profiles. Edge-connected white paper removed from Airbus illustrations.', verified: false,
  },
  logos: {
    id: 'airlines-logos-dataset', name: 'Airlines Logos Dataset', version: '7b001fb8d5d0a2f875d57b2b5a8a8056b2fbc63a',
    url: 'https://github.com/imgmongelli/airlines-logos-dataset/tree/7b001fb8d5d0a2f875d57b2b5a8a8056b2fbc63a',
    licence: 'MIT per upstream README; airline marks for identification only',
    note: 'Selected by name, ICAO and IATA, then visually reviewed.', verified: false,
  },
  archive: {
    id: 'aerion-asset-archive',
    name: 'Aerion global asset archive',
    version: '2026-12-13',
    url: '',
    licence: 'marks are trademarks of their owners and are included for identification only',
    note: 'Raster operator logos and manufacturer colour profiles collected into a local archive. The upstream licence of the raster logos was not verified; the archive records the identity match only.',
    verified: false,
  },
};

function pngSize(buffer) {
  if (buffer.readUInt32BE(0) !== 0x89504e47) return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

/**
 * A raster mark is published as it is when its background is already
 * transparent. When a flat neutral background touches the border it is
 * cleared, so the mark can sit on a plate of either tone; the mark itself is
 * never recoloured. The result records what happened, because the UI places
 * an opaque mark on a light plate instead of pretending it is transparent.
 *
 * Two gates live here. A file that draws almost nothing is refused: an empty
 * plate is not artwork. And the tone is measured, so a mark drawn in light ink
 * is placed on the inverse plate instead of disappearing on paper.
 */
const MIN_OPAQUE = 0.02;

function prepareRaster(buffer) {
  const size = pngSize(buffer);
  if (!size) return { buffer, size: null, transparent: false, background: 'unknown', usable: false, tone: 'dark' };
  const image = decodePng(buffer);
  if (!image) return { buffer, size, transparent: false, background: 'undecodable', usable: false, tone: 'dark' };
  let prepared;
  if (transparentShare(image) >= 0.05) prepared = { buffer, size, transparent: true, background: 'transparent' };
  else {
    const removed = clearBackground(image);
    if (!removed) prepared = { buffer, size, transparent: false, background: 'opaque' };
    else prepared = { buffer: encodePng(image), size, transparent: transparentShare(image) >= 0.05, background: 'cleared' };
  }
  return { ...prepared, image, usable: opaqueShare(image) >= MIN_OPAQUE, tone: markTone(image) };
}

// Only trim fully transparent rows and columns. Preserve shadows and antialiasing.
function frameLogo(prepared) {
  const { width, height, data } = prepared.image;
  let left = width, top = height, right = -1, bottom = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!data[4 * (y * width + x) + 3]) continue;
      left = Math.min(left, x);
      top = Math.min(top, y);
      right = Math.max(right, x);
      bottom = Math.max(bottom, y);
    }
  }
  const w = right - left + 1, h = bottom - top + 1;
  if (w >= width * 0.88 && h >= height * 0.88) return prepared;
  const pixels = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    const start = 4 * ((y + top) * width + left);
    data.copy(pixels, y * w * 4, start, start + w * 4);
  }
  return prepareRaster(encodePng({ width: w, height: h, data: pixels }));
}

const VARIANTS = [
  ['logo', 'logo.svg'],
  ['logoMono', 'logo-mono.svg'],
  ['icon', 'icon.svg'],
  ['iconMono', 'icon-mono.svg'],
];

const checksums = {};
let bytesTotal = 0;

async function writeAsset(buffer, to, relative) {
  await mkdir(join(to, '..'), { recursive: true });
  await writeFile(to, buffer);
  checksums[relative] = { bytes: buffer.length, sha256: sha256(buffer) };
  bytesTotal += buffer.length;
  return buffer;
}

async function main() {
  if (!existsSync(V4)) throw new Error(`vector collection not found: ${V4}`);
  if (!existsSync(ARCHIVE)) throw new Error(`archive not found: ${ARCHIVE}`);

  await rm(OUT, { recursive: true, force: true });
  await mkdir(OUT, { recursive: true });

  const manifest = {
    format: 'aerion-asset-pack-v1',
    generated: GENERATED,
    policy:
      'Marks are trademarks of their owners and are shown to identify the airline or the aircraft. No endorsement is claimed or implied. A missing mark never hides an entity and never blocks a collection. The pack is a passenger library: a cargo-only operator is not shipped.',
    sources: Object.values(SOURCES),
    assets: {},
  };

  // ---------------------------------------------------------------- airlines
  const v4 = JSON.parse(await readFile(join(V4, 'airlines.json'), 'utf8'));
  const archive = JSON.parse(await readFile(join(ARCHIVE, 'manifest.json'), 'utf8'));

  // Registry evidence: a code the active registry lists as an observed
  // passenger carrier is never excluded from the library, whatever the curated
  // cargo list says.
  const registry = existsSync(REGISTRY) ? JSON.parse(await readFile(REGISTRY, 'utf8')) : { airlines: [] };
  const evidence = new Set(
    (registry.airlines || [])
      .filter(airline => airline.included !== false)
      .map(airline => String(airline.iata || airline.code || '').toUpperCase())
      .filter(Boolean),
  );

  const taken = new Map(); // IATA -> source id
  const rows = [];
  const excluded = [];
  const seenCodes = new Set();
  const staleCurated = new Set();
  const skip = { noCode: 0, unverified: 0, duplicate: 0, noFile: 0, unusable: 0, cargo: 0, notAirline: 0 };
  let reframed = 0;
  let unmeasured = 0;

  // The passenger-library rule, applied where an entry would be published.
  // The sources can carry two operators under one code, so the decision is made
  // per entry that passed its identity gate, never per code.
  const notPassenger = (code, name) => {
    const curated = curatedEntry(code);
    if (curated && curated[0].toLowerCase() !== String(name || '').toLowerCase()) staleCurated.add(code);
    const exclusion = exclusionFor(code, name, evidence);
    if (!exclusion) return false;
    skip[exclusion.kind === 'cargo' ? 'cargo' : 'notAirline']++;
    excluded.push({ code, name, kind: exclusion.kind, reason: exclusion.reason });
    return true;
  };

  const publishAirline = async ({ code, name, meta, source, dir, files }) => {
    if (notPassenger(code, name)) return false;
    // IATA codes are reused. A matching designator alone must never win
    // over a different ICAO operator, even if the candidate is a vector.
    const owner = registry.airlines.find(row => row.code === code);
    if (Object.hasOwn(reviewed.quarantine, code) || (owner?.icao && meta.icao && owner.icao !== meta.icao)) {
      skip.unverified++;
      return false;
    }
    const variants = {};
    for (const [variant, from, file] of files) {
      if (!existsSync(from)) continue;
      const relative = `assets/airlines/${code}/${file}`;
      const source = await readFile(from);
      if (file.endsWith('.png')) {
        let prepared = prepareRaster(source);
        if (prepared.usable && prepared.transparent) prepared = frameLogo(prepared);
        // A file that draws almost nothing is not a mark: publishing it would
        // show an empty plate and call it artwork.
        if (!prepared.usable) {
          skip.unusable++;
          continue;
        }
        await writeAsset(prepared.buffer, join(OUT, 'airlines', code, file), relative);
        variants[variant] = {
          src: relative,
          ...(prepared.size ? { w: prepared.size.width, h: prepared.size.height } : {}),
          transparent: prepared.transparent,
          ...(prepared.background === 'cleared' ? { background: 'cleared' } : {}),
          ...(prepared.tone === 'light' ? { tone: 'light' } : {}),
        };
      } else {
        // A vector mark is reframed to the box it draws, so a plate shows the
        // mark instead of the empty artboard around it: the supplied set draws
        // a wordmark inside a square. Only the `viewBox` changes, never a
        // coordinate and never a colour, and a file that cannot be measured
        // with certainty is shipped untouched.
        const original = source.toString('utf8');
        const artboard = viewBoxOf(original);
        const drawn = artboard ? drawnBox(original) : null;
        let text = original;
        let framed = false;
        if (!drawn) unmeasured++;
        if (artboard && drawn && !fillsArtboard(drawn, artboard)) {
          const target = framedBox(drawn, artboard);
          const next = target ? reframe(original, target) : null;
          if (next) {
            text = next;
            framed = true;
            reframed++;
          }
        }
        await writeAsset(Buffer.from(text, 'utf8'), join(OUT, 'airlines', code, file), relative);
        const box = viewBoxOf(text);
        variants[variant] = {
          src: relative,
          transparent: true,
          ...(box ? { w: Number(box.width.toFixed(4)), h: Number(box.height.toFixed(4)) } : {}),
          ...(framed ? { framed: true, sourceViewBox: [artboard.x, artboard.y, artboard.width, artboard.height].join(' ') } : {}),
          ...(vectorTone(text) === 'light' ? { tone: 'light' } : {}),
        };
      }
    }
    if (!variants.logo && !variants.icon) {
      skip.noFile++;
      return false;
    }
    manifest.assets[`airline:${code}`] = {
      kind: 'airline',
      code,
      name,
      source: source.id,
      attribution: `${name} — mark of its owner`,
      licence: 'trademark-identification',
      variants,
    };
    taken.set(code, source.id);
    rows.push({ code, name, source: source.id, mark: true, ...meta });
    return true;
  };

  // 1. the vector collection, which carries the variants the UI needs
  for (const airline of v4) {
    const code = String(airline.iata || '').toUpperCase();
    if (!code) {
      skip.noCode++;
      continue;
    }
    seenCodes.add(code);
    if (taken.has(code)) {
      skip.duplicate++;
      continue;
    }
    const slug = airline.slug || (airline.asset ? airline.asset.split('/')[1] : '');
    const dir = slug ? join(V4, 'airlines', slug) : '';
    if (!dir || !existsSync(dir)) {
      skip.noFile++;
      continue;
    }
    await publishAirline({
      code,
      name: airline.name,
      meta: {
        icao: airline.icao || '',
        country: airline.country || '',
        alliance: airline.alliance || '',
        hubs: airline.hubs || [],
        model: airline.business_model || '',
        flagCarrier: airline.flag_carrier === true,
        founded: airline.founded || null,
        website: airline.website || '',
        color: airline.branding?.primary_color || '',
        match: 'catalogue',
      },
      source: SOURCES.vectors,
      dir,
      files: VARIANTS.map(([variant, file]) => [variant, join(dir, file), file]),
    });
  }

  for (const [code, mark] of Object.entries(reviewed.logos)) {
    const entity = registry.airlines.find(row => row.codeType === 'iata' && row.code === code);
    if (!entity || entity.icao !== mark.icao || (mark.entity && entity.identity?.entity !== mark.entity) || entity.name !== mark.name || taken.has(code)) {
      throw new Error('Recheck airline identity: ' + code);
    }
    await publishAirline({
      code, name: mark.name, meta: { icao: mark.icao, match: 'name+iata' },
      source: SOURCES.logos, files: [['logo', join(logoRoot, mark.path), 'logo.png']],
    });
  }

  // 2. the archive fills the gaps with verified matches only
  for (const airline of archive.airlines || []) {
    const code = String(airline.iata || '').toUpperCase();
    if (!code || taken.has(code)) continue;
    seenCodes.add(code);
    if (!['name+IATA', 'source-identity'].includes(airline.match)) {
      skip.unverified++;
      continue;
    }
    if (!airline.image) {
      skip.noFile++;
      continue;
    }
    const from = join(ARCHIVE, airline.image);
    if (!existsSync(from)) {
      skip.noFile++;
      continue;
    }
    const isSvg = airline.image.endsWith('.svg');
    const file = isSvg ? airline.image.split('/').pop() : 'logo.png';
    await publishAirline({
      code,
      name: airline.name,
      meta: {
        icao: airline.icao || '',
        country: airline.country || '',
        alliance: airline.alliance || '',
        hubs: [],
        model: airline.business_model || '',
        flagCarrier: false,
        founded: null,
        website: '',
        color: '',
        match: airline.match === 'source-identity' ? 'source-identity' : 'name+iata',
      },
      source: SOURCES.archive,
      dir: ARCHIVE,
      files: [['logo', from, file]],
    });
  }

  // ---------------------------------------------------------------- aircraft
  let aircraftPublished = 0;
  const profiles = new Map((archive.aircraft || []).map(type => [type.code, type]));
  for (const [code, profile] of Object.entries(reviewed.profiles)) {
    if (!registryTypes.some(row => row.code === code && row.name === profile.name)) throw new Error('Recheck aircraft: ' + code);
    profiles.set(code, { code, name: profile.name, art: profile.path, reviewed: true });
  }
  for (const type of profiles.values()) {
    if (!type.art) continue;
    const from = join(type.reviewed ? planeRoot : ARCHIVE, type.art);
    if (!existsSync(from)) continue;
    const code = String(type.code).toUpperCase();
    const relative = `assets/aircraft/${code}.png`;
    let bytes = await readFile(from);
    if (type.reviewed && type.art.startsWith('images/airbus/')) {
      const image = decodePng(bytes);
      // A loose tolerance erases pale fuselage details along the skyline.
      if (!clearBackground(image, { tolerance: 3 })) throw new Error('No paper removed: ' + code);
      bytes = encodePng(image);
    }
    const prepared = prepareRaster(bytes);
    if (!prepared.usable) {
      skip.unusable++;
      continue;
    }
    await writeAsset(prepared.buffer, join(OUT, 'aircraft', `${code}.png`), relative);
    const size = prepared.size;
    const tone = pictureTone(prepared.image);
    manifest.assets[`aircraft:${code}`] = {
      kind: 'aircraft',
      code,
      name: type.name || code,
      src: relative,
      ...(size ? { w: size.width, h: size.height } : {}),
      transparent: prepared.transparent,
      ...(prepared.background === 'cleared' ? { background: 'cleared' } : {}),
      tone,
      orientation: 'nose-right',
      mirrorable: false,
      source: type.reviewed ? SOURCES.planes.id : SOURCES.archive.id,
      attribution: `${type.name || code} — manufacturer colour profile`,
      licence: 'trademark-identification',
    };
    aircraftPublished++;
  }

  await writeFile(join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 1) + '\n');
  await writeFile(
    join(OUT, 'manifest.sha256.json'),
    JSON.stringify({ format: 'aerion-asset-checksums-v1', generated: GENERATED, files: checksums }, null, 1) + '\n',
  );

  // --------------------------------------------------------------- catalogue
  rows.sort((a, b) => a.code.localeCompare(b.code));
  excluded.sort((a, b) => a.code.localeCompare(b.code));
  const catalogue = {
    format: 'aerion-catalogue-v1',
    generated: GENERATED,
    scope:
      '客运航司素材目录：产品能够命名并展示标志的客运航司（含包机）。它不是完成度分母，也不证明任何一家航司当前在营。纯货运承运人与非航司运营人不收录。',
    notices: [
      'A catalogue entry is an identity, not evidence of current service: the operating status of every entry is unverified.',
      'Entries from the vector collection carry the catalogue record (IATA, ICAO, country, alliance, hubs, model); archive entries carry a name and IATA match only.',
      'A collected airline outside the active denominator is shown as collected and never counted in the completion ratio.',
      'The library is passenger-only: a cargo-only operator is neither listed nor shipped. The curated list and the rules that bound it are in scripts/lib/cargo.mjs, and a code the active registry lists as an observed passenger carrier is never excluded.',
    ],
    exclusions: {
      policy: 'cargo-only-and-non-airline',
      count: excluded.length,
      codes: [...new Set(excluded.map(entry => entry.code))].sort(),
      note: '纯货运承运人与非航司运营人不进入客运素材目录；逐项理由见 scripts/lib/cargo.mjs。同一 IATA 代码下若另有客运航司，代码仍收录该客运航司。',
      entries: excluded.map(entry => ({ code: entry.code, name: entry.name, kind: entry.kind, reason: entry.reason })),
    },
    sources: Object.values(SOURCES),
    rows,
  };
  await mkdir(join(CATALOGUE, '..'), { recursive: true });
  await writeFile(CATALOGUE, JSON.stringify(catalogue, null, 1) + '\n');

  // A curated line the sources no longer support is reported, so the list can
  // be pruned instead of silently rotting.
  const unseen = [...Object.keys(CARGO_ONLY), ...Object.keys(NON_AIRLINE)].filter(code => !seenCodes.has(code));
  if (unseen.length) console.warn(`cargo list: ${unseen.length} curated code(s) not in the sources: ${unseen.join(' ')}`);
  const renamed = [...staleCurated].filter(code => !excluded.some(entry => entry.code === code));
  if (renamed.length) console.warn(`cargo list: ${renamed.length} curated code(s) the sources name differently: ${renamed.join(' ')}`);

  const airlines = Object.values(manifest.assets).filter(asset => asset.kind === 'airline');
  const withMono = airlines.filter(asset => asset.variants.logoMono || asset.variants.iconMono).length;
  const svg = airlines.filter(asset => asset.variants.logo?.src.endsWith('.svg')).length;
  const raster = airlines.filter(asset => asset.variants.logo?.src.endsWith('.png'));
  const opaque = raster.filter(asset => asset.variants.logo.transparent === false).length;
  const cleared = raster.filter(asset => asset.variants.logo.background === 'cleared').length;
  console.log(`assets: ${airlines.length} airlines (${svg} vector, ${raster.length} raster; ${withMono} with a mono variant), ${aircraftPublished} aircraft`);
  console.log(`raster: ${raster.length - opaque} transparent, ${cleared} with a cleared white background, ${opaque} opaque`);
  console.log(`vector: ${reframed} variant(s) reframed to the box they draw · ${unmeasured} shipped as supplied because they could not be measured`);
  console.log(`catalogue: ${rows.length} airlines -> ${CATALOGUE}`);
  console.log(`skipped: ${JSON.stringify(skip)}`);
  console.log(`library: ${excluded.length} entr${excluded.length === 1 ? 'y' : 'ies'} kept out as cargo-only or not an airline`);
  console.log(`pack: ${OUT} · ${(bytesTotal / 1048576).toFixed(1)} MB in ${Object.keys(checksums).length} files`);
}

main().catch(error => {
  console.error(error.message);
  process.exit(1);
});
