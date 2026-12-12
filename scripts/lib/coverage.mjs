export const CAPABILITIES = ['entities', 'observed', 'scheduled', 'price'];

const CADENCE_DAYS = { daily: 1, weekly: 7, monthly: 31, quarterly: 92, annual: 365 };

export function cadenceDays(cadence) {
  return CADENCE_DAYS[cadence] ?? null;
}

function manifestCoverage(manifest) {
  return (manifest.coverage || []).map(entry => ({
    region: entry.region,
    capabilities: (entry.capabilities || []).map(item => ({
      capability: typeof item === 'string' ? item : item.capability,
      status: typeof item === 'string' ? 'covered' : item.status,
    })),
  }));
}

// One code per cell: a dataset-backed `covered`/`unknown`, or `not_covered`.
// There is deliberately no third state. A dataset may appear in the ledger
// without declaring any coverage; that means it is a reference input, not a
// capability source.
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
  const datasets = manifests.map(manifest => ({
    id: manifest.id,
    version: manifest.version,
    rowCount: manifest.rowCount ?? null,
    updatedAt: manifest.lastSuccessAt ?? null,
    contentSha256: manifest.contentSha256 ?? null,
    licence: manifest.licence ?? null,
    attribution: manifest.attribution ?? null,
    sourceUrl: manifest.sourceUrl ?? null,
    refreshCadence: manifest.refreshCadence ?? null,
    coverage: manifestCoverage(manifest),
  })).sort((a, b) => a.id.localeCompare(b.id));
  const summary = { regions: list.length, capabilities: CAPABILITIES.length, cells: list.length * CAPABILITIES.length, covered: 0, unknown: 0, notCovered: 0, datasets: datasets.length };
  const capabilityCoverage = CAPABILITIES.map(capability => ({ capability, covered: 0, unknown: 0, notCovered: 0 }));
  for (const region of list) {
    for (const entry of capabilityCoverage) {
      const status = region.cells[entry.capability].status;
      if (status === 'covered') { entry.covered += 1; summary.covered += 1; }
      else if (status === 'unknown') { entry.unknown += 1; summary.unknown += 1; }
      else { entry.notCovered += 1; summary.notCovered += 1; }
    }
  }
  return { capabilities: [...CAPABILITIES], regions: list, generatedAt, summary, capabilityCoverage, datasets };
}
