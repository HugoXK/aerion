// Action ledger v1 validation and classic-exit ratchet.
//
// The checked-in action ledger covers every classic page, form, command, room,
// shortcut and account action, keyed by stable capability id. Shipped Atelier
// capabilities are listed separately from unavailable planned actions. The temporary classic exit registry is the only allowed
// source of remaining classic references; a new raw classic URL, an
// unregistered builder call or an unused exception fails the ratchet.
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { ACCOUNT, ROUTES, WORLDS } from '../src/shell/worlds.mjs';
import {
  ATELIER_ALIASES,
  ATELIER_OLD_ROUTES,
  ATELIER_ROUTE_NAMES,
  parseAtelierRoute,
} from '../src/next/entry-routes.mjs';
import { CLASSIC_EXITS } from '../src/next/classic-exits.mjs';

export const ACTION_LEDGER_PATH = 'schema/action-ledger.json';
export const CLASSIC_EXIT_REGISTRY_PATH = 'src/next/classic-exits.mjs';
export const REGRESSION_IDS = Object.freeze([
  'atelier-routes:routes',
  'atelier-routes:actions',
  'atelier-routes:exits',
  'atelier-routes:forms',
  'atelier-routes:commands',
  'atelier-routes:rooms',
  'atelier-routes:shortcuts',
  'atelier-routes:account',
]);
const ROW_FIELDS = Object.freeze([
  'id', 'kind', 'sourceSymbol', 'mode', 'permission', 'destination',
  'maturity', 'owner', 'regressionId', 'retirement',
]);
const FIELD_SET = new Set(ROW_FIELDS);
const KINDS = new Set(['page', 'action', 'form', 'command', 'room', 'shortcut', 'account']);
const MODES = new Set(['atelier', 'pending', 'return']);
const PERMISSIONS = new Set(['none', 'read', 'write', 'owner', 'session']);
const ID_PATTERN = /^[a-z][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)+$/;
const OWNER_PATTERN = /^#\d+$/;
const REGRESSION_SET = new Set(REGRESSION_IDS);
const SCAN_EXTENSIONS = new Set(['.mjs', '.js', '.html', '.json', '.css']);

const CLASSIC_PAGE_LEDGER = Object.freeze({
  overview: 'page.today',
  atlas: 'page.atlas',
  ledger: 'page.flights',
  collections: 'page.hangar',
  research: 'page.explore',
  profile: 'page.passport',
  settings: 'page.settings',
  verify: 'page.verify',
  detail: 'page.detail',
  annual: 'page.annual',
  circle: 'page.circle',
  coverage: 'page.coverage',
  knowledge: 'page.knowledge',
  billing: 'page.billing',
});

export function classicPages() {
  return new Set([
    ...[...WORLDS, ACCOUNT].flatMap((world) => world.pages),
    ...Object.values(ROUTES),
  ]);
}

function rowLabel(row, index) {
  return row && typeof row === 'object' && typeof row.id === 'string' ? row.id : `row ${index}`;
}

