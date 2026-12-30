import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SchemaError, downgradeArchive, normalizeArchive, normalizeFlight } from '../src/schema.mjs';
import { blank, parseTable } from '../src/core.mjs';
import { applyImport, previewImport } from '../src/import.mjs';
import {
  approveAndCommit,
  changeSetKey,
  clearResolvedChangeSets,
  commitChangeSet,
  editChange,
  planChanges,
  proposeChangeSet,
  rebaseChangeSet,
  rejectChangeSet,
  setItemStatus,
} from '../src/changes.mjs';
import { experienceIndex } from '../src/domain/experience.mjs';

const airports = new Map(JSON.parse(readFileSync('data/airports.json')).map(row => [row[0], row]));
const NOW = '2026-01-01T00:00:00.000Z';
const flown = (over = {}) => normalizeFlight({
  id: 'f1',
  date: '2025-01-01',
  status: 'flown',
  from: 'PVG',
  to: 'SFO',
  marketingCarrier: 'MU',
  flightNumber: 'MU1',
  aircraftActual: 'B789',
  ...over,
}, airports, { generateId: false });
const archive = flights => normalizeArchive({ version: 5, flights, missions: [] }, airports);
const csv = lines => parseTable(lines.join('\r\n'));

test('an import files a proposal and writes no leg until it is approved', () => {
  const state = archive([]);
  const preview = previewImport(state.flights, csv(['date,from,to,airline,aircraft,number,status', '2025-03-03,PVG,HKG,CX,A359,CX1,flown']), airports, { source: 'flights.csv' });
  assert.equal(preview.added, 1);
  assert.equal(preview.items.length, 1);

  const filed = applyImport(state, preview, { sha256: 'a'.repeat(64), bytes: 64, now: NOW });
  assert.equal(filed.outcome, 'proposed');
  const queued = normalizeArchive(filed.state, airports);
  assert.equal(queued.flights.length, 0, 'a proposal is not a leg');
  assert.equal(queued.changeSets.length, 1);
  assert.equal(queued.changeSets[0].status, 'proposed');
  // The file itself is the evidence every item cites; its bytes are never stored.
  assert.equal(queued.artifacts.length, 1);
  assert.equal(queued.artifacts[0].kind, 'file');
  assert.equal(queued.artifacts[0].contentSha256, 'a'.repeat(64));
  assert.deepEqual(queued.changeSets[0].items[0].evidenceIds, [queued.artifacts[0].id]);

  const committed = approveAndCommit(queued, queued.changeSets[0].id, { airports, now: '2026-01-02T00:00:00.000Z' });
  assert.equal(committed.outcome, 'applied');
  const written = normalizeArchive(committed.state, airports);
  assert.equal(written.flights.length, 1);
  assert.equal(written.flights[0].flightNumber, 'CX1');
  assert.equal(written.flights[0].source.kind, 'import');
  assert.equal(written.changeSets[0].status, 'applied');
});

test('replaying an import writes nothing twice', () => {
  const table = csv(['date,from,to,airline,aircraft,number,status', '2025-03-03,PVG,HKG,CX,A359,CX1,flown', '2025-03-04,PVG,HND,NH,B789,NH1,flown']);
  const options = { sha256: 'b'.repeat(64), bytes: 120, now: NOW };
  const first = applyImport(archive([]), previewImport([], table, airports, { source: 'replay.csv' }), options);
  const queued = normalizeArchive(first.state, airports);

  // The same file again: the same key, the same artefact, and no second write.
  const replay = applyImport(queued, previewImport(queued.flights, table, airports, { source: 'replay.csv' }), { ...options, now: '2026-01-03T00:00:00.000Z' });
  assert.equal(replay.outcome, 'duplicate');
  assert.equal(replay.duplicate, true);
  assert.deepEqual(normalizeArchive(replay.state, airports), queued);

  // After the traveller approved it, the same file proposes nothing at all.
  const applied = normalizeArchive(approveAndCommit(queued, queued.changeSets[0].id, { airports, now: '2026-01-04T00:00:00.000Z' }).state, airports);
  const again = previewImport(applied.flights, table, airports, { source: 'replay.csv' });
  assert.equal(again.added, 0);
  assert.equal(again.duplicates, 2);
  assert.equal(again.items.length, 0);
  const nothing = applyImport(applied, again, options);
  assert.equal(nothing.outcome, 'nothing_to_propose');
  assert.deepEqual(normalizeArchive(nothing.state, airports), applied);

  // Committing an applied set a second time is a no-op as well.
  const twice = commitChangeSet(applied, applied.changeSets[0].id, { airports });
  assert.equal(twice.outcome, 'noop');
  assert.deepEqual(normalizeArchive(twice.state, airports), applied);
});

