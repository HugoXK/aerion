import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {
  AGENT_RESULT_VERSION,
  AgentResultError,
  validateAgentResult,
} from '../src/agent-result.mjs';

const golden = JSON.parse(await readFile(new URL('./fixtures/agent-result/golden.json', import.meta.url)));

const clone = () => JSON.parse(JSON.stringify(golden));
// The response the route evidence evaluation freezes; the Atelier tests and the
// Python API test (server/test_agent_result.py) read the same file.
const routeEvidence = JSON.parse(await readFile(new URL('./fixtures/agent-result/route-evidence.json', import.meta.url)));

test('the golden AgentResult is canonical', () => {
  assert.equal(golden.schemaVersion, AGENT_RESULT_VERSION);
  assert.deepEqual(validateAgentResult(clone()), golden);
});

test('deleting steps does not affect the contract', () => {
  const result = clone();
  delete result.steps;
  assert.deepEqual(validateAgentResult(result), result);
});

test('an unknown hard constraint keeps the candidate out of the selectable set', () => {
  const result = clone();
  const candidate = result.candidates[1];
  assert.equal(candidate.verdict.verdict, 'needs_verification');
  assert.equal(candidate.selectable, false);
  result.candidates.push({
    ...candidate,
    code: 'AMS',
    verdict: {verdict: 'needs_verification', reasons: ['aircraft is unknown']},
    selectable: true,
  });
  assert.throws(() => validateAgentResult(result), error => {
    assert.ok(error instanceof AgentResultError);
    assert.ok(error.errors.some(message => message.includes('selectable')));
    return true;
  });
});

test('unknown and violated checks stay distinguishable', () => {
  const result = clone();
  result.candidates[1].constraints[2].status = 'violated';
  assert.deepEqual(validateAgentResult(result), result);
  result.candidates[1].constraints[2].status = 'maybe';
  assert.throws(() => validateAgentResult(result), AgentResultError);
});

test('a malformed claim is rejected instead of rendered partially', () => {
  const result = clone();
  result.claims[0].verification = null;
  assert.throws(() => validateAgentResult(result), error => {
    assert.ok(error.errors.some(message => message.includes('.verification')));
    return true;
  });
});

test('map layers must carry explicit semantics and coordinates', () => {
  const result = clone();
  result.mapLayers[0].points[0].semantics = 'probably';
  assert.throws(() => validateAgentResult(result), AgentResultError);
  result.mapLayers[0].points[0].semantics = 'inferred';
  delete result.mapLayers[0].points[0].lat;
  assert.throws(() => validateAgentResult(result), AgentResultError);
});

test('an invalid execution status is rejected', () => {
  const result = clone();
  result.executionStatus.state = 'thinking';
  assert.throws(() => validateAgentResult(result), AgentResultError);
  result.executionStatus.state = 'ready';
  result.executionStatus.toolCalls = -1;
  assert.throws(() => validateAgentResult(result), AgentResultError);
});

test('claim provenance fields validate without touching provider wording', () => {
  const result = clone();
  for (const change of [
    x => { x.claims[0].confidence = '95%'; },
    x => { x.claims[0].semantics = 'probably'; },
    x => { x.claims[0].span = { start: 4, end: 4, quote: 'x' }; },
    x => { x.claims[0].span = { start: -1, end: 2, quote: 'x' }; },
    x => { x.claims[0].span = { start: 0, end: 2, quote: '' }; },
    x => { x.claims[0].span = 'a quote'; },
    x => { x.claims[0].conflict = { note: 'missing group' }; },
    x => { x.claims[0].conflictGroup = ''; },
    x => { x.claims[0].source = { kind: 'open_dataset' }; },
    x => { x.claims[0].observedAt = 202606; },
    x => { x.claims[0].verification.supported = 'yes'; },
  ]) {
    const broken = clone();
    change(broken);
    assert.throws(() => validateAgentResult(broken), AgentResultError);
  }
  const extended = clone();
  extended.claims[0].confidence = 'medium';
  extended.claims[0].semantics = 'inferred';
  extended.claims[0].conflictGroup = 'g1';
  extended.claims[0].conflict = { group: 'g1', note: 'two sources disagree' };
  extended.claims[0].span = { start: 0, end: 5, quote: 'exact' };
  extended.claims[0].source.url = 'https://example.invalid/source';
  assert.deepEqual(validateAgentResult(extended), extended);
});

test('an unknown availability version is skipped; a field that is not an object still fails', () => {
  const other = JSON.parse(JSON.stringify(routeEvidence));
  for (const c of other.candidates) c.availability = {version: 2, level: 'nonsense'};
  assert.doesNotThrow(() => validateAgentResult(other));
  for (const malformed of ['none', 7, []]) {
    const broken = JSON.parse(JSON.stringify(routeEvidence));
    broken.candidates[0].availability = malformed;
    assert.throws(() => validateAgentResult(broken), error => error.errors.some(message => message.includes('.availability must be an object')));
  }
});

test('availability is optional and strictly checked, as on the Python side', () => {
  assert.equal(golden.candidates.some(c => c.availability !== undefined), false);
  assert.doesNotThrow(() => validateAgentResult(routeEvidence));
  for (const [change, fragment] of [
    [a => { a.level = 'direct_flight'; }, '.level'],
    [a => { a.evidence = 'guess'; }, '.evidence'],
    [a => { a.explorationOnly = false; }, '.explorationOnly'],
    [a => { a.currentService = 'scheduled'; }, '.currentService'],
    [a => { a.reasons = 'none'; }, '.reasons'],
  ]) {
    const broken = JSON.parse(JSON.stringify(routeEvidence));
    // The last candidate is exploration only, so flipping the flag breaks it.
    change(broken.candidates[broken.candidates.length - 1].availability);
    assert.throws(() => validateAgentResult(broken), error => {
      assert.ok(error instanceof AgentResultError);
      return error.errors.some(message => message.includes(fragment));
    });
  }
});

