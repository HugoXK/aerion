// The audit matrix shared by the accessibility gate and the visual gate.
//
// Both gates must inspect the same surfaces, so the list lives in one place:
// every page in the default edition, the two pages that wear an edition in
// every edition, and every room of the Hangar. A room that no gate ever opens
// is a room nobody watches, and an edition that no gate ever loads is a skin
// that can regress without anyone noticing.

import { english } from '../src/next/messages.mjs';

export const EDITIONS = Object.freeze(['journal', 'flight', 'museum']);
export const DEFAULT_EDITION = 'journal';
export const THEMES = Object.freeze(['light', 'dark']);
export const VIEWPORTS = Object.freeze([390, 768, 1024, 1440, 1920]);

export const PAGES = Object.freeze([
  ['overview', ''],
  ['atlas', '#/atlas'],
  ['ledger', '#/ledger'],
  ['verify', '#/verify'],
  ['collections', '#/collections'],
  ['coverage', '#/coverage'],
  ['profile', '#/profile'],
  ['annual', '#/annual'],
  ['research', '#/research'],
  ['knowledge', '#/knowledge'],
  ['circle', '#/circle'],
  ['billing', '#/billing'],
  ['settings', '#/settings'],
  ['gallery', 'gallery.html'],
  ['passport', 'passport.html']
]);

// The pages that wear an edition. The others are the same document in every
// edition, so they are audited once.
export const EDITION_PAGES = Object.freeze(['overview', 'collections']);

// The Hangar rooms, in the order of the room index. The first is the room the
// page opens on; the gates open each of the others in turn.
export const ROOMS = Object.freeze([
  'aircraft-hall',
  'mark-wall-block',
  'airports-hall',
  'family-hall',
  'collections',
  'catalogue-block',
  'hangar-denominator'
]);

// The rooms are audited at every viewport in the default edition and at the
// two widths where a layout differs most in the other two.
export const ROOM_VIEWPORTS = Object.freeze([390, 1440]);

export function roomViewports(edition) {
  return edition === DEFAULT_EDITION ? VIEWPORTS : ROOM_VIEWPORTS;
}

// What tells a gate that a page has finished mounting.
export const READY = Object.freeze({
  overview: '#metrics .metric',
  atlas: '#atlas',
  ledger: '#ledger',
  verify: '#verify-summary[data-ready=true]',
  collections: '#aircraft-hall',
  coverage: '#coverage',
  profile: '#profile',
  annual: '#annual-metrics .metric',
  research: '#research-form',
  settings: '#data-center',
  knowledge: '#knowledge',
  circle: '#circle-passport',
  billing: '#billing-overview',
  gallery: '#gallery-count',
  passport: '#passport-main[data-state="valid"]'
});

// The page keys of the default edition keep their original shape so a
// baseline recorded before the editions stays readable.
export function pageKey(name, width, edition, theme) {
  return edition === DEFAULT_EDITION ? `${name}@${width}/${theme}` : `${name}@${width}/${edition}/${theme}`;
}

export function roomKey(room, width, edition, theme) {
  return `collections:${room}@${width}/${edition}/${theme}`;
}

// The component gallery and the public passport embed are documents of their
// own: they carry the design tokens, follow the system colour scheme and wear
// no edition. A gate must not expect one on them.
export const STANDALONE_PAGES = Object.freeze(['gallery', 'passport']);

export function wearsEdition(name) {
  return !STANDALONE_PAGES.includes(name);
}

// The path a gate opens for a matrix page: standalone documents are their own
// file, everything else lives in the classic workspace shell.
export function pagePath(name, suffix) {
  return STANDALONE_PAGES.includes(name) ? suffix : 'classic.html' + suffix;
}

export function pagesFor(edition) {
  return edition === DEFAULT_EDITION ? PAGES : PAGES.filter(([name]) => EDITION_PAGES.includes(name));
}

// The edition is a stored preference that the first paint reads, so a gate has
// to set it before any script of the page runs.
export function useEdition(context, edition) {
  return context.addInitScript(value => {
    try { localStorage.setItem('aerion.edition', value); } catch { /* storage refused: the gates then fail their edition assertion instead of auditing the wrong edition */ }
  }, edition);
}

// Atelier is the second built entry. It has its own routes, a fixed dark
// theme and scene preferences, so its matrix is separate from the classic
// edition/room matrix while both gates still read it from this one file.
export const ATELIER_PAGES = Object.freeze([
  ['today', '#/today'],
  ['flights', '#/flights'],
  ['atlas', '#/atlas'],
  ['hangar', '#/hangar'],
  ['capture', '#/capture'],
  ['explore', '#/explore'],
  ['passport', '#/passport'],
  ['favorites', '#/favorites'],
  ['sync', '#/sync'],
  ['settings', '#/settings']
]);

export const ATELIER_READY = Object.freeze({
  today: '.lounge',
  flights: '#view input[type=search]',
  atlas: '#view canvas',
  hangar: '#view select',
  capture: '#view textarea',
  explore: '#view input',
  passport: '#view .passport-preview summary',
  favorites: '#view .panel',
  sync: '#view .panel',
  settings: '#view .panel'
});