test('a stale change set cannot overwrite a newer manual edit', () => {
  const state = archive([flown()]);
  const filed = proposeChangeSet(state, {
    author: 'import',
    source: { kind: 'import', ref: 'stale.csv' },
    idempotencyKey: 'c'.repeat(64),
    items: [{ legId: 'f1', base: 1, changes: [{ field: 'seat', to: '1A' }] }],
    createdAt: NOW,
    updatedAt: NOW,
  }, { now: NOW });
  // The traveller edits the leg after the proposal was computed.
  const edited = normalizeArchive({ ...filed.state, flights: [{ ...state.flights[0], seat: '2B', revision: 2, updatedAt: '2026-01-02T00:00:00.000Z' }] }, airports);

  const blocked = commitChangeSet(edited, edited.changeSets[0].id, { airports, now: '2026-01-03T00:00:00.000Z' });
  assert.equal(blocked.outcome, 'conflicted');
  assert.equal(blocked.conflicts[0].reason, 'stale_revision');
  assert.equal(blocked.conflicts[0].revision, 2);
  const after = normalizeArchive(blocked.state, airports);
  assert.equal(after.flights[0].seat, '2B', 'the newer manual edit survives');
  assert.equal(after.flights[0].revision, 2);
  assert.equal(after.changeSets[0].status, 'conflicted');

  // Re-reading the archive drops what the traveller has since recorded: the
  // proposal would write nothing, so it stays a conflict for the traveller to
  // reject rather than quietly becoming a write.
  const rebased = rebaseChangeSet(after, after.changeSets[0].id, { airports, now: '2026-01-04T00:00:00.000Z' });
  assert.equal(rebased.outcome, 'noop');
  assert.equal(rebased.reason, 'nothing_left');
  assert.equal(normalizeArchive(rebased.state, airports).flights[0].seat, '2B');
});

test('a proposal that went stale behind another approved one can be re-read and written', () => {
  const state = archive([flown({ source: { kind: 'import', ref: 'old.csv' } })]);
  const first = proposeChangeSet(state, {
    author: 'import',
    source: { kind: 'import', ref: 'a.csv' },
    idempotencyKey: 'c'.repeat(64),
    items: [{ legId: 'f1', base: 1, changes: [{ field: 'seat', to: '1A' }] }],
    createdAt: NOW,
    updatedAt: NOW,
  }, { now: NOW });
  const second = proposeChangeSet(first.state, {
    author: 'import',
    source: { kind: 'import', ref: 'b.csv' },
    idempotencyKey: 'k'.repeat(64),
    items: [{ legId: 'f1', base: 1, changes: [{ field: 'cabin', to: 'J' }] }],
    createdAt: NOW,
    updatedAt: NOW,
  }, { now: NOW });
  const queued = normalizeArchive(second.state, airports);
  assert.equal(queued.changeSets.length, 2);

  const afterSecond = normalizeArchive(commitChangeSet(queued, queued.changeSets[1].id, { airports, now: '2026-01-02T00:00:00.000Z' }).state, airports);
  assert.equal(afterSecond.flights[0].cabin, 'J');
  assert.equal(afterSecond.flights[0].revision, 2);

  const blocked = commitChangeSet(afterSecond, afterSecond.changeSets[0].id, { airports, now: '2026-01-03T00:00:00.000Z' });
  assert.equal(blocked.outcome, 'conflicted');
  assert.equal(blocked.conflicts[0].reason, 'stale_revision');
  assert.equal(normalizeArchive(blocked.state, airports).flights[0].seat, undefined);

  const rebased = rebaseChangeSet(normalizeArchive(blocked.state, airports), afterSecond.changeSets[0].id, { airports, now: '2026-01-04T00:00:00.000Z' });
  assert.equal(rebased.outcome, 'proposed');
  const next = normalizeArchive(rebased.state, airports);
  assert.equal(next.changeSets[0].items[0].base, 2);
  assert.equal(next.flights[0].seat, undefined, 'a rebase writes nothing');
  const applied = commitChangeSet(next, next.changeSets[0].id, { airports, now: '2026-01-05T00:00:00.000Z' });
  assert.equal(applied.outcome, 'applied');
  assert.equal(normalizeArchive(applied.state, airports).flights[0].seat, '1A');
});

