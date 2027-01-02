import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {selectLanguage} from '../src/next/messages.mjs';
import {decisionModel, comparableRows, evidenceGroups, renderDecision} from '../src/next/decisions.mjs';

// The response the route evidence evaluation freezes (bench/route_evidence_eval.py);
// the Python API test reads the same file.
const routeEvidence = JSON.parse(readFileSync('test/fixtures/agent-result/route-evidence.json', 'utf8'));

// The smallest document the decision view needs; nothing is laid out.
class FakeElement {
  constructor(tag, ownerDocument) {
    Object.assign(this, {tagName: String(tag).toUpperCase(), ownerDocument, attributes: new Map(), dataset: {},
      children: [], options: [], rows: [], parentNode: null, hidden: false, disabled: false, open: false, value: '', textContent: '', className: '', id: ''});
  }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  append(...nodes) { for (const item of nodes) { if (!item) continue; item.parentNode = this; this.children.push(item); } }
  click() { this.onclick?.(); }
  add(...items) { this.options.push(...items); this.append(...items); }
  replaceChildren(...items) { for (const child of this.children) child.parentNode = null; this.children = []; this.rows = []; this.append(...items); }
  createTHead() { return this.part('thead'); }
  createTBody() { return this.part('tbody'); }
  part(tag) { const item = new FakeElement(tag, this.ownerDocument); this.append(item); return item; }
  insertRow() { const row = this.part('tr'); this.rows.push(row); return row; }
  insertCell() { return this.part('td'); }
}
const withDocument = run => {
  const previous = globalThis.document, previousOption = globalThis.Option;
  globalThis.document = {activeElement: null, createElement: tag => new FakeElement(tag)};
  globalThis.Option = class { constructor(text, value) { this.text = text; this.value = value; } };
  try { return run(); } finally { globalThis.document = previous; globalThis.Option = previousOption; }
};
const descendants = (root, predicate) => {
  const found = [];
  const visit = item => { if (predicate(item)) found.push(item); for (const child of item.children ?? []) visit(child); };
  visit(root);
  return found;
};

const golden = JSON.parse(readFileSync('test/fixtures/agent-result/golden.json', 'utf8'));
test('Atelier resolves evidence references without changing the report or elevating history', () => {
  const input = structuredClone(golden);
  const model = decisionModel({agentResult: input});
  assert.equal(model.state, 'ready');
  assert.equal(model.candidates[0].facts[0].verdict, 'historical');
  assert.equal(model.candidates[1].qualification, 'needs_verification');
  assert.deepEqual(input, golden);
  const rows = comparableRows(model.candidates);
  assert.ok(rows.some(row => row.differs));
  assert.ok(rows.some(row => !row.differs));
});
test('invalid, contradictory or ambiguous reports fail closed', () => {
  assert.equal(decisionModel({}).state, 'legacy');
  for (const change of [
    x => { x.schemaVersion++; },
    x => { x.candidates[1].selectable = true; },
    x => { x.candidates[0].constraints[0].status = 'unknown'; },
    x => { x.claims = []; },
    x => { x.claims.push(x.claims[0]); },
  ]) {
    const agentResult = structuredClone(golden);
    change(agentResult);
    assert.equal(decisionModel({agentResult}).state, 'invalid');
  }
});

test('the shared route evidence response is grouped by level, exploration-only suggestions last', () => {
  const input = structuredClone(routeEvidence);
  const model = decisionModel({agentResult: input});
  assert.equal(model.state, 'ready');
  assert.deepEqual(evidenceGroups(model.candidates).map(([level, members]) => [level, members.length]), [
    ['published_schedule', 2], ['historical_observation', 2], ['unknown_or_conflicting', 2], ['geographic_candidate', 16]]);
  for (const [, members] of evidenceGroups(model.candidates)) {
    for (const c of members) assert.equal(c.availability.explorationOnly, c.availability.level === 'geographic_candidate');
  }
  assert.deepEqual(input, routeEvidence);
});

test('the exploration-only filter is reversible and changes nothing in the report', () => {
  const job = {result: {agentResult: structuredClone(routeEvidence)}};
  const before = JSON.stringify(job);
  const view = withDocument(() => renderDecision(job));
  assert.equal(view.dataset.state, 'ready');
  const filter = descendants(descendants(view, n => n.className === 'decision-filter')[0], n => n.tagName === 'BUTTON')[0];
  const section = descendants(view, n => n.className === 'decision-exploration')[0];
  assert.equal(descendants(section, n => n.className === 'decision-option').length, 16);
  assert.ok(descendants(view, n => n.tagName === 'H4').some(n => /Exploration only|仅探索/.test(n.textContent)));
  filter.click();
  assert.equal(section.hidden, true);
  assert.equal(filter.getAttribute('aria-pressed'), 'true');
  assert.match(filter.textContent, /Show 16|显示 16/);
  filter.click();
  assert.equal(section.hidden, false);
  assert.equal(filter.getAttribute('aria-pressed'), 'false');
  assert.equal(JSON.stringify(job), before);
});

