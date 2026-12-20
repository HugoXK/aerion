import { assetFor, assetManifestState, loadAssetManifest } from '../domain/assets.mjs';
import { variant, airline } from '../domain/registry.mjs';
import { t } from './messages.mjs';

// Coordinates are measured on the source plate. Each mask belongs to one
// geometry, independently of the carrier. A different image needs review.
// [width,height, cabin top, cabin bottom, tail centre x/y, mark size,
//  wing path, nose title left, title width, cockpit left]
const masks = new Map([
  ['A20N', [271,82,42,72,23,27,16,'M101 29 L108 29 L129 48 L190 64 L190 82 L161 82 L160 70 L126 67Z',175,47,246]],
  ['A21N', [324,82,42,72,23,27,16,'M119 29 L126 29 L147 48 L212 64 L212 82 L183 82 L182 70 L145 67Z',221,47,300]],
  ['A339', [474,113,58,102,41,37,24,'M145 41 L155 41 L266 81 L320 83 L320 113 L277 113 L275 95 L225 93Z',336,73,445]],
  ['B38M', [245,75,43,69,25,28,15,'M87 32 L94 32 L112 48 L166 59 L166 75 L143 75 L141 66 L109 64Z',170,43,223]],
  ['B39M', [259,75,43,69,25,28,15,'M92 32 L99 32 L119 48 L173 59 L173 75 L149 75 L147 66 L115 64Z',177,43,236]],
  ['BCS1', [255,79,43,70,27,27,16,'M90 38 L99 38 L118 49 L182 62 L182 79 L156 79 L155 68 L118 65Z',172,43,231]],
  ['BCS3', [276,77,40,68,28,26,16,'M99 37 L107 37 L129 48 L190 60 L190 77 L164 77 L164 66 L128 63Z',186,43,251]],
  ['B789', [403,112,56,95,48,40,23,'M122 36 L134 36 L222 73 L269 74 L269 105 L233 105 L231 87 L192 84Z',276,63,371]],
  ['B788', [363,102,54,91,43,37,22,'M103 33 L110 33 L196 69 L247 72 L247 101 L213 101 L213 86 L166 81Z',258,53,333]],
  ['B78X', [448,113,59,97,57,42,23,'M148 39 L158 39 L247 77 L292 78 L292 106 L255 106 L253 90 L215 86Z',308,66,402]],
  ['A359', [506,124,64,106,44,40,26,'M153 42 L160 42 L270 83 L312 87 L312 122 L264 122 L264 97 L207 93Z',342,78,477]],
  ['A35K', [542,121,62,105,41,39,26,'M167 40 L176 40 L291 81 L347 85 L347 121 L299 121 L299 97 L228 91Z',374,78,512]],
]);

// A schematic operator colour study. It is never a registration, a special
// paint scheme or an assertion that an operator flies a particular type.
export const finishes = new Map([
  ['MU', { tail: '#f3f6f9', belly: '#bcc7d0', stripe: null }],
  ['CZ', { tail: '#0095ce', belly: '#90c7e2', stripe: '#16376e' }],
  ['CX', { tail: '#006064', belly: '#bad2d5', stripe: null, mono: true }],
]);

export function planFor(leg) {
  if (leg?.status !== 'scheduled') return null;
  // Resolve only explicit equipment. The legacy form also accepts an
  // aircraft in the actual slot on a scheduled leg. Never rewrite that leg.
  const recorded = leg.aircraftPlanned || leg.aircraftActual;
  if (!recorded) return null;
  const type = variant(recorded)?.code || recorded;
  const operator = airline(leg.operatingCarrier)?.code || leg.operatingCarrier;
  return { type, finish: masks.has(type) && finishes.has(operator) ? operator : '' };
}

export function flightLabel(leg) {
  const carrier = leg.marketingCarrier || leg.operatingCarrier || '';
  const number = leg.flightNumber || '';
  if (!number || !carrier || number.startsWith(carrier) || !/^\d+[A-Z]?$/.test(number)) return number || carrier;
  return carrier + number;
}

export function hasMask(type) {
  return masks.has(type);
}

