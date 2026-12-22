import { assetFor, assetManifestState, loadAssetManifest } from '../domain/assets.mjs';
import { variant, airline } from '../domain/registry.mjs';
import { t } from './messages.mjs';

// Coordinates are measured on the source plate. Each mask belongs to one
// geometry, independently of the carrier. A different image needs review.
// [width,height, cabin top, cabin bottom, tail centre x/y, mark size,
//  wing path, nose title left, title width, cockpit left]
const masks = new Map([
  ['A20N', [1000,301,155,268,85,96,60,'M356 90 L388 90 L461 173 L704 230 L705 301 L577 301 L570 258 L457 246Z',702,158,910]],
  ['A21N', [1000,255,132,227,73,82,51,'M343 77 L367 77 L441 152 L657 196 L657 255 L557 255 L550 222 L430 211Z',670,154,926]],
  ['A332', [1000,275,157,254,82,99,58,'M308 120 L329 120 L524 207 L700 215 L700 275 L610 275 L590 250 L465 238Z',707,166,940]],
  ['A333', [1000,243,132,222,73,85,52,'M321 98 L343 98 L525 179 L688 189 L688 243 L595 243 L578 219 L468 207Z',704,167,947]],
  ['A339', [1000,240,126,217,80,82,52,'M292 84 L316 84 L536 169 L689 181 L689 240 L590 240 L576 211 L463 196Z',700,160,941]],
  ['A342', [1000,258,141,241,85,92,55,'M281 99 L301 99 L517 183 L703 200 L703 258 L424 258 L380 191Z',708,164,940]],
  ['A343', [1000,241,132,225,76,86,52,'M293 93 L311 93 L510 177 L680 188 L680 241 L419 241 L400 182Z',701,158,944]],
  ['A346', [1000,211,116,195,63,73,44,'M321 85 L340 85 L503 152 L655 162 L655 211 L422 211 L402 159Z',690,149,952]],
  ['A359', [999,244,126,219,79,81,52,'M266 74 L299 74 L514 165 L659 179 L659 244 L550 244 L539 213 L406 191Z',687,159,944]],
  ['A35K', [999,222,115,199,71,74,47,'M287 70 L313 70 L521 149 L661 162 L661 222 L554 222 L540 194 L419 176Z',689,150,950]],
  ['BCS1', [840,260,142,232,95,88,52,'M296 116 L319 116 L396 161 L614 203 L614 260 L507 260 L500 223 L387 210Z',581,130,761]],
  ['BCS3', [929,260,142,232,95,88,52,'M331 116 L354 116 L430 161 L659 203 L659 260 L554 260 L540 222 L419 210Z',636,139,846]],
  ['E145', [940,321,160,228,124,126,37,'M151 173 L361 173 L535 207 L601 240 L151 248Z',620,120,825]],
  ['E170', [940,321,176,274,135,123,49,'M345 139 L366 139 L490 213 L650 228 L650 299 L494 299 L406 234Z',668,124,825]],
  ['E175', [940,321,166,263,128,115,48,'M320 123 L348 123 L483 201 L634 218 L634 290 L479 290 L402 228Z',660,125,827]],
  ['E190', [940,321,167,249,128,119,44,'M351 127 L371 127 L476 195 L647 211 L647 281 L495 281 L410 219Z',662,120,838]],
  ['E195', [940,321,169,246,122,126,41,'M363 130 L382 130 L499 193 L651 211 L651 278 L506 278 L423 222Z',662,120,840]],
  ['E290', [940,321,157,234,132,109,44,'M343 118 L364 118 L495 181 L642 196 L642 272 L485 272 L420 210Z',657,120,821]],
  ['E295', [940,321,143,214,123,100,41,'M339 110 L363 110 L495 169 L640 180 L640 250 L492 250 L417 192Z',682,120,859]],
  ['B38M', [245,75,43,69,25,28,15,'M87 32 L94 32 L112 48 L166 59 L166 75 L143 75 L141 66 L109 64Z',170,43,223]],
  ['B39M', [259,75,43,69,25,28,15,'M92 32 L99 32 L119 48 L173 59 L173 75 L149 75 L147 66 L115 64Z',177,43,236]],
  ['B789', [403,112,56,95,48,40,23,'M122 36 L134 36 L222 73 L269 74 L269 105 L233 105 L231 87 L192 84Z',276,63,371]],
  ['B788', [363,102,54,91,43,37,22,'M103 33 L110 33 L196 69 L247 72 L247 101 L213 101 L213 86 L166 81Z',258,53,333]],
  ['B78X', [448,113,59,97,57,42,23,'M148 39 L158 39 L247 77 L292 78 L292 106 L255 106 L253 90 L215 86Z',308,66,402]],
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
