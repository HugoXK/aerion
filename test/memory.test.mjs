import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalizeArchive } from '../src/schema.mjs';
import {
  MEMORY_FORMAT,
  MEMORY_KINDS,
  MemoryError,
  addMemory,
  clearMemory,
  exportMemory,
  listMemory,
  memoryPreferences,
  removeMemory,
  updateMemory,
} from '../src/domain/memory.mjs';

const airports = new Map(JSON.parse(readFileSync('data/airports.json')).map(row => [row[0], row]));

test('every memory item carries a source and an updatedAt and covers the listed preference kinds', () => {
  const kinds = MEMORY_KINDS.map(kind => kind.id);
  for (const kind of ['home_airport', 'positioning_range', 'cabin_preference', 'seat_preference', 'alliance_preference', 'carrier_preference', 'experienced_type', 'wished_type', 'experienced_cabin', 'wished_cabin', 'budget', 'holiday', 'connection_time', 'tradeoff', 'research_history']) {
    assert.ok(kinds.includes(kind), kind + ' is missing');
  }
  const state = addMemory({ flights: [] }, { id: 'm1', kind: 'home_airport', value: 'PVG', number: 20 }, { now: '2026-12-18T10:00:00Z' });
  const item = state.memory[0];
  assert.equal(item.source.kind, 'user');
  assert.equal(item.updatedAt, '2026-12-18T10:00:00Z');
  assert.equal(item.createdAt, '2026-12-18T10:00:00Z');
  assert.equal(item.scope, 'permanent');
  assert.equal(item.number, 20);
  const imported = addMemory(state, { id: 'm2', kind: 'budget', value: '5000', source: { kind: 'import', ref: 'file.json' } }, { now: '2026-12-18T11:00:00Z' });
  assert.deepEqual(imported.memory[1].source, { kind: 'import', ref: 'file.json' });
});

test('memory items are editable with a new updatedAt and the same source contract', () => {
  let state = addMemory({ flights: [] }, { id: 'm1', kind: 'cabin_preference', value: 'Y', source: { kind: 'user' } }, { now: '2026-12-18T10:00:00Z' });
  state = updateMemory(state, 'm1', { value: 'J', number: 3, source: { kind: 'user', ref: 'settings' } }, { now: '2026-12-18T12:00:00Z' });
  assert.equal(state.memory[0].value, 'J');
  assert.equal(state.memory[0].number, 3);
  assert.equal(state.memory[0].updatedAt, '2026-12-18T12:00:00Z');
  assert.equal(state.memory[0].createdAt, '2026-12-18T10:00:00Z');
  assert.equal(state.memory[0].source.ref, 'settings');
  assert.throws(() => updateMemory(state, 'missing', { value: 'F' }), error => error instanceof MemoryError && error.code === 'memory_missing');
  assert.throws(() => updateMemory(state, 'm1', { value: '' }), error => error.code === 'value_required');
});

test('memory is exportable, searchable and deletable without leaving a copy behind', () => {
  let state = addMemory({ flights: [] }, { id: 'm1', kind: 'home_airport', value: 'PVG' }, { now: '2026-12-18T10:00:00Z' });
  state = addMemory(state, { id: 'm2', kind: 'research_history', value: 'PVG-SFO winter award availability', adopted: true, source: { kind: 'agent', ref: 'research_1' } }, { now: '2026-12-18T11:00:00Z' });
  const exported = exportMemory(state, { now: '2026-12-18T12:00:00Z' });
  assert.equal(exported.format, MEMORY_FORMAT);
  assert.equal(exported.items.length, 2);
  assert.ok(exported.items.every(item => item.source && item.updatedAt));
  assert.equal(exported.items[1].adopted, true);
  assert.equal(listMemory(state, { kind: 'home_airport' }).length, 1);
  assert.equal(listMemory(state, { query: 'winter' }).length, 1);
  const removed = removeMemory(state, 'm1');
  assert.deepEqual(removed.memory.map(item => item.id), ['m2']);
  assert.equal(JSON.stringify(removed).includes('PVG'), true, 'only the remaining research item mentions PVG');
  assert.equal(JSON.stringify(removed.memory).includes('"home_airport"'), false);
  assert.equal(clearMemory(state).memory.length, 0);
  assert.throws(() => removeMemory(state, 'missing'), error => error.code === 'memory_missing');
});

test('a one-off trip request never becomes a permanent preference', () => {
  const before = { flights: [], memory: [] };
  for (const input of [
    { kind: 'budget', value: '5000', oneOff: true },
    { kind: 'budget', value: '5000', scope: 'trip' },
  ]) {
    assert.throws(() => addMemory(before, input), error => error instanceof MemoryError && error.code === 'one_off_not_permanent');
  }
  assert.deepEqual(before.memory, []);
  // An imported trip-scoped item stays visible in storage but is never a preference.
  const imported = normalizeArchive({
    version: 8,
    flights: [],
    missions: [],
    memory: [
      { id: 'trip1', kind: 'budget', value: '5000', scope: 'trip', source: { kind: 'import' }, updatedAt: '2026-12-18T10:00:00Z' },
      { id: 'perm1', kind: 'home_airport', value: 'PVG', source: { kind: 'user' }, updatedAt: '2026-12-18T10:00:00Z' },
    ],
  }, airports);
  assert.deepEqual(memoryPreferences(imported).map(item => item.id), ['perm1']);
});

test('the archive schema normalises memory with source, updatedAt, kind and limits', () => {
  const archive = normalizeArchive({
    version: 7,
    flights: [],
    missions: [],
    memory: [
      { id: 'm1', kind: 'connection_time', value: '90', number: 90, source: 'settings', updatedAt: '2026-12-18T10:00:00Z' },
    ],
  }, airports);
  assert.equal(archive.version, 8);
  assert.equal(archive.memory.length, 1);
  assert.deepEqual(archive.memory[0].source, { kind: 'import', ref: 'settings' });
  assert.equal(archive.memory[0].updatedAt, '2026-12-18T10:00:00Z');
  assert.throws(
    () => normalizeArchive({ version: 8, flights: [], missions: [], memory: [{ id: 'm1', kind: 'budget', value: '1', source: { kind: 'user' } }] }, airports),
    error => error.code === 'invalid_field' && error.details.path === 'updatedAt',
  );
  assert.throws(
    () => normalizeArchive({ version: 8, flights: [], missions: [], memory: [{ id: 'm1', kind: 'unknown_kind', value: '1', source: { kind: 'user' }, updatedAt: '2026-12-18T10:00:00Z' }] }, airports),
    error => error.code === 'invalid_field' && error.details.path === 'kind',
  );
});