let manifest;
export function ensureAssets() {
  if (assetManifestState().state === 'ready') return Promise.resolve();
  if (!manifest) manifest = loadAssetManifest().finally(() => { manifest = null; });
  return manifest;
}

async function decoded(asset) {
  if (asset.state !== 'ready' || !/^assets\/(airlines|aircraft)\//.test(asset.src)) throw Error('Missing asset');
  const img = new Image();
  img.src = asset.src;
  await img.decode();
  return img;
}

// Paint into the original alpha silhouette. Restore the real wing, engine
// and cockpit from the plate after painting. Never mutate an archive asset.
async function paint(image, type, code) {
  const [w,h,top,bottom,x,y,size,wing,title,width,cockpit] = masks.get(type);
  if (w !== image.naturalWidth || h !== image.naturalHeight) throw Error('Profile dimensions changed');
  const scheme = finishes.get(code);
  const [icon,logo] = await Promise.all([
    decoded(assetFor('airline', code, {variant: scheme.mono ? 'iconMono' : 'icon'})),
    decoded(assetFor('airline', code)),
  ]);
  const canvas = document.createElement('canvas');
  canvas.width = 2*w;
  canvas.height = 2*h;
  const ctx = canvas.getContext('2d');
  ctx.scale(2,2);
  ctx.drawImage(image,0,0);
  ctx.globalCompositeOperation = 'source-atop';
  ctx.fillStyle = scheme.tail;
  ctx.fillRect(0,0,w,top+1);
  if (scheme.mono) ctx.filter = 'brightness(0) invert(1)';
  ctx.drawImage(icon,x-size/2,y-size/2,size,size);
  ctx.filter = 'none';
  const depth = bottom-top;
  const body = ctx.createLinearGradient(0,top,0,bottom);
  for (const [stop,colour] of [[0,'#e4edf2'],[0.2,'#fff'],[0.53,'#e9eff3'],[0.78,scheme.belly],[1,'#536578']])
    body.addColorStop(stop,colour);
  ctx.fillStyle = body;
  ctx.fillRect(0,top,w,h-top);
  if (scheme.stripe) {
    ctx.fillStyle = scheme.stripe;
    ctx.fillRect(0,top+depth*0.6,w,depth*0.09);
  }
  // Retain the original spacing of dark passenger windows.
  ctx.save();
  ctx.beginPath();
  ctx.rect(w*0.24,top+depth*0.30,cockpit-w*0.24,depth*0.14);
  ctx.clip();
  ctx.drawImage(image,0,0);
  ctx.restore();
  ctx.drawImage(logo,title,top+depth*0.04,width,depth*0.31);
  ctx.save();
  const details = new Path2D(wing);
  details.rect(cockpit,top,w-cockpit,depth*0.42);
  ctx.clip(details);
  ctx.drawImage(image,0,0);
  ctx.restore();
  return canvas;
}

export async function profile(type, finish = '') {
  const image = await decoded(assetFor('aircraft', type));
  if (masks.has(type) && finishes.has(finish)) {
    try {
      const painted = await paint(image,type,finish);
      painted.dataset.finish = finish;
      painted.setAttribute('role','img');
      painted.setAttribute('aria-label', type + ' · ' + finish + ' · ' + t('航司配色示意'));
      return painted;
    } catch { /* Missing carrier mark or changed geometry: keep the manufacturer plate. */ }
  }
  image.alt = type + ' · ' + t('原厂涂装');
  return image;
}

export async function park(container, plan, signal) {
  container.hidden = true;
  container.replaceChildren();
  delete container.dataset.art;
  if (!plan || signal.aborted) return false;
  await ensureAssets();
  if (signal.aborted) return false;
  try {
    const plane = await profile(plan.type, plan.finish);
    if (signal.aborted) return;
    const caption = document.createElement('figcaption');
    const code = plane.dataset.finish;
    // Record which artwork is shown so the details view can state its
    // provenance instead of implying a livery or fleet membership.
    container.dataset.art = code ? 'operator' : 'factory';
    caption.textContent = plan.type + ' · ' + (code ? code + ' · ' + t('航司配色示意') : t('原厂侧视图'));
    container.replaceChildren(plane, caption);
    container.hidden = false;
    return true;
  } catch {
    container.dataset.art = 'missing';
    return false;
  }
}
