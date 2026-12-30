import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateAgentResult } from '../src/agent-result.mjs';
import {
  claimConflicts,
  claimModel,
  decisionModel,
  hasVerificationEvidence,
  isVerifiedClaim,
  renderClaimInspector,
  renderDecision,
} from '../src/next/decisions.mjs';

const golden = JSON.parse(readFileSync('test/fixtures/agent-result/golden.json', 'utf8'));
const states = JSON.parse(readFileSync('test/fixtures/agent-result/claim-states.json', 'utf8'));
const empty = JSON.parse(readFileSync('test/fixtures/agent-result/empty.json', 'utf8'));
const clone = value => structuredClone(value);
const findClaim = (report, id) => report.claims.find(claim => claim.id === id);

class FakeElement {
  constructor(tag, ownerDocument) {
    this.tagName = String(tag).toUpperCase();
    this.ownerDocument = ownerDocument;
    this.attributes = new Map();
    this.dataset = {};
    this.children = [];
    this.parentNode = null;
    this.hidden = false;
    this.disabled = false;
    this.open = false;
    this.value = '';
    this.textContent = '';
    this.className = '';
    this.id = '';
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === 'id') this.id = String(value);
  }
  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }
  append(...nodes) {
    for (const node of nodes) {
      if (!node) continue;
      if (node.parentNode) node.parentNode.children = node.parentNode.children.filter(child => child !== node);
      node.parentNode = this;
      this.children.push(node);
    }
  }
  replaceChildren(...nodes) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this.append(...nodes);
  }
  focus() {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
  remove() {
    if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this);
    this.parentNode = null;
  }
}
function fakeDocument() {
  const document = { activeElement: null };
  document.createElement = tag => new FakeElement(tag, document);
  return document;
}
const all = (root, predicate) => {
  const found = [];
  const visit = node => {
    if (!node) return;
    if (predicate(node)) found.push(node);
    for (const child of node.children || []) visit(child);
  };
  visit(root);
  return found;
};
const byClass = (root, cls) =>
  all(root, node => String(node.className || '').split(/\s+/).includes(cls))[0];
const byClassAll = (root, cls) =>
  all(root, node => String(node.className || '').split(/\s+/).includes(cls));
const textOf = root =>
  all(root, node => !node.children || !node.children.length)
    .map(node => node.textContent || '')
    .join(' ');

test('claim fixtures validate and preserve provider wording and private payloads', () => {
  assert.deepEqual(validateAgentResult(clone(golden)), clone(golden));
  assert.deepEqual(validateAgentResult(clone(states)), clone(states));
  assert.deepEqual(validateAgentResult(clone(empty)), clone(empty));
  assert.equal(findClaim(states, 'claim:lhr:observed-target-departures').privatePayload, 'PRIVATE-DO-NOT-RENDER');
  assert.equal(states.candidates[0].claims.length, states.claims.length);
  assert.equal(states.candidates[1].claims.length, 0);
  assert.equal(empty.candidates.length, 0);
  assert.equal(empty.claims.length, 0);
});

test('claim model projects source identity, time bounds, confidence, span and wording', () => {
  const report = clone(states);
  const observed = findClaim(report, 'claim:lhr:observed-target-departures');
  const model = claimModel(observed, report.claims);
  assert.equal(model.source.kind, 'open_dataset');
  assert.equal(model.source.id, 'bts-t100-intl');
  assert.equal(model.source.datasetId, 'bts-t100-intl');
  assert.equal(model.source.datasetVersion, '2026-09');
  assert.match(model.source.contentSha256, /^[0-9a-f]{64}$/);
  assert.equal(model.observedAt, '2026-06');
  assert.equal(model.validFrom, '2026-04');
  assert.equal(model.validTo, '2026-06');
  assert.equal(model.retrievedAt, '2026-12-18T00:00:00.000Z');
  assert.equal(model.confidence, 'high');
  assert.equal(model.span.quote, 'BTS T-100: BA B78X JFK-LHR 540 departures (2026-04..2026-06)');
  assert.equal(model.span.end - model.span.start, model.span.quote.length);
  assert.equal(model.conflict, null);
  assert.equal(model.verification.verified, false, 'historical evidence is not source_verified');
  assert.ok(model.verification.label);
  assert.doesNotMatch(model.verification.label, /已核验|Verified/);
  assert.equal(model.semantics, 'observed');
});