test('a set is one transaction: one conflicting item writes nothing', () => {
  const state = archive([flown()]);
  const filed = proposeChangeSet(state, {
    author: 'agent',
    source: { kind: 'agent', ref: 'agent:research' },
    idempotencyKey: 'd'.repeat(64),
    items: [
      { legId: 'f1', base: 1, changes: [{ field: 'seat', to: '1A' }] },
      { legId: 'missing', base: 1, changes: [{ field: 'seat', to: '2B' }] },
    ],
    createdAt: NOW,
    updatedAt: NOW,
  }, { now: NOW });
  const result = commitChangeSet(normalizeArchive(filed.state, airports), filed.changeSet.id, { airports, now: '2026-01-02T00:00:00.000Z' });
  assert.equal(result.outcome, 'conflicted');
  assert.deepEqual(result.conflicts.map(conflict => conflict.reason), ['leg_missing']);
  const after = normalizeArchive(result.state, airports);
  assert.equal(after.flights[0].seat, undefined, 'the first item was not written either');
  assert.equal(after.flights[0].revision, 1);
});

test('an excluded item is never written and a rejected set writes nothing', () => {
  const state = archive([flown({ seat: '12A', source: { kind: 'import', ref: 'old.csv' } })]);
  const filed = proposeChangeSet(state, {
    author: 'import',
    source: { kind: 'import', ref: 'two.csv' },
    idempotencyKey: 'e'.repeat(64),
    items: [
      { legId: 'f1', base: 1, changes: [{ field: 'seat', to: '14C' }] },
      { changes: [{ field: 'date', to: '2025-03-03' }, { field: 'from', to: 'PVG' }, { field: 'to', to: 'HKG' }, { field: 'flightNumber', to: 'CX1' }] },
    ],
    createdAt: NOW,
    updatedAt: NOW,
  }, { now: NOW });
  const queued = normalizeArchive(filed.state, airports);
  const excluded = normalizeArchive(setItemStatus(queued, queued.changeSets[0].id, 1, 'rejected', { now: '2026-01-02T00:00:00.000Z' }).state, airports);
  const applied = approveAndCommit(excluded, excluded.changeSets[0].id, { airports, now: '2026-01-03T00:00:00.000Z' });
  assert.equal(applied.outcome, 'applied');
  const after = normalizeArchive(applied.state, airports);
  assert.equal(after.flights.length, 1, 'the excluded new leg was not written');
  assert.equal(after.flights[0].seat, '14C');

  const rejected = rejectChangeSet(after, after.changeSets[0].id, { now: '2026-01-04T00:00:00.000Z' });
  assert.equal(rejected.outcome, 'noop', 'an applied set cannot be rejected afterwards');
  assert.deepEqual(clearResolvedChangeSets(after).changeSets, []);
});