// Blocker explanation (#230): optional on a candidate and checked when present.
const missingProof = (code, constraintId = 'aircraft') => ({
  candidateCode: code,
  verdict: 'needs_verification',
  blocker: null,
  verification: {constraintId, kind: constraintId,
    reason: 'historical absence of the target aircraft does not prove future operation'},
  remainingBlockers: [{constraintId: 'airline', kind: 'airline', status: 'unknown'}],
  remainingCount: 1,
  proposedBrief: null,
  changed: null,
  conflict: null,
});

const proposal = (code, constraintId = 'distance') => ({
  candidateCode: code,
  verdict: 'ineligible',
  blocker: {constraintId, kind: constraintId, op: 'lte', hard: true, provenance: 'explicit', status: 'violated',
    reason: 'great-circle distance is 6119.4 km', value: 5000,
    adjustment: {field: 'maxKm', unit: 'km', from: 5000, to: 6120, boundary: 'inclusive'}},
  verification: null,
  remainingBlockers: [],
  remainingCount: 0,
  proposedBrief: {title: 'Find a 787-10 route from New York', origins: ['JFK'], maxKm: 6120},
  changed: {field: 'maxKm', constraintId},
  conflict: null,
});

const blockedCandidate = explanation => ({
  ...clone().candidates[1],
  code: 'LHR',
  selectable: false,
  verdict: {verdict: 'ineligible', reasons: ['distance is violated: great-circle distance is 6119.4 km']},
  explanation,
});

test('a well-formed explanation is accepted, and a result without one still is', () => {
  const result = clone();
  assert.equal(result.candidates.some(candidate => candidate.explanation !== undefined), false);
  assert.deepEqual(validateAgentResult(result), result);
  result.candidates[1].explanation = missingProof(result.candidates[1].code);
  result.candidates.push(blockedCandidate(proposal('LHR')));
  assert.deepEqual(validateAgentResult(result), result);
  // A conflict is stated and nothing is proposed.
  const conflicted = proposal('LHR');
  conflicted.blocker.adjustment = null;
  conflicted.proposedBrief = null;
  conflicted.changed = null;
  conflicted.conflict = {field: 'maxKm', briefValue: 4000, missionValue: 5000};
  result.candidates[result.candidates.length - 1] = blockedCandidate(conflicted);
  assert.deepEqual(validateAgentResult(result), result);
});

test('a malformed explanation is rejected instead of rendered partially', () => {
  const code = clone().candidates[1].code;
  const withProof = change => {
    const result = clone();
    result.candidates[1].explanation = change(missingProof(code));
    return result;
  };
  const rejected = (result, fragment) => assert.throws(() => validateAgentResult(result), error => {
    assert.ok(error instanceof AgentResultError);
    assert.ok(error.errors.some(message => message.includes(fragment)), error.errors.join('; '));
    return true;
  });
  rejected(withProof(explanation => ({...explanation, candidateCode: 'XXX'})), '.candidateCode');
  rejected(withProof(explanation => ({...explanation, verdict: 'ineligible'})), '.verdict');
  rejected(withProof(explanation => ({...explanation, remainingCount: 2})), '.remainingCount');
  rejected(withProof(() => 'none'), '.explanation must be an object');
  // A proposal is three fields together.
  const partial = proposal('LHR');
  delete partial.proposedBrief;
  const result = clone();
  result.candidates.push(blockedCandidate(partial));
  rejected(result, 'together');
  // An ineligible candidate must name its blocker.
  const unnamed = proposal('LHR');
  unnamed.blocker = null;
  const nameless = clone();
  nameless.candidates.push(blockedCandidate(unnamed));
  rejected(nameless, 'must name one blocker');
});

test('explanation: null and a conflict without both values are rejected, as on the Python side', () => {
  // The same shapes run in server/test_agent_result.py. A shape that one
  // validator accepts and the other rejects is a defect in the contract.
  const rejectedShape = (result, fragment) => assert.throws(() => validateAgentResult(result), error => {
    assert.ok(error instanceof AgentResultError);
    assert.ok(error.errors.some(message => message.includes(fragment)), error.errors.join('; '));
    return true;
  });
  const conflicted = values => {
    const explanation = proposal('LHR');
    explanation.blocker.adjustment = null;
    explanation.proposedBrief = null;
    explanation.changed = null;
    explanation.conflict = {field: 'maxKm', ...values};
    const result = clone();
    result.candidates.push(blockedCandidate(explanation));
    return result;
  };
  // Shape 1: present but null is not absent.
  const nulled = clone();
  nulled.candidates[1].explanation = null;
  rejectedShape(nulled, '.explanation must be an object');
  // Shape 2: a conflict states neither, one or the other of its two values.
  rejectedShape(conflicted({}), '.conflict.briefValue must be a number or null');
  rejectedShape(conflicted({briefValue: 4000}), '.conflict.missionValue must be a number or null');
  rejectedShape(conflicted({missionValue: 5000}), '.conflict.briefValue must be a number or null');
  // Shape 3: both values are stated as null. Shape 4: both as numbers.
  for (const values of [{briefValue: null, missionValue: null}, {briefValue: 4000, missionValue: 5000}]) {
    const result = conflicted(values);
    assert.deepEqual(validateAgentResult(result), result);
  }
});
