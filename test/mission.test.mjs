import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {
  MISSION_SCHEMA_VERSION,
  MissionError,
  bumpRevision,
  compileMission,
  constraintValue,
  constraintsOf,
  validateMission,
} from '../src/mission.mjs';

const fixture = JSON.parse(await readFile(new URL('./fixtures/mission/basic.json', import.meta.url)));

test('the shared mission fixture is canonical on the JS side', () => {
  assert.equal(fixture.schemaVersion, MISSION_SCHEMA_VERSION);
  assert.deepEqual(validateMission(fixture), fixture);
});

test('compileMission builds the same mission the fixture froze', () => {
  const compiled = compileMission({
    title: 'Find a 787-10 route from New York',
    missionId: 'fixture-basic',
    origins: ['JFK'],
    destination: ['LHR'],
    maxKm: 20000,
    targetVariant: 'B78X',
    targetAirline: 'BA',
    category: 'aircraft',
    text: 'Find a 787-10 route from New York',
  }, {
    airports: new Set(['JFK', 'LHR']),
    variants: new Set(['B78X']),
    airlines: new Set(['BA']),
  });
  assert.deepEqual(compiled, fixture);
});

test('compileMission normalises codes and keeps provenance explicit', () => {
  const compiled = compileMission({title: 'Tokyo', origins: 'hnd, nrt', maxKm: 1200});
  assert.deepEqual(constraintValue(compiled, 'origin'), ['HND', 'NRT']);
  assert.equal(constraintValue(compiled, 'distance'), 1200);
  assert.deepEqual(compiled.goal.entityIds, ['airport:HND', 'airport:NRT']);
  assert.equal(compiled.goal.kind, 'custom_research');
  assert.ok(compiled.constraints.every(item => item.provenance === 'explicit' && item.hard === true));
});

test('unresolved entities are reported, never silently dropped', () => {
  const compiled = compileMission({title: 'Unknown', origins: ['ZZZ'], targetVariant: 'B78X'}, {
    airports: new Set(['JFK']),
    variants: new Set(['A320']),
  });
  assert.deepEqual(compiled.unresolvedEntities, [
    {kind: 'airport', code: 'ZZZ'},
    {kind: 'aircraft', code: 'B78X'},
  ]);
});

test('validation rejects malformed missions with typed errors', () => {
  const cases = [
    [{...fixture, schemaVersion: 99}, 'unsupported_version'],
    [{...fixture, unknown: true}, 'unknown_field'],
    [{...fixture, constraints: [{id: 'origin', kind: 'origin', op: 'in', value: ['TOOLONG'], hard: true, provenance: 'explicit'}]}, 'invalid_constraint'],
    [{...fixture, goal: {...fixture.goal, kind: 'teleport'}}, 'invalid_goal'],
    [{...fixture, constraints: [...fixture.constraints, {...fixture.constraints[0]}]}, 'invalid_constraint'],
  ];
  for (const [spec, code] of cases) {
    assert.throws(() => validateMission(spec), error => error instanceof MissionError && error.code === code);
  }
});

test('compileMission rejects missing and invalid input', () => {
  assert.throws(() => compileMission({origins: ['JFK']}), error => error.code === 'invalid_value');
  assert.throws(() => compileMission({title: 'No origin'}), error => error.code === 'missing_origin');
  assert.throws(() => compileMission({title: 'Bad cabin', origins: ['JFK'], cabin: 'X'}), error => error.code === 'invalid_cabin');
  assert.throws(() => compileMission({title: 'Bad variant', origins: ['JFK'], targetVariant: 'B!78'}), error => error.code === 'invalid_aircraft');
  assert.throws(() => compileMission({title: 'Long variant', origins: ['JFK'], targetVariant: 'boeing'}), error => error.code === 'invalid_aircraft');
  assert.throws(() => compileMission({title: 'Long airline', origins: ['JFK'], targetAirline: 'british'}), error => error.code === 'invalid_airline');
  assert.throws(() => compileMission({title: 'Too far', origins: ['JFK'], maxKm: 99999}), error => error.code === 'invalid_value');
});

test('bumpRevision invalidates cached candidates without mutating the input', () => {
  const next = bumpRevision(fixture, {goal: {...fixture.goal, text: 'Updated'}});
  assert.equal(next.revision, fixture.revision + 1);
  assert.equal(next.goal.text, 'Updated');
  assert.equal(fixture.revision, 1);
  assert.deepEqual(validateMission(next), next);
});

test('constraint helpers preserve declaration order', () => {
  assert.equal(constraintsOf(fixture, 'aircraft').length, 1);
  assert.equal(constraintValue(fixture, 'aircraft'), 'B78X');
  assert.equal(constraintValue(fixture, 'cabin'), undefined);
});
