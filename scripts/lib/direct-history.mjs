import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

// Only the public fields needed by the direct-history panel leave the build.
export async function buildDirectHistory(read = readFile) {
  const dir = 'data/observations/bts-t100-intl/';
  const index = JSON.parse(await read(dir + 'index.json', 'utf8'));
  if (index.datasetId !== 'bts-t100-intl' || index.semantics !== 'observed' ||
      !index.months?.length || !index.source?.name || !index.version) throw Error('Invalid history index');
  const routes = Object.create(null);
  const months = index.months.map(item => item.month).sort();
  if (new Set(months).size !== months.length) throw Error('Duplicate history month');
  for (const entry of index.months) {
    const { month, sha256 } = entry;
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw Error('Invalid history month');
    const raw = await read(dir + month + '.json');
    if (createHash('sha256').update(raw).digest('hex') !== sha256) throw Error('History checksum: ' + month);
    const part = JSON.parse(raw);
    if (part.month !== month || part.datasetId !== index.datasetId || part.semantics !== 'observed' ||
        part.rows.length !== entry.rows) throw Error('History mismatch: ' + month);
    const columns = ['origin', 'destination', 'carrier', 'variantId', 'typeCode',
      'departuresPerformed', 'seats', 'serviceClass'].map(name => part.columns.indexOf(name));
    if (columns.includes(-1)) throw Error('Missing history column');
    for (const row of part.rows) {
      const [from, to, carrier, variant, type, count, seats, service] = columns.map(i => row[i]);
      if (service !== 'F' || !(seats > 0) || !(count > 0) || from === to ||
          !/^[A-Z0-9]{3}$/.test(from) || !/^[A-Z0-9]{3}$/.test(to) || !/^[A-Z0-9]{2,3}$/.test(carrier)) continue;
      (routes[from + to] ??= []).push([months.indexOf(month), carrier, String(variant || type || '').toUpperCase() || null, count]);
    }
  }
  for (const rows of Object.values(routes)) {
    rows.sort((a, b) => b[0] - a[0] || a[1].localeCompare(b[1], 'en') || (a[2] || '').localeCompare(b[2] || '', 'en'));
  }
  return { format: 'direct-history-v1', source: { ...index.source, datasetId: index.datasetId,
    version: index.version, semantics: index.semantics }, months, routes };
}
