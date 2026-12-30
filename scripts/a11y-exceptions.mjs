// The documented accessibility exception list (#161). The list lives in
// docs/VERIFY.md inside a fenced ```a11y-exceptions block; this module is the
// single parser every consumer (scripts/a11y.mjs, tests) shares. An exception
// that never matched in a full run is not a licence — it is a stale row that
// must be removed, so validate() reports it and the gate fails on it.
import { readFile } from 'node:fs/promises';

const FENCE = 'a11y-exceptions';

// Row format (one per line, blank lines and # comments allowed):
//   scope | rule | selector | reason | owner
// scope is "all", "static" (the gallery and passport pages) or "atelier"
// (the next.html app); rule is the a11y rule id (for example target-size);
// selector is a CSS selector matched as a substring against the violation
// detail; reason is the sentence justifying it; owner is the account that
// must revisit it.
export function parseA11yExceptions(text) {
  const fenceStart = text.indexOf('```' + FENCE);
  if (fenceStart === -1) return [];
  const afterMarker = text.indexOf('\n', fenceStart);
  const fenceEnd = text.indexOf('```', afterMarker + 1);
  if (afterMarker === -1 || fenceEnd === -1) {
    throw new Error('a11y-exceptions fence in docs/VERIFY.md is not closed');
  }
  const body = text.slice(afterMarker + 1, fenceEnd);
  const exceptions = [];
  for (const line of body.split('\n')) {
    const row = line.trim();
    if (!row || row.startsWith('#')) continue;
    const fields = row.split('|').map(part => part.trim());
    if (fields.length < 5 || fields.slice(0, 5).some(part => !part)) {
      throw new Error(`a11y exception row must be "scope | rule | selector | reason | owner": ${row}`);
    }
    const [scope, rule, selector, reason, owner] = fields;
    if (!['all', 'static', 'atelier'].includes(scope)) {
      throw new Error(`a11y exception scope must be all, static or atelier: ${scope}`);
    }
    exceptions.push({ scope, rule, selector, reason, owner });
  }
  return exceptions;
}

export async function loadA11yExceptions() {
  return parseA11yExceptions(await readFile('docs/VERIFY.md', 'utf8'));
}

// Decide whether a violation is covered by an exception. A row matches when
// its scope applies to the page ("all" always; the journal/atelier scopes
// match only that surface) and the offending element matches the selector.
// Returns the matching row, or undefined.
export function matchException(exceptions, scope, rule, detail) {
  return exceptions.find(entry =>
    (entry.scope === 'all' || entry.scope === scope) &&
    entry.rule === rule &&
    detail.includes(entry.selector));
}

export function isExcepted(exceptions, scope, rule, detail) {
  return matchException(exceptions, scope, rule, detail) !== undefined;
}

// Every selector in the list must have matched at least one violation in a
// complete run; an exception that suppresses nothing is stale.
export function unusedExceptions(exceptions, matched) {
  return exceptions.filter(entry => !matched.has(scopeRuleKey(entry.scope, entry.rule, entry.selector)));
}

export function scopeRuleKey(scope, rule, selector) {
  return `${scope}::${rule}::${selector}`;
}