test('an availability version this build does not understand renders as if the field were absent', () => {
  const other = structuredClone(routeEvidence);
  for (const c of other.candidates) c.availability = {version: 2, level: 'geographic_candidate', explorationOnly: true};
  const model = decisionModel({agentResult: other});
  assert.equal(model.state, 'ready');
  assert.deepEqual(evidenceGroups(model.candidates).map(([level, members]) => [level, members.length]), [[null, 22]]);
  const view = withDocument(() => renderDecision({result: {agentResult: other}}));
  assert.equal(descendants(view, n => n.tagName === 'H4').length, 0);
  assert.equal(descendants(view, n => n.className === 'decision-filter').length, 0);
  assert.equal(descendants(view, n => n.className === 'decision-exploration').length, 0);
  assert.equal(descendants(view, n => n.className === 'decision-option').length, 22);
  assert.ok(descendants(view, n => typeof n.textContent === 'string' && /Criteria match, service unconfirmed|仅匹配条件，航线待核实/.test(n.textContent)).length);
});

// Blocker explanation (#230): read-only, and shown to every reader of the report.
const proposed = (code, remainingBlockers = []) => ({
  candidateCode: code, verdict: 'ineligible',
  blocker: {constraintId: 'distance', kind: 'distance', op: 'lte', hard: true, provenance: 'explicit', status: 'violated',
    reason: 'great-circle distance is 6119.4 km', value: 5000,
    adjustment: {field: 'maxKm', unit: 'km', from: 5000, to: 6120, boundary: 'inclusive'}},
  verification: null, remainingBlockers, remainingCount: remainingBlockers.length,
  proposedBrief: {title: 'Find a 787-10 route from New York', origins: ['JFK'], maxKm: 6120},
  changed: {field: 'maxKm', constraintId: 'distance'}, conflict: null,
});
const withoutProposal = (code, change) => {
  const explanation = proposed(code);
  explanation.blocker.adjustment = null;
  explanation.proposedBrief = null;
  explanation.changed = null;
  return Object.assign(explanation, change);
};
const explained = explanation => ({
  ...structuredClone(golden).candidates[1], code: explanation.candidateCode, km: 6119.4, selectable: false,
  verdict: {verdict: explanation.verdict, reasons: ['distance is violated']}, explanation,
});
const withExplanations = (...explanations) => {
  const agentResult = structuredClone(routeEvidence);
  agentResult.candidates.push(...explanations.map(explained));
  return {status: 'ready', result: {agentResult}};
};
const controls = view => descendants(view, n => n.className === 'decision-option-explanation');
const texts = control => descendants(control, n => typeof n.textContent === 'string' && n.textContent).map(n => n.textContent);
const remaining = (kind, status) => ({constraintId: kind, kind, status});

