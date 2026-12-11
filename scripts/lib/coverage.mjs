export const CAPABILITIES = ['entities', 'observed', 'scheduled', 'price'];

const CADENCE_DAYS = { daily: 1, weekly: 7, monthly: 31, quarterly: 92, annual: 365 };

export function cadenceDays(cadence) {
  return CADENCE_DAYS[cadence] ?? null;
}

// One code per cell: a dataset-backed `covered`/`unknown`, or `not_covered`.
// There is deliberately no third state.
export function buildCoverage(manifests, generatedAt = new Date().toISOString()) {
  const regions = new Map();
  for (const manifest of manifests) {
    for (const entry of manifest.coverage || []) {
      if (!regions.has(entry.region)) regions.set(entry.region, { region: entry.region, cells: {} });
      const region = regions.get(entry.region);
      for (const item of entry.capabilities) {
        const capability = typeof item === 'string' ? item : item.capability;
        const status = typeof item === 'string' ? 'covered' : item.status;
        if (status !== 'covered' && status !== 'unknown') continue;
        region.cells[capability] = { status, datasetId: manifest.id, version: manifest.version, contentSha256: manifest.contentSha256, updatedAt: manifest.lastSuccessAt, count: manifest.rowCount };
      }
    }
  }
  if (!regions.size) regions.set('global', { region: 'global', cells: {} });
  const list = [...regions.values()].sort((a, b) => a.region.localeCompare(b.region));
  for (const region of list) {
    for (const capability of CAPABILITIES) {
      if (!region.cells[capability]) region.cells[capability] = { status: 'not_covered' };
    }
  }
  return { capabilities: [...CAPABILITIES], regions: list, generatedAt };
}
