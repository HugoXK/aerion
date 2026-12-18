import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalizeArchive, normalizeFlight } from '../src/schema.mjs';
import {
  WorkbenchError,
  acceptItem,
  buildWorkbench,
  bulkAccept,
  bulkReject,
  editItem,
  rejectItem,
  validateReport
} from '../src/verification-workbench.mjs';

const airports = new Map(JSON.parse(readFileSync('data/airports.json')).map(row => [row[0], row]));
const NOW = '2026-12-18T00:00:00.000Z';

const leg = (id, over = {}) => normalizeFlight({
  id,
  date: '2025-01-01',
  from: 'PVG',
  to: 'SFO',
  status: 'flown',
  marketingCarrier: 'MU',
  flightNumber: 'MU' + id.replace(/\D/g, ''),
  ...over
}, airports, { generateId: false });

const archive = flights => normalizeArchive({ version: 7, flights, missions: [] }, airports);

const artifact = (id, kind = 'text', over = {}) => ({
  id,
  kind,
  origin: `file:fixture/${id}.txt`,
  receivedAt: NOW,
  contentSha256: 'a'.repeat(64),
  ...over
});

const reportFor = (id, over = {}) => {
  const art = over.artifact || artifact('art_1');
  const proposal = over.proposal;
  return {
    version: 1,
    outcome: 'partial',
    subject: { kind: 'leg', id, key: null },
    stated: {
      kind: 'leg',
      id,
      date: '2025-01-01',
      origin: 'PVG',
      destination: 'SFO',
      marketingCarrier: 'MU',
      flightNumber: 'MU1',
      status: 'flown',
      ...over.stated
    },
    dimensions: {
      flight_exists: { state: 'verified', value: 'yes', field: null, evidenceIds: [art.id], sources: [], basis: 'source states the flight exists' },
      flight_operated: { state: 'verified', value: 'yes', field: null, evidenceIds: [art.id], sources: [], basis: 'source states the flight operated' },
      traveller_flew: { state: 'unknown', value: null, field: null, evidenceIds: [], sources: [], basis: 'only the traveller can confirm they were on a flight' },
      operating_carrier: { state: proposal?.field === 'operatingCarrier' ? 'unknown' : 'unknown', value: null, field: 'operatingCarrier', evidenceIds: [], sources: [], basis: 'no source states the operator' },
      registration: { state: 'unknown', value: null, field: 'registration', evidenceIds: [], sources: [], basis: 'no source states a registration' },
      actual_type: { state: 'unknown', value: null, field: 'aircraftActual', evidenceIds: [], sources: [], basis: 'no source states the aircraft type' }
    },
    conflicts: over.conflicts || [],
    proposals: proposal ? [proposal] : [],
    artifacts: [art],
    evidence: [],
    assertions: [],
    changeSet: null,
    unknowns: [{ dimension: 'traveller_flew', reason: 'never_concluded' }],
    limits: [],
    generatedAt: NOW,
    error: null,
    ...over
  };
};

test('the room groups legs by kind and writes nothing while loading', () => {
  const state = archive([
    leg('f1', { from: 'PVG', to: 'SFO' }),
    leg('f2', { status: 'unknown', from: 'PVG', to: 'HND' })
  ]);
  const before = JSON.stringify(state);
  const first = reportFor('f1', {
    proposal: { field: 'aircraftActual', to: 'B789', evidenceIds: ['art_1'], writable: true, reason: '' }
  });
  const second = reportFor('f2', {
    artifact: artifact('art_2', 'file'),
    proposal: { field: 'aircraftActual', to: 'A359', evidenceIds: ['art_2'], writable: true, reason: '' }
  });
  const result = buildWorkbench(state, [first, second]);
  assert.deepEqual(result.groups.map(group => group.id), [
    'missing_date', 'unknown_type', 'codeshare_conflict', 'unconfirmed_experience'
  ]);
  assert.equal(result.groups[1].items.length, 2, 'both legs have an unknown type');
  assert.equal(result.groups[3].items.length, 1, 'only the unconfirmed leg is in the experience group');
  const item = result.groups[1].items.find(entry => entry.legId === 'f1');
  assert.equal(item.suggested, 'B789');
  assert.equal(item.base, 1);
  assert.deepEqual(item.evidenceIds, ['art_1']);
  assert.equal(item.evidence[0].kind, 'text');
  assert.equal(result.groups[1].bulkKind, null, 'text and file evidence may not be batched together');
  assert.equal(JSON.stringify(state), before, 'loading a report or opening the room writes nothing');
});

