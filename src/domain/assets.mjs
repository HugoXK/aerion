// Asset registry. The repository ships third-party marks with provenance, so
// most entities have a usable picture; an entity without one is `pending` and
// says why. A missing asset never hides an entity and never blocks a
// collection. Nothing here fetches on its own: the manifest is loaded once and
// every lookup is synchronous afterwards.
//
// A mark is a trademark of its owner and is shown to identify the airline or
// the aircraft; no endorsement is claimed or implied.

export const ASSET_ORIENTATION = Object.freeze({ noseRight: 'nose-right', noseLeft: 'nose-left' });

export const ASSET_REASONS = Object.freeze({
  noPack: '未加载素材包',
  missing: '素材包中没有这个条目',
  orientation: '素材朝向为机头朝左，且未声明可镜像',
  invalid: '素材条目缺少来源或许可声明',
});

/** Variant preference: the full mark first, then its monochrome form, then the icon. */
export const ASSET_VARIANTS = Object.freeze(['logo', 'logoMono', 'icon', 'iconMono']);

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
  return {
    state,
    count: manifest ? Object.keys(manifest.assets).length : 0,
    sources: manifest ? manifest.sources || [] : [],
    policy: manifest ? manifest.policy || '' : '',
  };
}

/** Test seam: forget the loaded pack. */
export function resetAssetManifest() {
  manifest = null;
  state = 'idle';
}

function validEntry(entry) {
  if (!entry || !entry.attribution || !entry.licence) return false;
  if (entry.kind === 'aircraft') return typeof entry.src === 'string' && entry.src.length > 0;
  const variants = entry.variants;
  return Boolean(variants && typeof variants === 'object' && Object.values(variants).some(variant => typeof variant?.src === 'string' && variant.src));
}

function pickVariant(variants, preferred) {
  const order = preferred ? [preferred, ...ASSET_VARIANTS] : ASSET_VARIANTS;
  for (const name of order) {
    const variant = variants[name];
    if (variant?.src) return { name, ...variant };
  }
  return null;
}

/**
 * Asset for one entity. `ready` carries the source, its attribution and the
 * variants it ships; anything else carries the reason it is not shown.
 */
export function assetFor(kind, code, { orientation = ASSET_ORIENTATION.noseRight, variant = 'logo' } = {}) {
  const key = `${kind}:${code}`;
  const base = {
    kind,
    code,
    key,
    src: '',
    variant: '',
    variants: {},
    transparent: false,
    width: 0,
    height: 0,
    mirror: false,
    attribution: '',
    licence: '',
    source: '',
    orientation: '',
    // `light` means the mark is drawn in light ink and needs the inverse plate;
    // `dark` means it reads on paper. A pending asset has no ink at all.
    tone: 'dark',
  };
  if (state !== 'ready' || !manifest) return { ...base, state: 'pending', reason: ASSET_REASONS.noPack };
  const entry = manifest.assets[key];
  if (!entry) return { ...base, state: 'pending', reason: ASSET_REASONS.missing };
  if (!validEntry(entry)) return { ...base, state: 'pending', reason: ASSET_REASONS.invalid };

  if (kind === 'aircraft') {
    const found = {
      ...base,
      src: entry.src,
      transparent: entry.transparent !== false,
      width: entry.w || 0,
      height: entry.h || 0,
      attribution: entry.attribution,
      licence: entry.licence,
      source: entry.source || '',
      orientation: entry.orientation || '',
      tone: entry.tone === 'light' ? 'light' : 'dark',
    };
    if (!entry.orientation || entry.orientation === orientation) return { ...found, state: 'ready' };
    // A nose-left profile is usable only when the pack declares it carries no
    // lettering: mirroring artwork with titles would produce a false image.
    if (entry.orientation === ASSET_ORIENTATION.noseLeft && entry.mirrorable === true) return { ...found, state: 'ready', mirror: true };
    return { ...found, state: 'pending', reason: ASSET_REASONS.orientation };
  }

  const chosen = pickVariant(entry.variants, variant);
  if (!chosen) return { ...base, state: 'pending', reason: ASSET_REASONS.invalid };
  return {
    ...base,
    state: 'ready',
    src: chosen.src,
    variant: chosen.name,
    variants: entry.variants,
    transparent: chosen.transparent !== false,
    width: chosen.w || 0,
    height: chosen.h || 0,
    attribution: entry.attribution,
    licence: entry.licence,
    source: entry.source || '',
    tone: chosen.tone === 'light' ? 'light' : 'dark',
  };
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