test('a proposer never overwrites what the traveller wrote, and never erases a known fact', () => {
  const leg = flown({ seat: '12A' });
  const plan = planChanges([leg], [
    { date: '2025-01-01', from: 'PVG', to: 'SFO', marketingCarrier: 'MU', flightNumber: 'MU1', aircraftActual: 'A359', seat: '14C', status: 'unknown' },
  ], airports, { source: { kind: 'import', ref: 'weak.csv' }, now: NOW });
  assert.equal(plan.updated, 0);
  assert.equal(plan.duplicates, 1);
  assert.equal(plan.items.length, 0, 'nothing is proposed that the rules would refuse');
  assert.equal(plan.flights[0].aircraftActual, 'B789');
  assert.equal(plan.flights[0].status, 'flown');

  // The same row against a leg an import wrote is a proposal, not a write.
  const imported = flown({ seat: '12A', source: { kind: 'import', ref: 'old.csv' } });
  const enrich = planChanges([imported], [
    { date: '2025-01-01', from: 'PVG', to: 'SFO', marketingCarrier: 'MU', flightNumber: 'MU1', aircraftActual: 'A359', seat: '14C' },
  ], airports, { source: { kind: 'import', ref: 'new.csv' }, now: NOW });
  assert.equal(enrich.updated, 1);
  assert.deepEqual(enrich.items[0].changes.map(change => change.field).sort(), ['aircraftActual', 'seat']);
  assert.equal(imported.aircraftActual, 'B789', 'planning writes nothing');
});

test('a traveller edit in the queue carries the traveller authority and moves the facts with the status', () => {
  const state = archive([flown({ source: { kind: 'import', ref: 'old.csv' } })]);
  const filed = proposeChangeSet(state, {
    author: 'import',
    source: { kind: 'import', ref: 'edit.csv' },
    idempotencyKey: 'f'.repeat(64),
    items: [{ legId: 'f1', base: 1, changes: [{ field: 'seat', to: '14C' }] }],
    createdAt: NOW,
    updatedAt: NOW,
  }, { now: NOW });
  const queued = normalizeArchive(filed.state, airports);
  const edited = editChange(queued, queued.changeSets[0].id, 0, 'status', 'unknown', { airports, now: '2026-01-02T00:00:00.000Z' });
  assert.equal(edited.outcome, 'edited');
  const next = normalizeArchive(edited.state, airports);
  const changes = next.changeSets[0].items[0].changes;
  const status = changes.find(change => change.field === 'status');
  assert.equal(status.to, 'unknown');
  assert.equal(status.from, 'flown');
  assert.equal(status.edited, true);
  assert.equal(changes.find(change => change.field === 'experience').to, 'unconfirmed');
  assert.equal(changes.find(change => change.field === 'occurrence').to, 'unknown');

  // AER-005: a leg that becomes unconfirmed must not keep a lit collection.
  const applied = approveAndCommit(next, next.changeSets[0].id, { airports, now: '2026-01-03T00:00:00.000Z' });
  assert.equal(applied.outcome, 'applied');
  const after = normalizeArchive(applied.state, airports);
  assert.equal(after.flights[0].experience, 'unconfirmed');
  assert.equal(experienceIndex(after.flights).aircraft.get('B789')?.experienced, 0, 'the collection is no longer lit');
  assert.equal(experienceIndex(after.flights).aircraft.get('B789')?.pending, 1);
  assert.equal(experienceIndex(state.flights).aircraft.get('B789')?.experienced, 1, 'the collection was lit before');
});

test('an invalid value is refused while the traveller is looking at it', () => {
  const state = archive([flown()]);
  const filed = proposeChangeSet(state, {
    author: 'import',
    source: { kind: 'import', ref: 'bad.csv' },
    idempotencyKey: 'g'.repeat(64),
    items: [{ legId: 'f1', base: 1, changes: [{ field: 'seat', to: '14C' }] }],
    createdAt: NOW,
    updatedAt: NOW,
  }, { now: NOW });
  const queued = normalizeArchive(filed.state, airports);
  assert.throws(() => editChange(queued, queued.changeSets[0].id, 0, 'to', 'PVG', { airports }), error => error.code === 'invalid_field');
  assert.throws(() => editChange(queued, queued.changeSets[0].id, 0, 'nope', 'x', { airports }), error => error.code === 'invalid_field');
  assert.throws(() => editChange(queued, queued.changeSets[0].id, 0, 'revision', '2', { airports }), error => error.code === 'invalid_field');
});

