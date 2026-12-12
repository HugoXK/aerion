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