test('verified wording requires complete source evidence', () => {
  const report = clone(states);
  const verified = findClaim(report, 'claim:lhr:source-verified');
  const incomplete = findClaim(report, 'claim:lhr:source-verified-incomplete');
  assert.equal(isVerifiedClaim(verified), true);
  assert.equal(hasVerificationEvidence(verified), true);
  assert.equal(isVerifiedClaim(incomplete), false);
  assert.equal(hasVerificationEvidence(incomplete), false);
  const verifiedModel = claimModel(verified, report.claims);
  const incompleteModel = claimModel(incomplete, report.claims);
  assert.match(verifiedModel.verification.label, /已核验|Verified/);
  assert.doesNotMatch(incompleteModel.verification.label, /已核验|Verified/);
  assert.equal(incompleteModel.verification.verified, false);
  // Missing version or digest each block verified wording.
  for (const remove of ['datasetVersion', 'contentSha256']) {
    const broken = clone(verified);
    delete broken.source[remove];
    assert.equal(isVerifiedClaim(broken), false);
  }
  const userSupplied = clone(verified);
  userSupplied.source = { kind: 'user_supplied', id: 'traveller-note', url: 'https://example.invalid/note' };
  delete userSupplied.retrievedAt;
  assert.equal(hasVerificationEvidence(userSupplied), false, 'user-supplied needs retrievedAt');
  assert.equal(isVerifiedClaim(userSupplied), false);
  userSupplied.retrievedAt = '2026-12-18T00:00:00.000Z';
  assert.equal(hasVerificationEvidence(userSupplied), true);
  assert.equal(isVerifiedClaim(userSupplied), true);
});

test('claim semantics distinguish observed, scheduled, announced, inferred and historical', () => {
  const report = clone(states);
  const labels = [
    claimModel(findClaim(report, 'claim:lhr:observed-target-departures'), report.claims).semanticsLabel,
    claimModel(findClaim(report, 'claim:lhr:current-schedule'), report.claims).semanticsLabel,
    claimModel(findClaim(report, 'claim:lhr:announced'), report.claims).semanticsLabel,
    claimModel(findClaim(report, 'claim:lhr:inferred'), report.claims).semanticsLabel,
  ];
  // Older reports without explicit semantics derive historical from the verdict.
  const derived = clone(findClaim(golden, 'claim:lhr:observed-target-departures'));
  delete derived.semantics;
  labels.push(claimModel(derived, golden.claims).semanticsLabel);
  assert.equal(new Set(labels).size, 5);
  assert.equal(claimModel(derived, golden.claims).semantics, 'historical');
  for (const label of labels) assert.ok(label && !/unknown|未知/i.test(label));
});

test('conflicting spans are grouped and preserve each side exact wording', () => {
  const report = clone(states);
  const groups = claimConflicts(report.claims);
  const conflict = groups.find(group => group.group === 'carrier-ba-operates');
  assert.ok(conflict);
  assert.equal(conflict.claims.length, 2);
  assert.equal(conflict.note, 'Two stored sources report different values.');
  const model = claimModel(findClaim(report, 'claim:lhr:conflict-a'), report.claims);
  assert.equal(model.conflict.group, 'carrier-ba-operates');
  assert.equal(model.conflict.others.length, 1);
  assert.equal(model.conflict.others[0].span.quote, 'A second stored source reports no BA operation on JFK-LHR.');
  assert.notEqual(model.value, model.conflict.others[0].value);
  // Same subject + predicate with different values conflicts even without an explicit group.
  const implicit = claimConflicts([
    { id: 'a', subject: { kind: 'route', id: 'JFK-LHR' }, predicate: 'operates', value: true, verdict: 'historical' },
    { id: 'b', subject: { kind: 'route', id: 'JFK-LHR' }, predicate: 'operates', value: false, verdict: 'historical' },
  ]);
  assert.equal(implicit.length, 1);
  assert.equal(implicit[0].claims.length, 2);
});

test('renderDecision shows distinct empty, stale and conflict views', () => {
  const previous = globalThis.document;
  globalThis.document = fakeDocument();
  try {
    const report = clone(states);
    // One candidate avoids the comparison table in this DOM test; conflict and stale
    // views are report-level and still render.
    report.candidates = [report.candidates[0]];
    const root = renderDecision({ result: { agentResult: report } });
    assert.equal(root.dataset.state, 'ready');
    assert.equal(byClass(root, 'decision-empty'), undefined);
    const stale = byClass(root, 'decision-stale');
    assert.equal(stale.dataset.view, 'stale');
    assert.equal(stale.children[0].textContent, 'Stale evidence');
    assert.ok(byClassAll(stale, 'claim-quote').some(node => node.textContent === 'Observed schedule window ended before the request date.'));
    const conflict = byClass(root, 'decision-conflict');
    assert.equal(conflict.dataset.view, 'conflict');
    assert.equal(conflict.children[0].textContent, 'Conflicting sources');
    const quotes = byClassAll(conflict, 'claim-quote').map(node => node.textContent);
    assert.ok(quotes.includes('BTS T-100 reports BA operating JFK-LHR in the observed months.'));
    assert.ok(quotes.includes('A second stored source reports no BA operation on JFK-LHR.'));
    assert.equal(all(root, node => node.tagName === 'PRE').length, 0);
    assert.equal(all(root, node => node.tagName === 'A').length, 0);
    assert.ok(!textOf(root).includes('PRIVATE-DO-NOT-RENDER'));

    const emptyRoot = renderDecision({ result: { agentResult: clone(empty) } });
    assert.equal(emptyRoot.dataset.state, 'ready');
    const emptyView = byClass(emptyRoot, 'decision-empty');
    assert.equal(emptyView.dataset.view, 'empty');
    assert.equal(byClass(emptyRoot, 'decision-stale'), undefined);
    assert.equal(byClass(emptyRoot, 'decision-conflict'), undefined);
    assert.ok(textOf(emptyView).includes('No linked evidence'));
  } finally {
    globalThis.document = previous;
  }
});

