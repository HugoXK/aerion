import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {decisionModel, comparableRows} from '../src/next/decisions.mjs';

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
