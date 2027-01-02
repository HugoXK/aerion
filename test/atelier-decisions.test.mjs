import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {canonicalJson, decisionModel, comparableRows, evidenceGroups, renderDecision} from '../src/next/decisions.mjs';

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

// The consent text is one canonical JSON, written the same way by the server
// (#230, N2). The Python test server/test_mission.py reads the same vectors.
const briefVectors = JSON.parse(readFileSync('test/fixtures/agent-result/replan-brief-vectors.json', 'utf8'));

test('the canonical brief text matches the shared vectors byte for byte', () => {
  assert.equal(canonicalJson({ title: 'T', origins: ['PVG'], maxKm: 5000 }), '{"maxKm":5000,"origins":["PVG"],"title":"T"}');
  for (const vector of briefVectors.vectors) {
    const text = canonicalJson(vector.brief);
    assert.ok(Buffer.from(text, 'utf8').equals(Buffer.from(vector.canonical, 'utf8')), vector.name);
    assert.equal(createHash('sha256').update(text, 'utf8').digest('hex'), vector.sha256, vector.name);
  }
});

test('both sides refuse the same values for the canonical brief text', () => {
  for (const vector of briefVectors.rejected) {
    assert.throws(() => canonicalJson(vector.value), TypeError, vector.name);
  }
  for (const value of [{ maxKm: NaN }, { maxKm: Infinity }, { maxKm: undefined }, { x: new Date(0) }]) {
    assert.throws(() => canonicalJson(value), TypeError);
  }
});