test('an edit to a proposal for a leg that does not exist yet is checked in the queue', () => {
  const filed = proposeChangeSet(archive([]), {
    author: 'import',
    source: { kind: 'import', ref: 'new.csv' },
    idempotencyKey: 'j'.repeat(64),
    items: [{
      row: 1,
      changes: [
        { field: 'date', to: '2025-03-03' },
        { field: 'from', to: 'PVG' },
        { field: 'to', to: 'HKG' },
        { field: 'flightNumber', to: 'CX1' },
      ],
    }],
    createdAt: NOW,
    updatedAt: NOW,
  }, { now: NOW });
  const queued = normalizeArchive(filed.state, airports);
  const id = queued.changeSets[0].id;
  assert.equal(queued.changeSets[0].items[0].legId, undefined, 'the item proposes a leg that does not exist yet');

  // Every value the approval would refuse is refused here, with its reason.
  const refused = [
    ['departureTime', '24:00', 'time'],
    ['arrivalTime', '08:30:00', 'time'],
    ['departureZone', 'UTC+8', 'zone'],
    ['date', '2025-02-30', 'date'],
    ['arrivalDate', '2025-03-02', 'before_departure'],
    ['from', 'ZZZ', 'airport'],
    ['to', 'PVG', 'same_airport'],
    ['from', 'HKG', 'same_airport'],
    ['cabin', 'X', 'enum'],
    ['flightNumber', 'CX-1', 'code'],
  ];
  for (const [field, value, reason] of refused) {
    assert.throws(
      () => editChange(queued, id, 0, field, value, { airports, now: '2026-01-02T00:00:00.000Z' }),
      error => error instanceof SchemaError && error.code === 'invalid_field' && error.details.reason === reason,
      `${field} ${JSON.stringify(value)} must be refused with reason ${reason}`,
    );
  }
  // A refusal stores nothing: the item still says what it proposed.
  assert.deepEqual(queued.changeSets[0].items[0].changes.map(change => change.field), ['date', 'from', 'to', 'flightNumber']);
  assert.equal(queued.changeSets[0].items[0].changes.some(change => change.edited), false);

  // A valid value applies, and the queue holds exactly what the approval writes.
  const edited = editChange(queued, id, 0, 'departureTime', '9:05', { airports, now: '2026-01-02T00:00:00.000Z' });
  assert.equal(edited.outcome, 'edited');
  const next = normalizeArchive(edited.state, airports);
  const change = next.changeSets[0].items[0].changes.find(row => row.field === 'departureTime');
  assert.deepEqual([change.to, change.edited], ['09:05', true]);
  const applied = approveAndCommit(next, id, { airports, now: '2026-01-03T00:00:00.000Z' });
  assert.equal(applied.outcome, 'applied');
  const written = normalizeArchive(applied.state, airports);
  assert.equal(written.flights.length, 1);
  assert.deepEqual(
    [written.flights[0].departureTime, written.flights[0].from, written.flights[0].to, written.flights[0].source.kind],
    ['09:05', 'PVG', 'HKG', 'user'],
    'the traveller edit is written as a manual record',
  );
});

