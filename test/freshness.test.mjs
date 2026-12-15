import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { BASIS, earliestFreshness, registryFreshness, sourceDate, versionFreshness, versionLabel } from '../src/domain/freshness.mjs';
import SOURCES from '../src/freshness-data.mjs';
import taxonomy from '../src/taxonomy-data.mjs';

const pack = JSON.parse(await readFile('data/registry/aircraft.json', 'utf8'));
const curated = SOURCES['aerion-taxonomy'];

test('the generated date table is in step with the source manifests', () => {
  // The script compares its own output with the file on disk and exits non-zero
  // when a manifest changed without a rebuild.
  execFileSync(process.execPath, ['scripts/build-freshness.mjs', '--check'], { stdio: 'pipe' });
});

test('every dated source declares a real date and the field it came from', () => {
  assert.ok(Object.keys(SOURCES).length >= 6);
  for (const [id, row] of Object.entries(SOURCES)) {
    assert.match(row.date, /^\d{4}-\d{2}-\d{2}$/, id);
    assert.ok(['latestAvailable', 'retrievedAt'].includes(row.basis), `${id} basis ${row.basis}`);
  }
  assert.deepEqual(sourceDate('aerion-taxonomy'), { id: 'aerion-taxonomy', version: curated.version, date: curated.date, basis: curated.basis });
  assert.equal(sourceDate('no-such-source'), null);
});

test('the curated core reports the date its directory was checked', () => {
  const fresh = registryFreshness({ sources: [{ id: 'aerion-taxonomy', version: taxonomy.version, role: 'curated core' }] });
  assert.equal(fresh.date, curated.date);
  assert.equal(fresh.basis, BASIS.curated);
  assert.equal(fresh.label, `数据截止 ${curated.date}（${BASIS.curated}）`);
});

test('an observation window decides the cutoff, whatever the sources say', () => {
  const fresh = registryFreshness({
    sources: [
      { id: 'aerion-taxonomy', version: taxonomy.version, role: 'curated core' },
      { id: 'bts-t100-intl', version: '2026-09', role: 'observed window' },
      { id: 'aerion-registry', version: '2026.12.13', role: 'curated facts for observed designators' },
    ],
    window: pack.window,
  });
  assert.equal(fresh.date, pack.window.lastMonth);
  assert.equal(fresh.basis, BASIS.window);
  assert.equal(fresh.label, `数据截止 ${pack.window.lastMonth}（${BASIS.window}）`);
  // The curated directory keeps its own date, so a surface can show both.
  assert.equal(fresh.curated, curated.date);
  // A source with no manifest entry contributes no date and no invented one.
  assert.equal(fresh.sources.find(source => source.id === 'aerion-registry').date, '');
});

test('a registry with no dated source says the date is unknown', () => {
  const fresh = registryFreshness({ sources: [{ id: 'aerion-registry', version: '2026.12.13' }] });
  assert.deepEqual([fresh.date, fresh.basis, fresh.label], ['', '', '数据截止未标注']);
  assert.equal(registryFreshness(null).label, '数据截止未标注');
});

test('two registries shown together are only as current as the older one', () => {
  const core = registryFreshness({ sources: [{ id: 'aerion-taxonomy', version: taxonomy.version, role: 'curated core' }] });
  const windowed = registryFreshness({ sources: [{ id: 'aerion-taxonomy' }, { id: 'bts-t100-intl' }], window: pack.window });
  const oldest = earliestFreshness([core, windowed]);
  assert.equal(oldest.date, pack.window.lastMonth);
  assert.equal(oldest.curated, curated.date);
  assert.equal(earliestFreshness([core]).date, curated.date);
  assert.equal(earliestFreshness([]).label, '数据截止未标注');
});

test('a version string is mapped to a date or left alone, never parsed as one', () => {
  assert.deepEqual(versionFreshness(taxonomy.version), { date: curated.date, basis: BASIS.curated });
  assert.deepEqual(versionFreshness(pack.version), { date: pack.window.lastMonth, basis: BASIS.window });
  assert.equal(versionFreshness('9.9.9'), null);
  assert.equal(versionFreshness('2026-12-10'), null, 'a date-shaped version is still a version');
  assert.equal(versionFreshness(''), null);

  assert.equal(versionLabel(taxonomy.version), `数据截止 ${curated.date}（${BASIS.curated}）`);
  assert.equal(versionLabel(pack.version), `数据截止 ${pack.window.lastMonth}（${BASIS.window}）`);
  assert.equal(versionLabel('9.9.9'), '数据集版本 9.9.9');
  assert.equal(versionLabel('2026-12-10'), '数据集版本 2026-12-10');
  assert.equal(versionLabel(''), '数据截止未标注');
});
