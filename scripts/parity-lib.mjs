// Parity ledger v2 validation.
//
// The checked-in ledger is the contract; the human table in docs/DEPLOY.md is
// rendered from it and checked for drift. The gate reads the Atelier source and
// the temporary classic-exit registry to find every classic exit, so a new
// exit or a classic page without a retained-gap row fails until it is recorded.
import { readFile } from 'node:fs/promises';
import { ACCOUNT, WORLDS, ROUTES } from '../src/shell/worlds.mjs';
import { CLASSIC_EXITS } from '../src/next/classic-exits.mjs';
import { ATELIER_ROUTE_NAMES } from '../src/next/entry-routes.mjs';

export const LEDGER_PATH = 'schema/parity-ledger.json';
export const DEPLOY_PATH = 'docs/DEPLOY.md';
export const DOC_START = '<!-- parity-ledger:start -->';
export const DOC_END = '<!-- parity-ledger:end -->';
const ROW_FIELDS = new Set(['id', 'classicPage', 'capability', 'atelier', 'retainedReason', 'owner']);
const ID_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*\.[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const OWNER_PATTERN = /^#\d+$/;

export function classicPages() {
  return new Set([
    ...[...WORLDS, ACCOUNT].flatMap((world) => world.pages),
    ...Object.values(ROUTES),
  ]);
}

export function atelierRoutes() {
  return new Set(ATELIER_ROUTE_NAMES);
}

function classicPageForTarget(target, pages) {
  const first = String(target || '').split('/')[0];
  if (!first) return pages.has('overview') ? 'overview' : null;
  const page = Object.hasOwn(ROUTES, first) ? ROUTES[first] : first;
  return pages.has(page) ? page : null;
}

function rawClassicTargets(source) {
  const targets = [];
  const pattern = /classic\.html(?:#\/([A-Za-z0-9._~!$&()*+,;=:@/?%-]*))?/g;
  for (const match of String(source || '').matchAll(pattern)) targets.push(match[1] || '');
  return targets;
}

// Collect classic exits from the temporary registry calls and any raw classic
// URL left in source. A dynamic classicExitHref() call is never accepted.
export function collectClassicExits(sources, registry = CLASSIC_EXITS) {
  const pages = classicPages();
  const exits = [];
  const errors = [];
  const add = (source, target, page = null) => {
    const resolved = page || classicPageForTarget(target, pages);
    if (!resolved) {
      errors.push(`${source}: classic exit target "${target || '(root)'}" is not a known classic page`);
      return;
    }
    exits.push({ source, target: String(target || ''), page: resolved });
  };

  for (const [file, raw] of Object.entries(sources || {})) {
    if (file === 'src/next/classic-exits.mjs') continue;
    // The offline worker accepts incoming bookmarks. Outbound links are still forbidden.
    const rawSource = String(raw || '');
    const source = file === 'src/sw.js' ? rawSource.replace("url.pathname === '/classic.html'", 'false') : rawSource;
    for (const target of rawClassicTargets(source)) {
      add(`${file} classic.html reference`, target);
    }
    for (const match of source.matchAll(/classicExitHref\(\s*(['"])([^'"]+)\1\s*\)/g)) {
      const id = match[2];
      const entry = Object.hasOwn(registry, id) ? registry[id] : null;
      if (!entry) {
        errors.push(`${file}: unregistered classic exit classicExitHref("${id}")`);
        continue;
      }
      add(`${file} classicExitHref("${id}")`, entry.target, entry.page);
    }
    if (/classicExitHref\(\s*(?!['"])[^)]*\)/.test(source)) {
      errors.push(`${file}: unregistered dynamic classic exit classicExitHref(...)`);
    }
    if (/classicOldHref\(/.test(source)) {
      for (const [id, entry] of Object.entries(registry)) {
        if (entry.oldRoute) add(`${file} classicOldHref()`, entry.target, entry.page);
      }
    }
    if (/classicDetailHref\(/.test(source)) {
      const entry = registry['page.detail'];
      if (entry) add(`${file} classicDetailHref()`, entry.target, entry.page);
    }
    if (/classicFallbackHref\(/.test(source)) {
      const entry = registry['entry.classic-fallback'];
      if (entry) add(`${file} classicFallbackHref()`, entry.target, entry.page);
    }
    if (/classicGateHref\(/.test(source)) {
      const entry = registry['account.auth-gate'];
      if (entry) add(`${file} classicGateHref()`, entry.target, entry.page);
    }
  }
  return { exits, errors };
}

export function validateLedger(ledger, { pages = classicPages(), routes = atelierRoutes() } = {}) {
  const errors = [];
  if (!ledger || typeof ledger !== 'object' || Array.isArray(ledger)) {
    return ['parity ledger must be a JSON object'];
  }
  if (ledger.version !== 2) errors.push(`parity ledger version must be 2, found ${JSON.stringify(ledger.version)}`);
  if (!Array.isArray(ledger.rows)) return [...errors, 'parity ledger rows must be an array'];

  const ids = new Set();
  const coveredPages = new Set();
  for (const [index, row] of ledger.rows.entries()) {
    const label = row && typeof row === 'object' && typeof row.id === 'string' ? row.id : `row ${index}`;
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      errors.push(`${label}: row must be an object`);
      continue;
    }
    for (const key of Object.keys(row)) {
      if (!ROW_FIELDS.has(key)) errors.push(`${label}: unknown field "${key}"`);
    }
    for (const key of ROW_FIELDS) {
      if (!Object.hasOwn(row, key)) errors.push(`${label}: missing field "${key}"`);
    }
    if (typeof row.id !== 'string' || !ID_PATTERN.test(row.id)) {
      errors.push(`${label}: id must be a stable "<page>.<capability>" identifier`);
    } else if (ids.has(row.id)) {
      errors.push(`${label}: duplicate id`);
    } else {
      ids.add(row.id);
    }
    if (typeof row.classicPage !== 'string' || !pages.has(row.classicPage)) {
      errors.push(`${label}: unknown classic page "${row.classicPage}"`);
    } else {
      coveredPages.add(row.classicPage);
    }
    if (typeof row.capability !== 'string' || !row.capability.trim()) {
      errors.push(`${label}: capability must be a non-empty string`);
    }
    if (!Array.isArray(row.atelier) || row.atelier.some((name) => typeof name !== 'string')) {
      errors.push(`${label}: atelier must be an array of route names`);
    } else {
      if (new Set(row.atelier).size !== row.atelier.length) errors.push(`${label}: duplicate Atelier destination`);
      for (const name of row.atelier) {
        if (!routes.has(name)) errors.push(`${label}: unknown Atelier destination "${name}"`);
      }
    }
    const atelier = Array.isArray(row.atelier) ? row.atelier : [];
    if (typeof row.retainedReason !== 'string') {
      errors.push(`${label}: retainedReason must be a string`);
    }
    if (typeof row.owner !== 'string') {
      errors.push(`${label}: owner must be a string`);
    }
    const retained = typeof row.retainedReason === 'string' && row.retainedReason.trim() !== '';
    if (!atelier.length && !retained) {
      errors.push(`${label}: needs an Atelier destination or a retained gap with a reason`);
    }
    if (retained && !(typeof row.owner === 'string' && OWNER_PATTERN.test(row.owner))) {
      errors.push(`${label}: retained gap needs an owner issue (for example #136)`);
    }
    if (!retained && row.owner) {
      errors.push(`${label}: owner is only set when a classic gap is retained`);
    }
  }
  for (const page of pages) {
    if (!coveredPages.has(page)) errors.push(`classic page "${page}" has no ledger row`);
  }
  return errors;
}

export function validateClassicExits(exits, ledger, pages = classicPages()) {
  const errors = [];
  const rows = Array.isArray(ledger?.rows) ? ledger.rows : [];
  for (const exit of exits) {
    if (!exit || typeof exit.page !== 'string' || !pages.has(exit.page)) {
      errors.push(`${exit?.source || 'source'}: classic exit resolves to an unknown page "${exit?.page}"`);
      continue;
    }
    if (!rows.some((row) => row.classicPage === exit.page)) {
      errors.push(`${exit.source}: classic exit target "${exit.target || '(root)'}" (page ${exit.page}) has no ledger row`);
    } else if (!rows.some((row) => row.classicPage === exit.page && row.retainedReason)) {
      errors.push(`${exit.source}: classic exit target "${exit.target || '(root)'}" (page ${exit.page}) has no retained-gap row`);
    }
  }
  return errors;
}

function escapeCell(value) {
  return String(value).replaceAll('|', '\\|').replaceAll('\n', ' ');
}

export function renderLedgerTable(ledger) {
  const lines = [
    '| Id | Classic page | Capability | Atelier destination | Retained gap and owner |',
    '| --- | --- | --- | --- | --- |',
  ];
  for (const row of ledger.rows) {
    const destinations = row.atelier.length
      ? row.atelier.map((name) => '`#/' + name + '`').join(', ')
      : 'pending migration';
    const gap = row.retainedReason ? `${row.retainedReason} (${row.owner})` : 'none';
    lines.push(`| ${escapeCell(row.id)} | ${escapeCell(row.classicPage)} | ${escapeCell(row.capability)} | ${escapeCell(destinations)} | ${escapeCell(gap)} |`);
  }
  return lines.join('\n');
}

export function parityDocErrors(doc, ledger) {
  const errors = [];
  if (!doc.includes('### Route parity ledger')) {
    errors.push(`${DEPLOY_PATH}: missing "### Route parity ledger" section`);
  }
  const start = doc.indexOf(DOC_START);
  const end = doc.indexOf(DOC_END);
  if (start < 0 || end < 0 || end < start) {
    errors.push(`${DEPLOY_PATH}: missing parity ledger markers ${DOC_START} … ${DOC_END}`);
    return errors;
  }
  const current = doc.slice(start + DOC_START.length, end).trim();
  const expected = renderLedgerTable(ledger).trim();
  if (current !== expected) {
    errors.push(`${DEPLOY_PATH}: route parity ledger is out of date; run npm run parity:build`);
  }
  return errors;
}

export function updateParityDoc(doc, ledger) {
  const start = doc.indexOf(DOC_START);
  const end = doc.indexOf(DOC_END);
  if (start < 0 || end < 0 || end < start) {
    throw new Error(`${DEPLOY_PATH} has no parity ledger markers`);
  }
  return doc.slice(0, start + DOC_START.length) + '\n' + renderLedgerTable(ledger) + '\n' + doc.slice(end);
}

export function summarize(ledger, exits) {
  const rows = Array.isArray(ledger?.rows) ? ledger.rows : [];
  return {
    rows: rows.length,
    pages: new Set(rows.map((row) => row.classicPage)).size,
    retained: rows.filter((row) => row.retainedReason).length,
    exits: exits.length,
  };
}

export async function loadRepositoryParity() {
  const ledger = JSON.parse(await readFile(LEDGER_PATH, 'utf8'));
  const deploy = await readFile(DEPLOY_PATH, 'utf8');
  const sources = {
    'src/next/main.mjs': await readFile('src/next/main.mjs', 'utf8'),
    'src/next/lounge.mjs': await readFile('src/next/lounge.mjs', 'utf8'),
    'src/next/entry-routes.mjs': await readFile('src/next/entry-routes.mjs', 'utf8'),
    'src/next.html': await readFile('src/next.html', 'utf8'),
    'src/sw.js': await readFile('src/sw.js', 'utf8'),
  };
  return { ledger, deploy, sources };
}

export function analyzeParity({ ledger, deploy, sources }) {
  const pages = classicPages();
  const routes = atelierRoutes();
  const errors = validateLedger(ledger, { pages, routes });
  const collected = collectClassicExits(sources);
  errors.push(...collected.errors);
  errors.push(...validateClassicExits(collected.exits, ledger, pages));
  if (typeof deploy === 'string') errors.push(...parityDocErrors(deploy, ledger));
  return { errors, summary: summarize(ledger, collected.exits) };
}