function validateRow(row, section, index, ids, errors, sources) {
  const label = rowLabel(row, index);
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    errors.push(`${section}[${index}]: row must be an object`);
    return;
  }
  for (const key of Object.keys(row)) {
    if (!FIELD_SET.has(key)) errors.push(`${label}: unknown field "${key}"`);
  }
  for (const key of ROW_FIELDS) {
    if (!Object.hasOwn(row, key)) errors.push(`${label}: missing field "${key}"`);
  }
  if (typeof row.id !== 'string' || !ID_PATTERN.test(row.id)) {
    errors.push(`${label}: id must be a stable "<capability>.<name>" identifier`);
  } else if (ids.has(row.id)) {
    errors.push(`${label}: duplicate id`);
  } else {
    ids.add(row.id);
  }
  if (!KINDS.has(row.kind)) errors.push(`${label}: unknown kind "${row.kind}"`);
  if (!MODES.has(row.mode)) errors.push(`${label}: unknown mode "${row.mode}"`);
  if (!PERMISSIONS.has(row.permission)) errors.push(`${label}: unknown permission "${row.permission}"`);
  if (row.mode === 'pending') {
    if (section !== 'planned' || row.destination !== 'unavailable') errors.push(`${label}: pending actions cannot have live destinations`);
  } else if (typeof row.destination !== 'string' || !row.destination.trim()) {
    errors.push(`${label}: destination must be a non-empty string`);
  } else if (!/^(#\/|\.\/next\.html)/.test(row.destination)) {
    errors.push(`${label}: destination must be an Atelier fragment or a native entry`);
  }
  if (row.maturity !== section) errors.push(`${label}: maturity must match its "${section}" section`);
  if (typeof row.owner !== 'string' || !OWNER_PATTERN.test(row.owner)) {
    errors.push(`${label}: owner must be an issue such as #136`);
  }
  if (typeof row.regressionId !== 'string' || !REGRESSION_SET.has(row.regressionId)) {
    errors.push(`${label}: unknown regressionId "${row.regressionId}"`);
  }
  if (typeof row.retirement !== 'string' || !row.retirement.trim()) {
    errors.push(`${label}: retirement condition must be a non-empty string`);
  }
  if (typeof row.sourceSymbol !== 'string' || !/^[^#]+#.+$/.test(row.sourceSymbol)) {
    errors.push(`${label}: sourceSymbol must be "<file>#<symbol>"`);
  } else if (sources) {
    const split = row.sourceSymbol.indexOf('#');
    const file = row.sourceSymbol.slice(0, split);
    const symbol = row.sourceSymbol.slice(split + 1);
    if (!Object.hasOwn(sources, file)) {
      errors.push(`${label}: source file "${file}" was not loaded for verification`);
    } else if (!String(sources[file]).includes(symbol)) {
      errors.push(`${label}: source symbol "${symbol}" not found in ${file}`);
    }
  }
}

// The flight detail route (#/flights/<legId>) is a page context under the
// Flights page, but it is one capability of its own: the page row covers the
// list, and this entry covers the read-only detail of one leg.
const FLIGHT_DETAIL_LEDGER_ID = 'page.flight-detail';
const FLIGHT_DETAIL_LINK = '#/flights/00000000-0000-4000-8000-000000000000';

function routeLedgerId(route) {
  if (route.context === 'page' && route.kind === 'leg') return FLIGHT_DETAIL_LEDGER_ID;
  if (route.context === 'page') return `page.${route.name}`;
  if (route.context === 'action') return `action.${route.action}`;
  if (route.context === 'legacy') return `page.${route.old.split('/')[0]}`;
  return '';
}

export function resolveAction(ledger, id) {
  if (!ledger || typeof ledger !== 'object') return null;
  const rows = [...(Array.isArray(ledger.shipped) ? ledger.shipped : []), ...(Array.isArray(ledger.planned) ? ledger.planned : [])];
  const matches = rows.filter((row) => row && row.id === id);
  return matches.length === 1 ? matches[0] : null;
}

export function resolveRouteEntry(ledger, hash) {
  const id = routeLedgerId(parseAtelierRoute(hash));
  return id ? resolveAction(ledger, id) : null;
}

export function validateReferencedActions(ledger, ids) {
  const errors = [];
  for (const id of ids) {
    if (!resolveAction(ledger, id)) errors.push(`referenced action "${id}" has no single action-ledger entry`);
  }
  return errors;
}

function staticForms(html) {
  const ids = [...html.matchAll(/<form\b[^>]*\bid="([^"]+)"/g)].map((match) => match[1]);
  const total = [...html.matchAll(/<form\b/g)].length;
  const withoutId = total - ids.length;
  return { ids, withoutId };
}

function validateDomCoverage(ledger, sources, errors) {
  const rows = [...ledger.shipped, ...ledger.planned];
  const html = sources['src/index.html'];
  if (typeof html === 'string') {
    const forms = staticForms(html);
    for (const id of forms.ids) {
      if (!rows.some((row) => row.kind === 'form' && row.id === `form.${id}`)) {
        errors.push(`classic form "${id}" has no action-ledger entry`);
      }
    }
    if (forms.withoutId !== 1) {
      errors.push(`classic document has ${forms.withoutId} forms without an id; register each dynamic form explicitly`);
    } else if (!rows.some((row) => row.kind === 'form' && row.id === 'form.edition-dialog')) {
      errors.push('classic edition dialog form has no action-ledger entry');
    }
    const rooms = [...html.matchAll(/data-room="([^"]+)"/g)].map((match) => match[1]);
    for (const room of rooms) {
      if (!rows.some((row) => row.kind === 'room' && row.id === `room.${room}`)) {
        errors.push(`classic room "${room}" has no action-ledger entry`);
      }
    }
    const buttons = [...html.matchAll(/<button\b[^>]*\bid="([^"]+)"/g)].map((match) => match[1]);
    for (const id of buttons) {
      if (!rows.some((row) => row.kind === 'command' && row.id === `command.${id}`)) {
        errors.push(`classic command "${id}" has no action-ledger entry`);
      }
    }
  }
}

export function validateActionLedger(ledger, { sources } = {}) {
  const errors = [];
  if (!ledger || typeof ledger !== 'object' || Array.isArray(ledger)) {
    return ['action ledger must be a JSON object'];
  }
  if (ledger.version !== 1) errors.push(`action ledger version must be 1, found ${JSON.stringify(ledger.version)}`);
  for (const key of Object.keys(ledger)) {
    if (!['version', 'shipped', 'planned'].includes(key)) errors.push(`action ledger: unknown top-level field "${key}"`);
  }
  if (!Array.isArray(ledger.shipped)) errors.push('action ledger shipped must be an array');
  if (!Array.isArray(ledger.planned)) errors.push('action ledger planned must be an array');
  if (!Array.isArray(ledger.shipped) || !Array.isArray(ledger.planned)) return errors;

  const ids = new Set();
  for (const section of ['shipped', 'planned']) {
    for (const [index, row] of ledger[section].entries()) {
      validateRow(row, section, index, ids, errors, sources);
    }
  }
  const rows = [...ledger.shipped, ...ledger.planned];
  if (!ledger.shipped.length) errors.push('action ledger needs shipped capabilities');
  if (!ledger.planned.length) errors.push('action ledger needs planned capabilities');
  for (const kind of KINDS) {
    if (!rows.some((row) => row.kind === kind)) errors.push(`action ledger has no ${kind} entries`);
  }

  // Every classic page resolves to one shipped or planned entry.
  const pages = classicPages();
  const coveredPages = new Set();
  for (const routeKey of Object.keys(ROUTES)) {
    const row = resolveRouteEntry(ledger, '#/' + routeKey);
    if (!row) errors.push(`ROUTES destination "${routeKey}" resolves to no single action-ledger entry`);
  }
  for (const page of pages) {
    const id = CLASSIC_PAGE_LEDGER[page] || '';
    if (!id || !resolveAction(ledger, id)) errors.push(`classic page "${page}" has no action-ledger entry`);
    else coveredPages.add(page);
  }
  for (const page of pages) if (!coveredPages.has(page)) errors.push(`classic page "${page}" is not covered`);

  for (const name of ATELIER_ROUTE_NAMES) {
    if (!resolveRouteEntry(ledger, '#/' + name)) errors.push(`Atelier route "${name}" resolves to no action-ledger entry`);
  }
  // A route with a parameter is not a name in the lists above, so it is
  // checked through a representative link.
  if (!resolveRouteEntry(ledger, FLIGHT_DETAIL_LINK)) {
    errors.push('Atelier route "#/flights/<legId>" resolves to no action-ledger entry');
  }
  for (const alias of Object.keys(ATELIER_ALIASES)) {
    if (!resolveRouteEntry(ledger, '#/' + alias)) errors.push(`Atelier alias "${alias}" resolves to no action-ledger entry`);
  }
  for (const id of ids) {
    if (!resolveAction(ledger, id)) errors.push(`named action "${id}" does not resolve to exactly one entry`);
  }
  if (resolveAction(ledger, 'invented.missing')) errors.push('invented action unexpectedly resolved');
  if (sources) {
    const testSource = sources['test/atelier-routes.test.mjs'];
    if (typeof testSource === 'string') {
      for (const id of REGRESSION_IDS) {
        if (!testSource.includes(id)) errors.push(`regression id "${id}" is not referenced by test/atelier-routes.test.mjs`);
      }
    }
    validateDomCoverage(ledger, sources, errors);
  }
  return errors;
}

export function collectClassicExitReferences({ sources, registry = CLASSIC_EXITS } = {}) {
  const errors = [];
  const references = [];
  if (!sources) return { errors: ['action ledger sources are required for the classic-exit ratchet'], references };
  const staticUses = new Map();
  for (const [id, entry] of Object.entries(registry)) {
    for (const use of entry.static || []) {
      const key = use.file + '\u0000' + use.match;
      if (staticUses.has(key)) errors.push(`duplicate static classic exit declaration for ${use.file} ${use.match}`);
      staticUses.set(key, { id, entry, ...use });
    }
    if (entry.oldRoute && !ATELIER_OLD_ROUTES.has(entry.oldRoute)) {
      errors.push(`${id}: oldRoute "${entry.oldRoute}" is not in ATELIER_OLD_ROUTES`);
    }
  }
  const used = new Set();
  const builderFiles = Object.keys(sources).filter((file) => file.startsWith('src/') && file !== CLASSIC_EXIT_REGISTRY_PATH && /\.(?:mjs|js|html)$/.test(file));
  let oldRouteCall = false;
  let detailCall = false;
  let fallbackCall = false;
  let gateCall = false;
  const rawPattern = /(?<![A-Za-z0-9_-])(?:\/|\.\/)?classic\.html(?:[?#][^"'\s<>]*)?/g;

  for (const file of builderFiles) {
    // The offline worker accepts incoming bookmarks. Outbound links are still forbidden.
    const rawSource = String(sources[file] || '');
    const source = file === 'src/sw.js' ? rawSource.replace("url.pathname === '/classic.html'", 'false') : rawSource;
    const matches = [...source.matchAll(rawPattern)].map((match) => match[0]);
    const counts = new Map();
    for (const match of matches) counts.set(match, (counts.get(match) || 0) + 1);
    for (const [match, count] of counts) {
      const expected = staticUses.get(file + '\u0000' + match);
      if (!expected) {
        errors.push(`${file}: unregistered classic reference "${match}" (${count} occurrence(s))`);
        continue;
      }
      if (count !== expected.count) {
        errors.push(`${file}: classic reference "${match}" has ${count} occurrence(s), registry declares ${expected.count}`);
      }
      used.add(expected.id);
      references.push({ id: expected.id, source: `${file} raw reference`, target: expected.entry.target, page: expected.entry.page });
    }
    if (source.includes('classic.html') && !matches.length) {
      errors.push(`${file}: unregistered classic reference`);
    }

    for (const match of source.matchAll(/classicExitHref\(\s*(['"])([^'"]+)\1\s*\)/g)) {
      const id = match[2];
      if (!Object.hasOwn(registry, id)) {
        errors.push(`${file}: unregistered classic exit builder reference classicExitHref("${id}")`);
        continue;
      }
      used.add(id);
      const entry = registry[id];
      references.push({ id, source: `${file} classicExitHref("${id}")`, target: entry.target, page: entry.page });
    }
    const dynamicBuilder = /classicExitHref\(\s*(?!['"])[^)]*\)/g;
    if (dynamicBuilder.test(source)) {
      errors.push(`${file}: unregistered dynamic classic exit builder reference`);
    }
    if (/classicOldHref\(/.test(source)) {
      oldRouteCall = true;
      for (const [id, entry] of Object.entries(registry)) {
        if (!entry.oldRoute) continue;
        used.add(id);
        references.push({ id, source: `${file} classicOldHref()`, target: entry.target, page: entry.page });
      }
    }
    if (/classicDetailHref\(/.test(source)) {
      detailCall = true;
      const entry = registry['page.detail'];
      if (entry) {
        used.add('page.detail');
        references.push({ id: 'page.detail', source: `${file} classicDetailHref()`, target: entry.target, page: entry.page });
      }
    }
    if (/classicFallbackHref\(/.test(source)) {
      fallbackCall = true;
      const entry = registry['entry.classic-fallback'];
      if (entry) {
        used.add('entry.classic-fallback');
        references.push({ id: 'entry.classic-fallback', source: `${file} classicFallbackHref()`, target: '', page: 'overview' });
      }
    }
    if (/classicGateHref\(/.test(source)) {
      gateCall = true;
      const entry = registry['account.auth-gate'];
      if (entry) {
        used.add('account.auth-gate');
        references.push({ id: 'account.auth-gate', source: `${file} classicGateHref()`, target: '', page: 'overview' });
      }
    }
  }

  for (const [key, use] of staticUses) {
    const file = key.slice(0, key.indexOf('\u0000'));
    // The offline worker accepts incoming bookmarks. Outbound links are still forbidden.
    const rawSource = String(sources[file] || '');
    const source = file === 'src/sw.js' ? rawSource.replace("url.pathname === '/classic.html'", 'false') : rawSource;
    const actual = [...source.matchAll(rawPattern)].filter((item) => item[0] === use.match).length;
    if (actual !== use.count) {
      errors.push(`${file}: classic reference "${use.match}" has ${actual} occurrence(s), registry declares ${use.count}`);
    }
    if (actual > 0) used.add(use.id);
  }
  for (const [id, entry] of Object.entries(registry)) {
    if (entry.static.length) continue;
    if (entry.oldRoute) {
      if (!oldRouteCall && !used.has(id)) errors.push(`unused classic exit exception "${id}"; remove it from the registry and ledger`);
      continue;
    }
    if (id === 'page.detail') {
      if (!detailCall && !used.has(id)) errors.push(`unused classic exit exception "${id}"; remove it from the registry and ledger`);
      continue;
    }
    if (id === 'entry.classic-fallback') {
      if (!fallbackCall && !used.has(id)) errors.push(`unused classic exit exception "${id}"; remove it from the registry and ledger`);
      continue;
    }
    if (id === 'account.auth-gate') {
      if (!gateCall && !used.has(id)) errors.push(`unused classic exit exception "${id}"; remove it from the registry and ledger`);
      continue;
    }
    if (!used.has(id)) errors.push(`unused classic exit exception "${id}"; remove it from the registry and ledger`);
  }
  for (const oldRoute of ATELIER_OLD_ROUTES) {
    if (!Object.values(registry).some((entry) => entry.oldRoute === oldRoute)) {
      errors.push(`old route "${oldRoute}" has no classic exit registry entry`);
    }
  }
  return { errors, references };
}

export function validateRegistryLedger(registry, ledger) {
  const errors = [];
  for (const [id, entry] of Object.entries(registry)) {
    const row = resolveAction(ledger, id);
    if (!row) {
      errors.push(`classic exit "${id}" has no action-ledger entry`);
      continue;
    }
    if (entry.target) {
      if (!row.destination.includes('#/' + entry.target)) {
        errors.push(`classic exit "${id}" target "${entry.target}" disagrees with ledger destination "${row.destination}"`);
      }
    } else if (!row.destination.startsWith('./classic.html')) {
      errors.push(`classic exit "${id}" must declare a classic fallback destination in the ledger`);
    }
    if (entry.page && row.kind === 'page' && row.id === `page.${entry.page}`) continue;
  }
  return errors;
}

const EXIT_KIND = new Set(['action', 'command', 'page', 'account']);

export function analyzeActionLedger({ ledger, registry = CLASSIC_EXITS, sources }) {
  const errors = [];
  errors.push(...validateActionLedger(ledger, { sources }));
  errors.push(...collectClassicExitReferences({ sources, registry }).errors);
  errors.push(...validateRegistryLedger(registry, ledger));
  for (const [id, entry] of Object.entries(registry)) {
    const row = resolveAction(ledger, id);
    if (row && !EXIT_KIND.has(row.kind)) errors.push(`classic exit "${id}" has ledger kind "${row.kind}"`);
    if (row && row.mode !== entry.mode) errors.push(`classic exit "${id}" mode "${entry.mode}" disagrees with ledger mode "${row.mode}"`);
  }
  const rows = [...(ledger?.shipped || []), ...(ledger?.planned || [])];
  const byKind = {};
  for (const row of rows) byKind[row.kind] = (byKind[row.kind] || 0) + 1;
  return {
    errors,
    summary: {
      shipped: Array.isArray(ledger?.shipped) ? ledger.shipped.length : 0,
      planned: Array.isArray(ledger?.planned) ? ledger.planned.length : 0,
      byKind,
      pages: classicPages().size,
      routes: Object.keys(ROUTES).length,
      exits: Object.keys(registry).length,
    },
  };
}

async function listSourceFiles(dir, prefix = '') {
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...await listSourceFiles(join(dir, entry.name), relative));
    else if (SCAN_EXTENSIONS.has(relative.slice(relative.lastIndexOf('.')))) files.push(`src/${relative}`);
  }
  return files;
}

export async function loadRepositoryActionLedger() {
  const ledger = JSON.parse(await readFile(ACTION_LEDGER_PATH, 'utf8'));
  const files = await listSourceFiles('src');
  files.push('test/atelier-routes.test.mjs');
  const sources = {};
  for (const file of [...new Set(files)]) {
    try {
      sources[file] = await readFile(file, 'utf8');
    } catch {
      // The test file may not exist while a draft is being assembled.
    }
  }
  // Preserve the historical source key for parity checks only.
  sources['src/index.html'] = await readFile('test/fixtures/retired/workspace.html.txt', 'utf8');
  return { ledger, registry: CLASSIC_EXITS, sources };
}
