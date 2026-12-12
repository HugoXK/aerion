// Builds the public snapshot DTO. Preview, publish and the widget all consume
// the same object; no ledger row, date, route or private marker is copied.
import { catalogue, isFlown, stats } from './core.mjs';
import { airlineCollection, collection } from './discovery.mjs';
import { TAXONOMY_VERSION } from './taxonomy.mjs';
import { SNAPSHOT_KIND, SNAPSHOT_VERSION, sealSnapshot } from './profile-schema.mjs';

export function buildSnapshot(flights, airports, options = {}) {
  const flown = flights.filter(isFlown);
  const aircraftCoverage = collection(flown);
  const airlineCoverage = airlineCollection(flown);
  return sealSnapshot({
    snapshotVersion: SNAPSHOT_VERSION,
    kind: SNAPSHOT_KIND,
    generatedAt: options.now || new Date().toISOString(),
    taxonomyVersion: options.taxonomyVersion || TAXONOMY_VERSION,
    aggregates: stats(flown, airports),
    coverage: {
      airlines: { seen: airlineCoverage.flown, total: airlineCoverage.denominator },
      aircraft: { seen: aircraftCoverage.flown, total: aircraftCoverage.denominator },
      families: { seen: aircraftCoverage.families.filter(family => family.flown > 0).length, total: aircraftCoverage.families.length },
    },
    airlines: catalogue(flown, 'marketingCarrier'),
    aircraft: catalogue(flown, 'aircraftActual'),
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