test('an error the item already carries is not the traveller\'s, and an incomplete new leg still takes the edit', () => {
  const filed = proposeChangeSet(archive([]), {
    author: 'agent',
    idempotencyKey: 'k'.repeat(64),
    items: [{ changes: [{ field: 'flightNumber', to: 'CX1' }, { field: 'departureTime', to: '24:00' }] }],
    createdAt: NOW,
    updatedAt: NOW,
  }, { now: NOW });
  const queued = normalizeArchive(filed.state, airports);
  const id = queued.changeSets[0].id;
  // The leg has no date and no endpoints, and the item proposes a clock the
  // schema refuses. None of that is the traveller's edit, so the edit is kept.
  const edited = editChange(queued, id, 0, 'seat', '14C', { airports, now: '2026-01-02T00:00:00.000Z' });
  assert.equal(edited.outcome, 'edited');
  const next = normalizeArchive(edited.state, airports);
  assert.equal(next.changeSets[0].items[0].changes.find(row => row.field === 'seat').to, '14C');
  // Editing the field that is already wrong is refused: the approval would
  // refuse it, and the queue must not show the value as accepted.
  assert.throws(() => editChange(next, id, 0, 'departureTime', '25:00', { airports }), error => error.details.reason === 'time');
  // The approval still reports what the item cannot write, and writes nothing.
  const refused = approveAndCommit(next, id, { airports, now: '2026-01-03T00:00:00.000Z' });
  assert.equal(refused.outcome, 'conflicted');
  assert.equal(refused.state.flights.length, 0);
  assert.equal(refused.state.changeSets[0].conflicts[0].reason, 'invalid');
});

test('a proposal that cites no known evidence is refused by the archive', () => {
  const state = archive([flown()]);
  assert.throws(
    () => proposeChangeSet(state, { author: 'import', idempotencyKey: 'h'.repeat(64), items: [{ changes: [{ field: 'seat', to: '1A' }], evidenceIds: ['art9'] }] }, { now: NOW }),
    error => error instanceof SchemaError && error.code === 'change_evidence_unknown',
  );
  assert.throws(
    () => normalizeArchive({ version: 5, flights: [], missions: [], changeSets: [{ id: 'cs1', author: 'import', idempotencyKey: 'i'.repeat(64), createdAt: NOW, items: [] }] }, airports),
    error => error.code === 'change_without_items',
  );
});

test('the idempotency key is the proposal, not the moment it was filed', () => {
  const items = [{ legId: 'f1', base: 1, changes: [{ field: 'seat', to: '1A' }] }];
  const source = { kind: 'import', ref: 'same.csv' };
  assert.equal(changeSetKey('import', source, items), changeSetKey('import', source, items));
  assert.notEqual(changeSetKey('import', source, items), changeSetKey('import', { kind: 'import', ref: 'other.csv' }, items));
  assert.notEqual(changeSetKey('import', source, items), changeSetKey('agent', source, items));
  assert.notEqual(changeSetKey('import', source, items), changeSetKey('import', source, [{ ...items[0], base: 2 }]));
  assert.equal(changeSetKey('import', source, items).length, 64);
});

test('a v5 archive exports a v4 shape and the projection is honest about what it drops', () => {
  const state = archive([flown()]);
  const filed = proposeChangeSet(state, {
    author: 'import',
    source: { kind: 'import', ref: 'export.csv' },
    idempotencyKey: 'j'.repeat(64),
    items: [{ legId: 'f1', base: 1, changes: [{ field: 'seat', to: '1A' }] }],
    createdAt: NOW,
    updatedAt: NOW,
  }, { now: NOW });
  const queued = normalizeArchive(filed.state, airports);
  const v4 = downgradeArchive(queued, { to: 4 });
  assert.equal(v4.version, 4);
  assert.equal(v4.changeSets, undefined);
  const back = normalizeArchive(v4, airports);
  assert.deepEqual(back.flights, queued.flights);
  assert.deepEqual(back.changeSets, []);
  // A build that has never heard of a proposal must not be able to write one:
  // the v4 file it reads carries no queue at all.
  assert.equal(Object.keys(v4).includes('changeSets'), false);
});

test('the archive keeps every proposal it is given, and blank() starts with none', () => {
  assert.deepEqual(blank().changeSets, []);
  const state = normalizeArchive(blank(), airports);
  assert.deepEqual(state.changeSets, []);
  assert.equal(state.version, 8);
});