test('a fact opens an inspector with safe diagnostics and exact source wording', () => {
  const previous = globalThis.document;
  globalThis.document = fakeDocument();
  try {
    const report = clone(states);
    report.candidates = [report.candidates[0]];
    const observed = findClaim(report, 'claim:lhr:observed-target-departures');
    observed.source.url = 'https://example.invalid/dataset';
    const calls = [];
    const root = renderDecision(
      { result: { agentResult: report } },
      { onInspect: (factId, candidateCode) => calls.push([factId, candidateCode]) },
    );
    const inspect = byClass(root, 'fact-inspect');
    assert.equal(inspect.dataset.factId, observed.id);
    assert.equal(inspect.dataset.candidateCode, 'LHR');
    inspect.onclick();
    assert.deepEqual(calls, [[observed.id, 'LHR']]);

    const inspector = renderClaimInspector({ result: { agentResult: report } }, { factId: observed.id });
    assert.ok(inspector.root);
    const text = textOf(inspector.root);
    assert.ok(text.includes('bts-t100-intl'));
    assert.ok(text.includes('2026-09'));
    assert.ok(text.includes('13d816962645c49cec4362ad39a95461cf648b7ff4e80bced4abd8febd537af2'));
    assert.ok(text.includes('2026-06'));
    assert.ok(text.includes('2026-04') && text.includes('2026-06'));
    assert.ok(text.includes('High'), 'confidence is shown when present');
    assert.ok(text.includes('https://example.invalid/dataset'));
    assert.ok(text.includes(observed.span.quote), 'exact source wording is preserved');
    assert.equal(byClass(inspector.root, 'claim-inspector').dataset.factId, observed.id);
    assert.equal(all(inspector.root, node => node.tagName === 'A').length, 0, 'source URL stays text, never an anchor or fetch');
    assert.equal(all(inspector.root, node => node.tagName === 'PRE').length, 0);
    const diagnostics = byClass(inspector.root, 'claim-diagnostics');
    assert.equal(diagnostics.tagName, 'DETAILS');
    assert.equal(diagnostics.open, false, 'diagnostics stay opt-in');
    assert.ok(!textOf(inspector.root).includes('PRIVATE-DO-NOT-RENDER'));
    assert.ok(!textOf(inspector.root).includes('privatePayload'));

    const conflict = renderClaimInspector({ result: { agentResult: report } }, { factId: 'claim:lhr:conflict-a' });
    const conflictText = textOf(conflict.root);
    assert.ok(conflictText.includes('carrier-ba-operates'));
    assert.ok(conflictText.includes('A second stored source reports no BA operation on JFK-LHR.'));

    const incomplete = renderClaimInspector({ result: { agentResult: report } }, { factId: 'claim:lhr:source-verified-incomplete' });
    const incompleteText = textOf(incomplete.root);
    assert.doesNotMatch(incompleteText, /已核验|Verified/);
    assert.ok(incompleteText.includes('Verification evidence incomplete'));
    assert.equal(all(incomplete.root, node => node.tagName === 'PRE').length, 0);
  } finally {
    globalThis.document = previous;
  }
});
test('the select control sends exactly the allowlisted select payload', () => {
  const previous = globalThis.document;
  globalThis.document = fakeDocument();
  try {
    // #210: the select callback must carry only the fields the research
    // controller's payload allowlist accepts (airport); an extra field is a
    // typed refusal and the write never leaves the browser. One candidate
    // avoids the comparison table in this DOM test, as in the tests above.
    const report = clone(golden);
    report.candidates = [report.candidates[0]];
    const captured = [];
    const root = renderDecision(
      { result: { agentResult: report }, status: 'ready' },
      { onCandidateAction: (payload) => captured.push(payload), canWrite: true },
    );
    assert.equal(root.dataset.state, 'ready');
    const actionRows = byClassAll(root, 'decision-option-action');
    assert.ok(actionRows.length, 'an eligible candidate carries a select control');
    const control = actionRows[0].children.find(node => node.tagName === 'BUTTON');
    assert.ok(
      ['选择候选 ', 'Select option '].some((prefix) => control.getAttribute('aria-label').startsWith(prefix)),
    );
    control.onclick();
    assert.equal(captured.length, 1);
    assert.deepEqual(Object.keys(captured[0]).sort(), ['airport']);
    assert.match(captured[0].airport, /^[A-Za-z]{3,4}$/);
  } finally {
    globalThis.document = previous;
  }
});
