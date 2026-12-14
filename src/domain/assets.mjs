// Asset registry. The repository ships no third-party airline marks and no
// manufacturer artwork, so the honest default for every entity is `pending`.
// A local, git-ignored asset pack may provide marks and side profiles with
// provenance; a missing asset never hides an entity and never blocks a
// collection. Nothing here fetches on its own: the manifest is loaded once and
// every lookup is synchronous afterwards.

export const ASSET_ORIENTATION = Object.freeze({ noseRight: 'nose-right', noseLeft: 'nose-left' });

export const ASSET_REASONS = Object.freeze({
  noPack: '未加载本地素材包',
  missing: '素材包中没有这个条目',
  orientation: '素材朝向为机头朝左，且未声明可镜像',
  invalid: '素材条目缺少来源或许可声明',
});

let manifest = null;
let state = 'idle'; // idle | ready | missing | error

export async function loadAssetManifest(url = 'assets/manifest.json') {
  try {
    const response = await fetch(url, { headers: { Accept: 'application/json' } });
    if (response.status === 404) {
      state = 'missing';
      manifest = null;
      return { state, count: 0 };
    }
    if (!response.ok) throw new Error(String(response.status));
    const parsed = await response.json();
    if (parsed?.format !== 'aerion-asset-pack-v1' || typeof parsed.assets !== 'object') throw new Error('format');
    manifest = parsed;
    state = 'ready';
    return { state, count: Object.keys(manifest.assets).length };
  } catch {
    state = 'error';
    manifest = null;
    return { state, count: 0 };
  }
}

export function assetManifestState() {
  return { state, count: manifest ? Object.keys(manifest.assets).length : 0 };
}

/** Test seam: forget the loaded pack. */
export function resetAssetManifest() {
  manifest = null;
  state = 'idle';
}

function validEntry(entry) {
  return Boolean(entry && typeof entry.src === 'string' && entry.attribution && entry.licence);
}

/**
 * Asset for one entity. `ready` carries the source and its attribution;
 * anything else carries the reason it is not shown.
 */
export function assetFor(kind, code, { orientation = ASSET_ORIENTATION.noseRight } = {}) {
  const key = `${kind}:${code}`;
  const base = { kind, code, key, src: '', mirror: false, attribution: '', licence: '', orientation: '' };
  if (state !== 'ready' || !manifest) return { ...base, state: 'pending', reason: ASSET_REASONS.noPack };
  const entry = manifest.assets[key];
  if (!entry) return { ...base, state: 'pending', reason: ASSET_REASONS.missing };
  if (!validEntry(entry)) return { ...base, state: 'pending', reason: ASSET_REASONS.invalid };
  const found = { ...base, src: entry.src, attribution: entry.attribution, licence: entry.licence, orientation: entry.orientation || '' };
  if (kind !== 'aircraft' || !entry.orientation || entry.orientation === orientation) return { ...found, state: 'ready' };
  // A nose-left profile is usable only when the pack declares it carries no
  // lettering: mirroring artwork with titles would produce a false image.
  if (entry.orientation === ASSET_ORIENTATION.noseLeft && entry.mirrorable === true) return { ...found, state: 'ready', mirror: true };
  return { ...found, state: 'pending', reason: ASSET_REASONS.orientation };
}

/** Typographic stand-in used whenever no asset is ready. */
export function monogram(kind, entity) {
  if (!entity) return { text: '—', label: '未知' };
  if (kind === 'airline') return { text: (entity.code || entity.iata || entity.name || '').slice(0, 2).toUpperCase(), label: entity.name || entity.code || '' };
  if (kind === 'aircraft') return { text: (entity.code || '').slice(0, 4).toUpperCase(), label: entity.name || entity.code || '' };
  if (kind === 'airport') return { text: (entity.code || '').slice(0, 3).toUpperCase(), label: entity.name || entity.code || '' };
  const words = String(entity.name || entity.label || '').split(/\s+/).filter(Boolean);
  return { text: words.slice(0, 2).map(word => word[0]?.toUpperCase() || '').join('') || '—', label: entity.name || entity.label || '' };
}

/**
 * Published dimensions for a type, when the registry has them. A dimension
 * plate is a scale comparison, not a picture of the aircraft.
 */
export function dimensionPlate(type) {
  const dims = type?.dims;
  if (!dims || !(dims.length > 0) || !(dims.span > 0)) return null;
  return { length: dims.length, span: dims.span, height: dims.height || 0, unit: 'm', source: dims.source || 'registry' };
}