test('accept files the evidence, writes the field through the queue and audits the decision', () => {
  const state = archive([leg('f1')]);
  const report = reportFor('f1', {
    proposal: { field: 'aircraftActual', to: 'B789', evidenceIds: ['art_1'], writable: true, reason: '' }
  });
  const item = buildWorkbench(state, [report]).items.find(entry => entry.kind === 'unknown_type');
  const result = acceptItem(state, item, { airports, now: NOW });
  assert.equal(result.outcome, 'applied');
  assert.equal(result.written, 1);
  assert.equal(result.state.flights[0].aircraftActual, 'B789');
  assert.equal(result.state.changeSets.length, 1);
  const set = result.state.changeSets[0];
  assert.equal(set.status, 'applied');
  assert.equal(set.author, 'traveller');
  assert.equal(set.items[0].base, 1, 'the decision names the leg revision it was computed against');
  assert.deepEqual(set.items[0].evidenceIds, ['art_1']);
  assert.deepEqual(set.items[0].changes, [{ field: 'aircraftActual', to: 'B789', edited: true }]);
  assert.deepEqual(result.state.artifacts.map(entry => entry.id), ['art_1'], 'the report evidence is filed with the action');
  assert.deepEqual(result.state.audit.map(entry => entry.kind), ['change.propose', 'change.approve']);
  assert.equal(state.flights[0].aircraftActual, undefined, 'the input state is not mutated');
  assert.equal(state.changeSets.length, 0);
});

test('reject persists a rejected change set with the base revision and evidence and writes no leg', () => {
  const state = archive([leg('f1')]);
  const report = reportFor('f1', {
    proposal: { field: 'aircraftActual', to: 'B789', evidenceIds: ['art_1'], writable: true, reason: '' }
  });
  const item = buildWorkbench(state, [report]).items.find(entry => entry.kind === 'unknown_type');
  const result = rejectItem(state, item, { airports, now: NOW });
  assert.equal(result.outcome, 'rejected');
  assert.equal(result.state.flights[0].aircraftActual, undefined);
  assert.equal(result.state.flights[0].revision, 1);
  assert.equal(result.state.changeSets.length, 1);
  assert.equal(result.state.changeSets[0].status, 'rejected');
  assert.equal(result.state.changeSets[0].items[0].base, 1);
  assert.deepEqual(result.state.changeSets[0].items[0].evidenceIds, ['art_1']);
  assert.deepEqual(result.state.audit.map(entry => entry.kind), ['change.propose', 'change.reject']);
});

test('edit writes the traveller value with the edited flag and audits the edit', () => {
  const state = archive([leg('f1')]);
  const report = reportFor('f1', {
    proposal: { field: 'aircraftActual', to: 'B789', evidenceIds: ['art_1'], writable: true, reason: '' }
  });
  const item = buildWorkbench(state, [report]).items.find(entry => entry.kind === 'unknown_type');
  const result = editItem(state, item, 'A359', { airports, now: NOW });
  assert.equal(result.outcome, 'applied');
  assert.equal(result.state.flights[0].aircraftActual, 'A359');
  assert.equal(result.state.changeSets[0].items[0].changes[0].to, 'A359');
  assert.equal(result.state.changeSets[0].items[0].changes[0].edited, true);
  assert.deepEqual(result.state.audit.map(entry => entry.kind), ['change.propose', 'change.approve', 'change.edit']);
  assert.equal(state.flights[0].aircraftActual, undefined);
});

