// The audit matrix shared by the accessibility gate and the visual gate.
//
// Both gates must inspect the same surfaces, so the list lives in one place:
// every page in the default edition, the two pages that wear an edition in
// every edition, and every room of the Hangar. A room that no gate ever opens
// is a room nobody watches, and an edition that no gate ever loads is a skin
// that can regress without anyone noticing.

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