export const ATELIER_VIEWPORTS = Object.freeze([390, 768, 1024, 1440]);
export const ATELIER_THEMES = Object.freeze(['dark']);
export const ATELIER_LOCALES = Object.freeze(['zh', 'en']);

export function atelierKey(name, width, theme, locale) {
  return `atelier:${name}@${width}/${theme}/${locale}`;
}

// Set the language and scene before the first script runs so the gates audit
// the same Atelier surface at any time of day instead of racing the clock.
export function useAtelier(context, locale, scene = 'day') {
  return context.addInitScript(({ locale, scene }) => {
    try {
      localStorage.setItem('aerion.language', locale);
      localStorage.setItem('aerion.scene', scene);
    } catch { /* storage refused: the gates then fail their lang/scene assertions instead of auditing defaults */ }
  }, { locale, scene });
}

// The capture route draws a boarding-pass image input only when the device can
// read a barcode, so what a gate must expect there is decided by the device
// capability and never by the presence of the control (#243). The contract the
// product promises lives here so the visual gate and its tests read one file.
export const CAPTURE = Object.freeze({
  // The accept list the boarding-pass image input must carry.
  accept: 'image/png,image/jpeg,image/webp',
  // The panel that owns the control, and the message keys the product uses.
  titleKey: '登机牌条码',
  labelKey: '登机牌图片',
  checkingKey: '正在检查设备支持…',
  fallbackKey: '设备不支持登机牌条码，请粘贴行程或手动录入。',
  // The key the boarding-pass input's styles are recorded under. It is not a
  // page key: the recorded baseline must not learn a capability-scoped entry.
  styleKey: 'capture-boarding-pass-input',
});

// The selector that matches the boarding-pass image input and nothing else.
export const CAPTURE_INPUT_SELECTOR = `input[type="file"][accept="${CAPTURE.accept}"]`;

// The product's own copy for a locale, resolved through its own table so a
// gate never restates a string the product would have to keep in step.
export function captureCopy(locale) {
  const say = key => (locale === 'en' && Object.hasOwn(english, key) ? english[key] : key);
  return {
    title: say(CAPTURE.titleKey),
    label: say(CAPTURE.labelKey),
    checking: say(CAPTURE.checkingKey),
    fallback: say(CAPTURE.fallbackKey),
  };
}

// The style comparison both gates use: a difference names the selector and the
// properties that moved, with a sample so a report stays readable.
export function compareStyles(actual, expected) {
  const differences = [];
  const keys = new Set([...Object.keys(actual), ...Object.keys(expected)]);
  for (const key of [...keys].sort()) {
    const before = expected[key];
    const after = actual[key];
    if (JSON.stringify(after) === JSON.stringify(before)) continue;
    if (before && after && typeof before === 'object' && typeof after === 'object') {
      const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])]
        .filter(property => JSON.stringify(before[property]) !== JSON.stringify(after[property]));
      const sample = changed.slice(0, 4)
        .map(property => `${property}: ${JSON.stringify(before[property])} -> ${JSON.stringify(after[property])}`);
      if (changed.length > sample.length) sample.push(`+${changed.length - sample.length} properties`);
      differences.push(`${key} (${sample.join('; ')})`);
    } else {
      differences.push(`${key}: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
    }
  }
  return differences;
}

// The differences a capture measurement shows against what the device supports.
// An empty array means the route matches the capability of this device.
//
// `state` is what the gate read from the page: the boarding-pass panel, the
// text of its status line, every input of the route with its accept list, its
// accessible label and whether it is visible, and whether the manual paste
// path is usable. `styles` are the measured styles of the boarding-pass input
// and `expected` the reviewed supported-device fixture; both are only compared
// on a device that reads a barcode.
export function captureDifferences({ locale, supported, state, styles, expected }) {
  const copy = captureCopy(locale);
  const differences = [];
  if (!state.panel) {
    differences.push('the boarding-pass panel is missing');
    return differences;
  }
  if (state.status === copy.checking) {
    differences.push('the device capability check has not settled');
    return differences;
  }
  const controls = (state.controls || []).filter(control => control.accept === CAPTURE.accept);
  if (!supported || !supported.length) {
    // A device that reads no barcode must not be offered the scanner.
    if (controls.length) {
      differences.push(`${controls.length} boarding-pass image input(s) on a device that reads no barcode`);
    }
    if (state.status !== copy.fallback) {
      differences.push(`the fallback guidance reads ${JSON.stringify(state.status ?? null)}`);
    }
    if (!state.manualPath) differences.push('the manual paste path is missing or disabled');
    return differences;
  }
  if (controls.length !== 1) {
    differences.push(`expected exactly one boarding-pass image input, found ${controls.length}`);
  } else {
    if (controls[0].label !== copy.label) {
      differences.push(`the boarding-pass input is labelled ${JSON.stringify(controls[0].label)}`);
    }
    if (!controls[0].visible) differences.push('the boarding-pass input is not visible');
  }
  if (state.status === copy.fallback) {
    differences.push('a device that reads barcodes is shown the fallback guidance');
  }
  if (controls.length === 1) {
    for (const difference of compareStyles(
      { [CAPTURE.styleKey]: styles || {} },
      { [CAPTURE.styleKey]: expected || {} },
    )) differences.push(difference);
  }
  return differences;
}