test('confirming an unconfirmed passenger experience is the traveller own statement', () => {
  const state = archive([leg('f2', { status: 'unknown', from: 'PVG', to: 'HND' })]);
  const item = buildWorkbench(state, []).items.find(entry => entry.kind === 'unconfirmed_experience');
  assert.equal(item.field, 'experience');
  assert.equal(item.current, 'unconfirmed');
  assert.equal(item.suggested, 'confirmed_by_traveller');
  assert.equal(item.evidenceKind, null, 'the engine never concludes the traveller flew');
  const result = acceptItem(state, item, { airports, now: NOW });
  assert.equal(result.outcome, 'applied');
  assert.equal(result.state.flights[0].experience, 'confirmed_by_traveller');
  assert.equal(result.state.flights[0].status, 'unknown', 'confirming experience does not invent a flight status');
  assert.equal(result.state.changeSets[0].items[0].evidenceIds.length, 0);
  assert.throws(() => editItem(state, item, 'definitely', { airports }), error => error instanceof WorkbenchError && error.code === 'invalid_value');
});

test('bulk accept batches legs only when every evidence kind is identical', () => {
  const state = archive([leg('f1'), leg('f2', { from: 'PVG', to: 'HND' })]);
  const reports = ['f1', 'f2'].map((id, index) => reportFor(id, {
    artifact: artifact('art_' + (index + 1), 'text'),
    proposal: { field: 'aircraftActual', to: 'B789', evidenceIds: ['art_' + (index + 1)], writable: true, reason: '' }
  }));
  const workbench = buildWorkbench(state, reports);
  const group = workbench.groups.find(entry => entry.id === 'unknown_type');
  assert.equal(group.bulkKind, 'text');
  assert.equal(group.canBulkAccept, true);
  const accepted = bulkAccept(state, group.items, { airports, now: NOW });
  assert.equal(accepted.outcome, 'applied');
  assert.equal(accepted.state.changeSets.length, 1, 'one persisted change set holds the whole bulk decision');
  assert.equal(accepted.state.changeSets[0].items.length, 2);
  assert.ok(accepted.state.changeSets[0].items.every(item => item.base === 1));
  assert.deepEqual(accepted.state.changeSets[0].items.map(item => item.evidenceIds), [['art_1'], ['art_2']]);
  assert.deepEqual(accepted.state.flights.map(entry => entry.aircraftActual), ['B789', 'B789']);
  assert.deepEqual(accepted.state.audit.map(entry => entry.kind), ['change.propose', 'change.approve']);

  const rejected = bulkReject(state, group.items, { airports, now: NOW });
  assert.equal(rejected.outcome, 'rejected');
  assert.equal(rejected.state.changeSets[0].status, 'rejected');
  assert.equal(rejected.state.changeSets[0].items.length, 2);
  assert.equal(rejected.state.flights[0].aircraftActual, undefined);
  assert.deepEqual(rejected.state.audit.map(entry => entry.kind), ['change.propose', 'change.reject']);
});

test('bulk refuses mixed evidence kinds and missing suggestions without writing', () => {
  const state = archive([leg('f1'), leg('f2', { from: 'PVG', to: 'HND' })]);
  const reports = [
    reportFor('f1', {
      artifact: artifact('art_1', 'text'),
      proposal: { field: 'aircraftActual', to: 'B789', evidenceIds: ['art_1'], writable: true, reason: '' }
    }),
    reportFor('f2', {
      artifact: artifact('art_2', 'file'),
      proposal: { field: 'aircraftActual', to: 'A359', evidenceIds: ['art_2'], writable: true, reason: '' }
    })
  ];
  const group = buildWorkbench(state, reports).groups.find(entry => entry.id === 'unknown_type');
  assert.equal(group.bulkKind, null);
  assert.throws(() => bulkAccept(state, group.items, { airports }), error => error instanceof WorkbenchError && error.code === 'mixed_evidence');
  assert.throws(() => bulkReject(state, group.items), error => error instanceof WorkbenchError && error.code === 'mixed_evidence');
  assert.equal(state.changeSets.length, 0);

  const noSuggestion = archive([leg('f3', { from: 'PVG', to: 'HND' })]);
  const item = buildWorkbench(noSuggestion, []).items.find(entry => entry.kind === 'unknown_type');
  assert.equal(item.suggested, null);
  assert.throws(() => acceptItem(noSuggestion, item, { airports }), error => error instanceof WorkbenchError && error.code === 'no_suggestion');
  assert.equal(noSuggestion.changeSets.length, 0);
});

