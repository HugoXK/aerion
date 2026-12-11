import { spawnSync } from 'node:child_process';

// Parse OurAirports CSV in place with the Python standard library. Rows stay
// compact arrays so the browser and service can keep their existing readers:
// [iata, name, lat, lon, isoCountry, type, icao, municipality].
const SCRIPT = `import csv,json,sys
rows={}
for r in csv.DictReader(open(sys.argv[1],encoding="utf-8-sig",newline="")):
 c=(r.get("iata_code") or "").strip()
 if len(c)==3 and c.isascii() and c.isalpha() and c.isupper() and r.get("type")!="closed":
  try:
   lat,lon=float(r["latitude_deg"]),float(r["longitude_deg"])
   if -90<=lat<=90 and -180<=lon<=180:
    rows.setdefault(c,[c,(r.get("name") or "").strip(),lat,lon,(r.get("iso_country") or "").strip(),(r.get("type") or "").strip(),(r.get("icao_code") or "").strip(),(r.get("municipality") or "").strip()])
  except ValueError: pass
print(json.dumps(sorted(rows.values())))`;

// Parse a downloaded OurAirports CSV into the compact snapshot rows used by the
// browser and the service. Kept separate so the update and diff paths agree.
export function parseAirportsCsv(file, { minRows = 1000 } = {}) {
  const result = spawnSync('python3', ['-c', SCRIPT, file], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error(result.stderr || 'airport CSV parse failed');
  const rows = JSON.parse(result.stdout);
  if (rows.length < minRows) throw Error('Reject incomplete airport snapshot');
  return rows;
}

export function coverage(rows) {
  const byType = {};
  const byCountry = {};
  for (const row of rows) {
    byType[row[5]] = (byType[row[5]] || 0) + 1;
    byCountry[row[4]] = (byCountry[row[4]] || 0) + 1;
  }
  const top = Object.entries(byCountry).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 15);
  return {
    total: rows.length,
    byType: Object.fromEntries(Object.entries(byType).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))),
    countries: Object.keys(byCountry).length,
    topCountries: top.map(([country, count]) => ({ country, count })),
    scope: 'IATA-coded, non-closed airports only. Small and private aerodromes are absent.',
  };
}

const sameRow = (a, b) => a.every((value, index) => value === b[index]);

export function diffAirports(oldRows, newRows, { ledger = [] } = {}) {
  const before = new Map(oldRows.map(row => [row[0], row]));
  const after = new Map(newRows.map(row => [row[0], row]));
  const added = [...after.keys()].filter(code => !before.has(code)).sort();
  const removed = [...before.keys()].filter(code => !after.has(code)).sort();
  const changed = [];
  for (const [code, row] of after) {
    const prior = before.get(code);
    if (!prior) continue;
    if (sameRow(prior, row)) continue;
    const fields = [];
    if (prior[1] !== row[1]) fields.push('name');
    if (prior[2] !== row[2] || prior[3] !== row[3]) fields.push('coordinates');
    if ((prior[4] ?? '') !== (row[4] ?? '')) fields.push('country');
    if ((prior[5] ?? '') !== (row[5] ?? '')) fields.push('type');
    if ((prior[6] ?? '') !== (row[6] ?? '')) fields.push('icao');
    if ((prior[7] ?? '') !== (row[7] ?? '')) fields.push('municipality');
    changed.push({ code, fields, before: prior, after: row });
  }
  changed.sort((a, b) => a.code.localeCompare(b.code));
  const referenced = new Set(ledger.flatMap(row => [row.from, row.to]).filter(Boolean));
  return {
    added: added.length,
    removed: removed.length,
    changed: changed.length,
    addedCodes: added,
    removedCodes: removed,
    removedReferencedByLedger: removed.filter(code => referenced.has(code)),
    changedRows: changed,
    removalRatio: before.size ? Math.round((removed.length / before.size) * 10000) / 100 : 0,
    coverage: coverage(newRows),
  };
}

// Decide whether an update may be written. A removal above 10% needs an explicit
// flag, and any removed code still referenced by the ledger is retained so the
// archive never loses a coordinate it depends on.
export function planAirportsUpdate(oldRows, newRows, { ledger = [], allowLargeRemoval = false } = {}) {
  const report = diffAirports(oldRows, newRows, { ledger });
  if (report.removalRatio > 10 && !allowLargeRemoval) {
    return { ok: false, reason: 'large_removal', report, retained: [] };
  }
  const before = new Map(oldRows.map(row => [row[0], row]));
  const retained = report.removedReferencedByLedger.map(code => ({
    code,
    row: before.get(code),
    reason: 'referenced_by_ledger',
  }));
  const noop = report.added === 0 && report.removed === 0 && report.changed === 0;
  return { ok: true, noop, report, retained };
}

export function mergeRetired(rows, retired = []) {
  const merged = new Map(rows.map(row => [row[0], row]));
  for (const entry of retired) {
    const row = Array.isArray(entry) ? entry : entry?.row;
    if (row && !merged.has(row[0])) merged.set(row[0], row);
  }
  return [...merged.values()].sort((a, b) => a[0].localeCompare(b[0]));
}
