#!/usr/bin/env node
// Ledger cross-check for the flight verification engine.
//
// `bench/verify_eval.py` answers whether a report is right. This answers the
// next question: when a traveller approves what the report proposes, does the
// real ledger write only what was proposed, leave every state and every
// denominator alone, and light nothing from an assumed value?
//
// Every change set the engine files is filed with `proposeChangeSet` and
// approved with `approveAndCommit` — the functions the product itself uses —
// against an archive holding the leg, the other legs of the traveller and the
// report's artefacts. Nothing is written to disk and nothing leaves the
// machine: the cases come from `bench/verify_eval.py --emit-changesets`, whose
// providers exist only in that file.
//
// A row that carries a documented limit is checked like any other and reported
// on its own: the engine names a sibling flight of the traveller's own airline
// on the same route and day, and the stated hints cannot tell the two apart.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { SCHEMA_VERSION, normalizeArchive } from '../src/schema.mjs';
import { approveAndCommit, proposeChangeSet } from '../src/changes.mjs';
import { isConfirmed } from '../src/domain/semantics.mjs';
import { collection } from '../src/domain/collection.mjs';
import { aircraftRegistry, airlineRegistry, airportRegistry } from '../src/domain/registry.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const NOW = '2026-12-18T00:00:00.000Z';
const airports = new Map(JSON.parse(readFileSync(join(ROOT, 'data/airports.json'), 'utf8')).map(row => [row[0], row]));
const airportMeta = JSON.parse(readFileSync(join(ROOT, 'data/airports.metadata.json'), 'utf8'));
const DIMENSIONS = [
  { id: 'aircraft', registry: aircraftRegistry() },
  { id: 'airline', registry: airlineRegistry() },
  { id: 'marketing', registry: airlineRegistry(undefined, { dimension: 'marketing' }) },
  { id: 'airport', registry: airportRegistry(airports, airportMeta) },
];
const STATE_FIELDS = ['status', 'occurrence', 'experience'];
const LEDGER_FIELDS = ['revision', 'updatedAt', 'mergeLog'];