test('an option that is not selectable carries the explanation the node stated; one without it carries no control', () => {
  const view = withDocument(() => renderDecision(withExplanations()));
  assert.equal(controls(view).length, 0);
  const view2 = withDocument(() => renderDecision(withExplanations(proposed('LHR'))));
  const [control] = controls(view2);
  assert.equal(control.tagName, 'DETAILS');
  assert.equal(control.children[0].tagName, 'SUMMARY');
  assert.match(control.children[0].textContent, /Why this option cannot be selected|该候选为什么不可选定/);
  const lines = texts(control);
  assert.ok(lines.some(line => /^Distance: [\d,.]+ km$|^距离：[\d,.]+ km$/.test(line)), lines.join(' | '));
  assert.ok(lines.some(line => /^Proposed change: [\d,.]+ km → [\d,.]+ km$|^建议的改动：[\d,.]+ km → [\d,.]+ km$/.test(line)), lines.join(' | '));
  assert.ok(lines.some(line => /^(Basis: |依据：).*[\d,.]+ km$/.test(line)), lines.join(' | '));
  assert.ok(lines.includes('No other required constraint is unmet.') || lines.includes('没有其他未满足的必要条件。'));
  // Read-only: nothing to press, to type into or to choose inside the control.
  for (const tag of ['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'TEXTAREA']) {
    assert.equal(descendants(control, n => n.tagName === tag).length, 0, tag);
  }
});

test('opening and closing the control sends nothing, calls nothing and changes nothing', () => {
  const job = withExplanations(proposed('LHR'), withoutProposal('CDG', {
    verdict: 'needs_verification', blocker: null,
    verification: {constraintId: 'aircraft', kind: 'aircraft',
      reason: 'historical absence of the target aircraft does not prove future operation'},
    remainingBlockers: [remaining('airline', 'unknown')], remainingCount: 1}));
  const before = JSON.stringify(job);
  const requests = [], actions = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (...args) => { requests.push(args); };
  try {
    const view = withDocument(() => renderDecision(job, {onCandidateAction: action => actions.push(action)}));
    const opened = controls(view);
    assert.equal(opened.length, 2);
    for (const control of opened) {
      assert.equal(control.open, false);
      assert.equal(control.children[0].onclick, undefined);
      control.open = true;
      control.open = false;
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(requests.length, 0);
  assert.equal(actions.length, 0);
  assert.equal(JSON.stringify(job), before);
});

test('a viewer sees the explanation and no selection sentence; a writer sees both', () => {
  const job = withExplanations(proposed('LHR'));
  const viewer = withDocument(() => renderDecision(job));
  assert.equal(controls(viewer).length, 1);
  assert.equal(descendants(viewer, n => n.className === 'decision-option-blocked').length, 0);
  const writer = withDocument(() => renderDecision(job, {onCandidateAction: () => {}, canWrite: true}));
  assert.equal(controls(writer).length, 1);
  assert.equal(descendants(writer, n => n.className === 'decision-option-blocked').length, 1);
});

test('without a proposal the control states the blocker, the missing proof or the disagreement, and no change', () => {
  const noAdjustment = withoutProposal('LHR');
  const needsProof = withoutProposal('CDG', {verdict: 'needs_verification', blocker: null,
    verification: {constraintId: 'aircraft', kind: 'aircraft', reason: 'no stored evidence can decide this constraint'}});
  const disagrees = withoutProposal('KIX', {conflict: {field: 'maxKm', briefValue: 4000, missionValue: 5000}});
  const unknownValues = withoutProposal('MEX', {conflict: {field: 'maxKm', briefValue: null, missionValue: null}});
  const view = withDocument(() => renderDecision(withExplanations(noAdjustment, needsProof, disagrees, unknownValues)));
  const [blocked, proof, conflict, unstated] = controls(view).map(texts);
  const change = /^Proposed change:|^建议的改动：/;
  assert.equal(blocked.some(line => change.test(line)), false);
  assert.ok(blocked.some(line => /^(Basis: |依据：)/.test(line)));
  assert.equal(proof.some(line => change.test(line)), false);
  assert.ok(proof.some(line => /^(Missing proof for Aircraft: |机型仍缺证明：)/.test(line)));
  assert.equal(conflict.some(line => change.test(line)), false);
  assert.ok(conflict.some(line => /^(The brief and the stored mission disagree, so no change is proposed\. Brief: |研究条件与保存的任务不一致，因此不建议改动。条件：)[\d,.]+ km(; stored mission: |；保存的任务：)[\d,.]+ km$/.test(line)), conflict.join(' | '));
  assert.ok(unstated.some(line => /Brief: Unknown; stored mission: Unknown|条件：Unknown；保存的任务：Unknown/.test(line)), unstated.join(' | '));
});

test('the remaining blockers are listed as received, without a rank', () => {
  const forward = proposed('LHR', [remaining('airline', 'unknown'), remaining('cabin', 'violated')]);
  const backward = proposed('CDG', [remaining('cabin', 'violated'), remaining('airline', 'unknown')]);
  const view = withDocument(() => renderDecision(withExplanations(forward, backward)));
  const lists = controls(view).map(control => descendants(control, n => n.tagName === 'LI').map(n => n.textContent));
  assert.deepEqual(lists[0], ['Airline · Unknown', 'Cabin · Not met']);
  assert.deepEqual(lists[1], ['Cabin · Not met', 'Airline · Unknown']);
  assert.equal(descendants(view, n => n.tagName === 'OL').length, 0);
  for (const items of lists) for (const item of items) assert.doesNotMatch(item, /\d|first|most|首先|最重要/);
  for (const control of controls(view)) {
    assert.ok(texts(control).includes('2 more required constraints are not met:'), texts(control).join(' | '));
  }
});

test('the control is stated in Chinese as well', () => {
  const job = withExplanations(proposed('LHR', [remaining('airline', 'unknown')]));
  try {
    selectLanguage('zh');
    const [control] = controls(withDocument(() => renderDecision(job)));
    const lines = texts(control);
    assert.match(control.children[0].textContent, /该候选为什么不可选定/);
    assert.ok(lines.some(line => /^距离：[\d,.]+ km$/.test(line)), lines.join(' | '));
    assert.ok(lines.some(line => /^建议的改动：[\d,.]+ km → [\d,.]+ km$/.test(line)), lines.join(' | '));
    assert.ok(lines.some(line => /^依据：[\d,.]+ km$/.test(line)), lines.join(' | '));
    assert.ok(lines.includes('另有 1 项必要条件未满足：'), lines.join(' | '));
    assert.deepEqual(descendants(control, n => n.tagName === 'LI').map(n => n.textContent), ['航司 · 未知']);
  } finally {
    selectLanguage('auto');
  }
});
