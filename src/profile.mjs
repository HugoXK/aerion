// Builds the public snapshot DTO. Preview, publish and the widget all consume
// the same object; no ledger row, date, route or private marker is copied.
// Every number is derived from confirmed legs only, so the promise printed on
// the passport — "计划、取消和待确认不会计入" — is true by construction.
import { collection, headline, stats as ledgerStats, tally } from './domain/collection.mjs';
import { activeAircraftRegistry, activeAirlineRegistry } from './domain/registry.mjs';
import { experiencedCarrier } from './domain/semantics.mjs';
import { SNAPSHOT_KIND, SNAPSHOT_VERSION, sealSnapshot } from './profile-schema.mjs';

export function buildSnapshot(flights, airports, options = {}) {
  const aircraft = activeAircraftRegistry();
  const airlines = activeAirlineRegistry();
  const aircraftView = collection(flights, aircraft);
  const airlineView = collection(flights, airlines);
  const families = aircraft.families(aircraftView.states);
  return sealSnapshot({
    snapshotVersion: SNAPSHOT_VERSION,
    kind: SNAPSHOT_KIND,
    generatedAt: options.now || new Date().toISOString(),
    taxonomyVersion: options.taxonomyVersion || aircraftView.version,
    aggregates: headline(ledgerStats(flights, airports)),
    coverage: {
      airlines: { seen: airlineView.flown, total: airlineView.denominator },
      aircraft: { seen: aircraftView.flown, total: aircraftView.denominator },
      families: { seen: families.filter(family => family.flown > 0).length, total: families.length },
    },
    // One dimension per list: the airline that operated the leg, and the
    // aircraft that actually flew it. `coverage` and `aggregates` count the
    // same dimension, so a reader can never see more collected airlines than
    // the passport says were flown.
    airlines: tally(flights, flight => experiencedCarrier(flight).code),
    aircraft: tally(flights, 'aircraftActual'),
    revokedAt: options.revokedAt ?? null,
  });
}

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

// A published snapshot is immutable for the rest of the session.
export function publishSnapshot(dto) {
  return deepFreeze(JSON.parse(JSON.stringify(dto)));
}

export function revokeSnapshot(dto, options = {}) {
  return sealSnapshot({ ...dto, revokedAt: options.now || new Date().toISOString() });
}