test('a stale decision becomes a persisted conflict and writes no leg', () => {
  const state = archive([leg('f1')]);
  const report = reportFor('f1', {
    proposal: { field: 'aircraftActual', to: 'B789', evidenceIds: ['art_1'], writable: true, reason: '' }
  });
  const item = buildWorkbench(state, [report]).items.find(entry => entry.kind === 'unknown_type');
  const moved = archive([{ ...state.flights[0], revision: 5 }]);
  const result = acceptItem(moved, item, { airports, now: NOW });
  assert.equal(result.outcome, 'conflicted');
  assert.equal(result.state.flights[0].aircraftActual, undefined);
  assert.equal(result.state.flights[0].revision, 5);
  assert.equal(result.state.changeSets[0].status, 'conflicted');
  assert.equal(result.state.changeSets[0].conflicts[0].reason, 'stale_revision');
  assert.deepEqual(result.state.audit.map(entry => entry.kind), ['change.propose', 'change.approve']);
});

test('a report that cites an artefact it does not carry is refused before any write', () => {
  assert.throws(() => validateReport({}), error => error instanceof WorkbenchError && error.code === 'report_invalid');
  const broken = reportFor('f1', {
    proposal: { field: 'aircraftActual', to: 'B789', evidenceIds: ['art_missing'], writable: true, reason: '' }
  });
  assert.throws(() => validateReport(broken), error => error instanceof WorkbenchError && error.code === 'report_invalid');
  const state = archive([leg('f1')]);
  const result = buildWorkbench(state, [broken]);
  assert.equal(result.reports, 0);
  assert.equal(result.items.find(entry => entry.kind === 'unknown_type')?.report, null);
  assert.match(result.reportErrors[0].message, /证据记录/);
  // A conflicting artefact already in the archive is refused instead of overwritten.
  const holding = { ...state, artifacts: [artifact('art_1', 'text', { contentSha256: 'b'.repeat(64) })] };
  const valid = reportFor('f1', {
    proposal: { field: 'aircraftActual', to: 'B789', evidenceIds: ['art_1'], writable: true, reason: '' }
  });
  const item = buildWorkbench(holding, [valid]).items.find(entry => entry.kind === 'unknown_type');
  assert.throws(() => acceptItem(holding, item, { airports }), error => error instanceof WorkbenchError && error.code === 'artifact_conflict');
  assert.equal(holding.changeSets.length, 0);
});

test('a repeated identical decision is idempotent', () => {
  const state = archive([leg('f1')]);
  const report = reportFor('f1', {
    proposal: { field: 'aircraftActual', to: 'B789', evidenceIds: ['art_1'], writable: true, reason: '' }
  });
  const item = buildWorkbench(state, [report]).items.find(entry => entry.kind === 'unknown_type');
  const first = acceptItem(state, item, { airports, now: NOW });
  const again = acceptItem(first.state, item, { airports, now: NOW });
  assert.equal(again.outcome, 'duplicate');
  assert.equal(again.state.changeSets.length, 1);
  assert.equal(again.state.audit.length, first.state.audit.length);
});

test('the 500-leg fixture builds inside the room without writing', () => {
  const fixture = JSON.parse(readFileSync('test/fixtures/verification-workbench/legs-500.json', 'utf8'));
  const state = normalizeArchive(fixture, airports);
  const before = JSON.stringify(state);
  const result = buildWorkbench(state, []);
  assert.equal(result.total, 917, '500 unknown types, 167 differing carriers and 250 unconfirmed experiences');
  assert.equal(result.groups.find(group => group.id === 'unknown_type').items.length, 500);
  assert.equal(result.groups.find(group => group.id === 'codeshare_conflict').items.length, 167);
  assert.equal(result.groups.find(group => group.id === 'unconfirmed_experience').items.length, 250);
  assert.equal(JSON.stringify(state), before);
});