function emitChangesets() {
  const run = spawnSync(process.env.PYTHON || 'python3', ['bench/verify_eval.py', '--emit-changesets'], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  if (run.status !== 0) {
    process.stderr.write(run.stderr || 'bench/verify_eval.py --emit-changesets failed\n');
    process.exit(2);
  }
  return JSON.parse(run.stdout);
}

// Key order is not a fact about a record: two legs are the same when they hold the same fields.
const same = (left, right) => isDeepStrictEqual(left, right);
const includedCodes = view => view.states.filter(state => state.included).map(state => state.code).sort().join('|');

function checkRow(row) {
  const problems = [];
  const notes = { lit: [], withdrawn: [], unknown: [] };
  const items = row.changeSet.items || [];
  for (const item of items) {
    if (item.legId !== row.leg.id) problems.push(`the change set names ${item.legId}, not the leg ${row.leg.id}`);
  }
  let base;
  try {
    base = normalizeArchive(
      { version: SCHEMA_VERSION, flights: [row.leg, ...(row.others || [])], missions: [], artifacts: row.artifacts, changeSets: [] },
      airports,
    );
  } catch (error) {
    return { problems: [`the archive the report was filed against is invalid: ${error.message}`], notes, written: 0 };
  }
  const before = base.flights.find(flight => flight.id === row.leg.id);
  const othersBefore = base.flights.filter(flight => flight.id !== row.leg.id);
  const viewsBefore = DIMENSIONS.map(dimension => collection(base.flights, dimension.registry));

  let filed;
  try {
    filed = proposeChangeSet(base, row.changeSet, { now: NOW });
  } catch (error) {
    return { problems: [`the ledger refused the proposal: ${error.message}`], notes, written: 0 };
  }
  if (filed.duplicate) problems.push('the change set was already on file');
  const committed = approveAndCommit(filed.state, filed.changeSet.id, { airports, now: NOW });
  if (committed.outcome !== 'applied') {
    problems.push(`the ledger answered ${committed.outcome}${committed.conflicts ? ` ${JSON.stringify(committed.conflicts)}` : ''}`);
    return { problems, notes, written: 0 };
  }
  if (committed.refused?.length) {
    problems.push(`the ledger refused ${committed.refused.map(entry => entry.field).join(', ')}`);
  }
  const proposed = items.flatMap(item => item.changes || []);
  if (committed.written !== proposed.length) {
    problems.push(`the ledger wrote ${committed.written} fields, the proposal names ${proposed.length}`);
  }

  const after = normalizeArchive(committed.state, airports);
  const leg = after.flights.find(flight => flight.id === row.leg.id);
  if (after.flights.length !== base.flights.length) problems.push('the commit added or removed a leg');
  if (!same(after.flights.filter(flight => flight.id !== row.leg.id), othersBefore)) {
    problems.push('the commit touched another leg');
  }
  for (const field of STATE_FIELDS) {
    if (leg[field] !== before[field]) problems.push(`${field} changed from ${before[field]} to ${leg[field]}`);
  }
  if (isConfirmed(leg) !== isConfirmed(before)) problems.push('the leg changed confirmation');
  if (leg.revision !== (before.revision || 1) + 1) problems.push(`revision is ${leg.revision}, not ${(before.revision || 1) + 1}`);
  const allowed = new Set([...proposed.map(change => change.field), ...LEDGER_FIELDS]);
  for (const field of Object.keys(leg)) {
    if (!same(leg[field], before[field]) && !allowed.has(field)) problems.push(`the commit also wrote ${field}`);
  }
  for (const field of Object.keys(before)) {
    if (!(field in leg) && !allowed.has(field)) problems.push(`the commit removed ${field}`);
  }
  for (const change of proposed) {
    if (leg[change.field] !== change.to) problems.push(`${change.field} is ${leg[change.field]}, not ${change.to}`);
  }

  const viewsAfter = DIMENSIONS.map(dimension => collection(after.flights, dimension.registry));
  DIMENSIONS.forEach((dimension, index) => {
    const viewBefore = viewsBefore[index];
    const viewAfter = viewsAfter[index];
    if (viewBefore.denominator !== viewAfter.denominator || includedCodes(viewBefore) !== includedCodes(viewAfter)) {
      problems.push(`${dimension.id}: the denominator changed`);
    }
    if (!same(viewBefore.excluded.map(state => state.code), viewAfter.excluded.map(state => state.code))) {
      problems.push(`${dimension.id}: the exclusions changed`);
    }
    if (!same(viewBefore.legs, viewAfter.legs)) {
      problems.push(`${dimension.id}: the confirmed and pending leg counts changed`);
    }
    // A ledger code the registry does not know is reported under `unknown`: it
    // is never dropped and never silently added to the denominator. A verified
    // fact may of course replace an assumed one, so the code a dimension picks
    // from a leg may change; what may not change is that every picked code is
    // reported somewhere.
    const unknownBefore = new Set(viewBefore.unknown.map(entry => entry.code));
    const unknownAfter = new Set(viewAfter.unknown.map(entry => entry.code));
    for (const code of unknownAfter) {
      if (!unknownBefore.has(code)) notes.unknown.push({ case: row.case, dimension: dimension.id, code });
    }
    const reported = new Set([...viewAfter.states.map(state => state.code), ...unknownAfter]);
    const resolve = dimension.registry.resolve || (code => code);
    for (const flight of after.flights) {
      for (const raw of dimension.registry.pick(flight) || []) {
        const code = resolve(raw);
        if (code && !reported.has(code)) {
          problems.push(`${dimension.id}: ${code} is neither in the denominator nor reported as unknown`);
        }
      }
    }
    const statesBefore = new Map(viewBefore.states.map(state => [state.code, state]));
    for (const state of viewAfter.states) {
      const was = statesBefore.get(state.code);
      if (!was) {
        problems.push(`${dimension.id}: ${state.code} appeared in the denominator`);
        continue;
      }
      if (was.state === state.state) continue;
      if (state.state === 'flown') {
        const stated = state.legs - state.assumedLegs;
        if (stated < 1 || dimension.registry.assumed?.(leg, state.code) === true) {
          problems.push(`${dimension.id}: ${state.code} was lit by an assumed value`);
        } else {
          notes.lit.push({ case: row.case, dimension: dimension.id, code: state.code });
        }
      } else if (was.state === 'flown' && dimension.id === 'airline' && leg.operatingCarrier
        && !before.operatingCarrier && before.marketingCarrier === state.code) {
        // The leg recorded only the brand it was booked with, so the operator
        // dimension had been lit by an assumed carrier. A verified operator
        // replaces the assumption: the assumed unlock is withdrawn, never
        // silently kept and never silently added to the denominator.
        notes.withdrawn.push({ case: row.case, dimension: dimension.id, code: state.code });
      } else {
        problems.push(`${dimension.id}: ${state.code} went from ${was.state} to ${state.state}`);
      }
    }
  });
  return { problems, notes, written: committed.written };
}

function main() {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const rows = emitChangesets();
  const violations = [];
  const lit = [];
  const withdrawn = [];
  const unknown = [];
  let written = 0;
  let limitRows = 0;
  let limitLit = 0;
  for (const row of rows) {
    const result = checkRow(row);
    written += result.written;
    if (row.limit) {
      limitRows += 1;
      limitLit += result.notes.lit.length;
    }
    lit.push(...result.notes.lit);
    withdrawn.push(...result.notes.withdrawn);
    unknown.push(...result.notes.unknown);
    for (const problem of result.problems) violations.push({ case: row.case, bucket: row.bucket, problem });
  }
  const report = {
    changeSets: rows.length,
    fieldsWritten: written,
    newlyLit: lit.length,
    newlyLitFromAssumed: violations.filter(entry => entry.problem.includes('assumed value')).length,
    assumedUnlocksWithdrawn: withdrawn.length,
    newUnknownCodes: unknown.length,
    newUnknownByDimension: unknown.reduce((tally, entry) => ({ ...tally, [entry.dimension]: (tally[entry.dimension] || 0) + 1 }), {}),
    knownLimit: {
      changeSets: limitRows,
      entitiesLit: limitLit,
      kind: 'a sibling of the traveller\'s own airline is listed and the traveller\'s flight is not',
    },
    violations,
  };
  if (asJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    const line = (label, value) => process.stdout.write(`${label.padEnd(34)}${String(value).padStart(8)}\n`);
    process.stdout.write(`Ledger cross-check · ${rows.length} change sets · python3 bench/verify_eval.py --emit-changesets\n`);
    line('applied', rows.length - new Set(violations.map(entry => entry.case)).size);
    line('fields written', written);
    line('entities newly lit', lit.length);
    line('lit from an assumed value', report.newlyLitFromAssumed);
    line('assumed unlocks withdrawn', withdrawn.length);
    line('new codes outside the registry', `${unknown.length} (${Object.entries(report.newUnknownByDimension).map(([id, count]) => `${id} ${count}`).join(', ')})`);
    line('known-limit change sets', limitRows);
    line('violations', violations.length);
    for (const entry of violations.slice(0, 20)) {
      process.stdout.write(`violation: ${entry.case} ${entry.bucket} ${entry.problem}\n`);
    }
  }
  if (violations.length) {
    process.stderr.write('verification ledger cross-check failed\n');
    return 1;
  }
  if (!asJson) process.stdout.write('verify:ledger contract holds\n');
  return 0;
}

process.exitCode = main();
