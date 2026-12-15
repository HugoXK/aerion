// When the data on screen was last true, and what the date is based on.
//
// A version string such as `2026.12.1` is a build label, not a date, so no
// surface prints one as if it were. A date comes from a source manifest
// (`latestAvailable`, else `retrievedAt`) or from the end of the observation
// window, and the basis is always printed next to it. `src/freshness-data.mjs`
// is generated from `data/sources/*.json`; nothing here reads the network, and
// a source that declares no date is reported as undated rather than given one.
import SOURCES from '../freshness-data.mjs';

const CURATED = 'aerion-taxonomy';
export const BASIS = Object.freeze({
  window: '观测窗口末月',
  curated: '精选目录核对',
  declared: '来源标注日期',
});

/** The date one source declares, with the manifest field it came from. */
export function sourceDate(id) {
  const row = SOURCES[id];
  return row ? { id, version: row.version || '', date: row.date || '', basis: row.basis || '' } : null;
}

const label = (date, basis) => (date ? '数据截止 ' + date + (basis ? '（' + basis + '）' : '') : '数据截止未标注');

/**
 * The cutoff of one registry. A window decides which entities are in the
 * denominator, so its last month is the cutoff; without a window the cutoff is
 * the earliest date among the sources that declare one, because a list is only
 * as current as its stalest input. `curated` is the curated directory's own
 * date, which a surface may add when the window is the older of the two.
 */
export function registryFreshness(registry) {
  const sources = (registry?.sources || []).map(source => {
    const dated = sourceDate(source.id);
    return { id: source.id, role: source.role || '', version: source.version || '', date: dated?.date || '', basis: dated?.basis || '' };
  });
  const window = registry?.window || null;
  const dated = sources.filter(source => source.date).map(source => source.date).sort();
  const date = window?.lastMonth || dated[0] || '';
  const basis = window?.lastMonth ? BASIS.window : !date ? '' : sources.length === 1 && sources[0].id === CURATED ? BASIS.curated : BASIS.declared;
  return { date, basis, curated: sourceDate(CURATED)?.date || '', sources, label: label(date, basis) };
}

/**
 * One line for several registries that are shown together. The earliest date
 * wins: a figure computed from two denominators is only as current as the
 * older one.
 */
export function earliestFreshness(items) {
  const list = (items || []).filter(item => item && item.date);
  if (!list.length) return { date: '', basis: '', curated: '', label: label('', '') };
  const oldest = list.reduce((a, b) => (a.date <= b.date ? a : b));
  const curated = list.map(item => item.curated).filter(Boolean).sort()[0] || '';
  return { ...oldest, curated, label: label(oldest.date, oldest.basis) };
}

/**
 * The same question for a version string that travelled inside a signed
 * snapshot, where the widget has nothing else. A core version this build knows
 * maps to its source's date; a pack version ends with the window dataset's
 * version, which is that dataset's month. An unknown version is left alone:
 * the caller then prints the version as it is, rather than a date it cannot
 * stand behind.
 */
export function versionFreshness(version) {
  const text = String(version || '').trim();
  if (!text) return null;
  const [base, ...rest] = text.split('+');
  if (!rest.length) {
    const id = SOURCES[CURATED]?.version === base ? CURATED : Object.keys(SOURCES).find(key => SOURCES[key].version === base);
    if (!id) return null;
    return { date: SOURCES[id].date, basis: id === CURATED ? BASIS.curated : BASIS.declared };
  }
  const tail = rest.join('+');
  const id = Object.keys(SOURCES).find(key => SOURCES[key].version && (tail === SOURCES[key].version || tail === key + '.' + SOURCES[key].version));
  if (!id) return null;
  return { date: SOURCES[id].date.slice(0, 7), basis: BASIS.window };
}

/** The line a snapshot footer prints for the version it was built against. */
export function versionLabel(version) {
  const fresh = versionFreshness(version);
  if (fresh) return label(fresh.date, fresh.basis);
  const text = String(version || '').trim();
  return text ? '数据集版本 ' + text : '数据截止未标注';
}
