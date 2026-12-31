import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as core from '../src/core.mjs';

// #205 slice 1, parity fixture. It compares the two save paths of the archive
// for one input: the native path (`changeFlight` in
// src/next/production-domain.mjs, the only write path of the Atelier editor)
// and the classic path (the flight form handler in src/app.mjs, which is no
// longer built but still tracked).
//
// KNOWN DIFFERENCE, recorded here and not changed by slice 1: for an edit that
// changes nothing, the native path returns the stored leg and the stored state
// as they are, while the classic path writes a new revision. Whether the two
// are unified is a decision for #205; this fixture pins each path's current
// behaviour so a change in either is seen.
//
// The full comparison over the eighteen fields (D2) follows in slice 2.

const CLASSIC_FORM = 'src/app.mjs';
const CLASSIC_EDIT = 'saved=applyUserEdit(previous,{...f,occurrence:undefined,experience:undefined},airports)';

test('the classic reference the fixture compares against still exists where it was pinned', () => {
  // R2: src/app.mjs is not served any more. The fixture calls the same
  // functions the handler calls, so it pins that the handler, and the input
  // normalizer before it, are still in the tree and still make those calls.
  const source = readFileSync(CLASSIC_FORM, 'utf8');
  assert.ok(source.includes('function normalizeFlightInput('), 'src/app.mjs still normalizes the form input');
  assert.ok(source.includes('const f=flight(input,airports)'), 'the classic handler still saves through flight()');
  assert.ok(source.includes(CLASSIC_EDIT), 'the classic handler still edits through applyUserEdit()');
});

test('an unchanged edit: the native path keeps the stored leg, the classic path writes a new revision', async () => {
  const { createDomain, EDIT_FIELDS } = await import('../src/next/production-domain.mjs');
  const { blank } = await import('../src/core.mjs');
  const airports = new Map([['PVG', ['PVG']], ['HKG', ['HKG']]]);
  // One value for each of the eighteen fields, so nothing is left out.
  assert.equal(EDIT_FIELDS.length, 18);
  const fields = {
    from: 'PVG', to: 'HKG', date: '2025-01-01', status: 'scheduled', arrivalDate: '2025-01-02',
    departureTime: '23:55', arrivalTime: '02:25', departureZone: 'Asia/Shanghai', arrivalZone: 'Asia/Hong_Kong',
    flightNumber: 'CX123', operatingCarrier: 'MU', marketingCarrier: 'CX',
    aircraftPlanned: 'A359', aircraftActual: 'B789', cabin: 'J', seat: '2A', registration: 'B-LRA', note: 'private',
  };
  assert.deepEqual(Object.keys(fields).sort(), [...EDIT_FIELDS].sort());
  const domain = createDomain(airports, {});
  const created = domain.changeFlight(blank(), { action: 'create', fields });
  const state = created.state;
  const stored = created.leg;
  assert.equal(state.flights.length, 1);
  assert.equal(state.flights[0], stored);

  // Native path: the editor re-sends every field with the value it loaded.
  const native = domain.changeFlight(state, { action: 'edit', id: stored.id, revision: stored.revision, fields });
  assert.equal(native.leg, stored, 'the native path returns the stored leg itself');
  assert.equal(native.state, state, 'the native path returns the stored state itself');
  assert.equal(native.leg.revision, stored.revision, 'the revision does not move');

  // Classic path: flight() then applyUserEdit(), the two calls of the handler.
  const flight = core.flight({ ...fields, id: stored.id }, airports);
  const classic = core.applyUserEdit(stored, { ...flight, occurrence: undefined, experience: undefined }, airports);
  assert.notEqual(classic, stored);
  assert.equal(classic.id, stored.id);
  assert.equal(classic.revision, Number(stored.revision || 1) + 1, 'the classic path writes a new revision');

  // The known difference, stated as an assertion so it cannot pass silently.
  assert.notEqual(native.leg.revision, classic.revision);
  // The native path keeps every field the input stated.
  for (const key of EDIT_FIELDS) {
    assert.equal(native.leg[key], stored[key], 'native keeps ' + key);
  }
});
