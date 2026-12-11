import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  buildAircraftPack,
  buildAirportPack,
  buildAirlinePack,
  buildEquipmentCrosswalk,
  buildEquipmentIndex,
  canonicalJson,
  entityResolutionReport,
  mergeAircraftVariants,
  equipmentReport,
  provenanceErrors,
  normalizeKey,
  resolveEquipment,
  sha256,
} from '../scripts/lib/entities.mjs';

function binding(value, extra = {}) {
  return { type: 'literal', value, ...extra };
}

function uri(value) {
  return { type: 'uri', value };
}

const taxonomy = {
  version: 'test.1',
  variants: [
    { id: 'aircraft:X1', code: 'X1', iata: 'X1', name: 'X One', manufacturer: 'Maker', family: 'X' },
    { id: 'aircraft:X2', code: 'X2', iata: 'X2', name: 'Shared Name', manufacturer: 'Maker', family: 'X' },
    { id: 'aircraft:XL', code: 'XL', iata: 'XL', name: 'Long Name', manufacturer: 'Maker', family: 'X' },
    { id: 'aircraft:XF', code: 'XF', iata: 'XF', name: 'Family Only', manufacturer: 'Maker', family: 'X' },
    { id: 'aircraft:XU', code: 'XU', iata: 'XU', name: 'No Match', manufacturer: 'Maker', family: 'X' },
  ],
};

function aircraft(id, name, { zh = null, classes = ['model'], aliases = [], shortNames = [], family = null } = {}) {
  return {
    id,
    kind: 'aircraft',
    classes,
    manufacturer: { id: 'Q67', label: 'Airbus' },
    names: { en: name, ...(zh ? { zh } : {}) },
    aliases: { en: aliases, zh: [] },
    ...(shortNames.length ? { shortNames } : {}),
    ...(family ? { family } : {}),
  };
}

const aircraftPack = {
  kind: 'aircraft',
  entities: [
    aircraft('Q1', 'X One', { zh: 'X 一', aliases: ['X1', 'Maker X One'], shortNames: ['X1'] }),
    aircraft('Q2', 'Shared Name', { zh: '共享', aliases: ['Common'] }),
    aircraft('Q3', 'Shared Name', { zh: '共享二', aliases: ['Common'] }),
    aircraft('Q4', 'Unrelated Parent', { zh: '无关', classes: ['family'], family: { id: 'QF', label: 'Family Only' } }),
  ],
};

test('normalization ignores case, width, accents and punctuation but keeps CJK', () => {
  assert.equal(normalizeKey('  Airbus  A350-900 '), 'airbus a350 900');
  assert.equal(normalizeKey('Ａ３５９'), 'a359');
  assert.equal(normalizeKey('Aérospatiale'), 'aerospatiale');
  assert.equal(normalizeKey('空中客车A350-900'), '空中客车a350 900');
  assert.equal(normalizeKey('B738 (winglets)'), 'b738 winglets');
});

test('airline pack merges aliases, filters non-bilingual rows and keeps countries', () => {
  const bindings = [
    {
      item: uri('http://www.wikidata.org/entity/Q10'), iata: binding('MU'), icao: binding('CES'),
      country: uri('http://www.wikidata.org/entity/Q148'), countryLabel: binding('China'),
      en: binding('China Eastern Airlines', { 'xml:lang': 'en' }), zh: binding('中国东方航空', { 'xml:lang': 'zh' }),
    },
    {
      item: uri('http://www.wikidata.org/entity/Q11'), iata: binding('ZZ'), en: binding('Only English'),
    },
  ];
  const aliases = [
    { item: uri('http://www.wikidata.org/entity/Q10'), alias: binding('China Eastern', { 'xml:lang': 'en' }), lang: binding('en') },
    { item: uri('http://www.wikidata.org/entity/Q10'), alias: binding('东航', { 'xml:lang': 'zh-hans' }), lang: binding('zh-hans') },
  ];
  const pack = buildAirlinePack(bindings, aliases);
  assert.equal(pack.count, 1);
  assert.deepEqual(pack.entities[0].names, { en: 'China Eastern Airlines', zh: '中国东方航空' });
  assert.deepEqual(pack.entities[0].aliases.en, ['China Eastern Airlines', 'China Eastern']);
  assert.deepEqual(pack.entities[0].aliases.zh, ['中国东方航空', '东航']);
  assert.equal(pack.entities[0].iata, 'MU');
  assert.equal(pack.entities[0].icao, 'CES');
  assert.deepEqual(pack.entities[0].countries, [{ id: 'Q148', label: 'China' }]);
});

test('airport pack requires both IATA and ICAO and both label languages', () => {
  const base = {
    item: uri('http://www.wikidata.org/entity/Q20'), iata: binding('PVG'), icao: binding('ZSPD'),
    en: binding('Shanghai Pudong International Airport', { 'xml:lang': 'en' }),
    zh: binding('上海浦东国际机场', { 'xml:lang': 'zh' }),
  };
  const pack = buildAirportPack([base, { ...base, item: uri('http://www.wikidata.org/entity/Q21'), icao: binding('') }]);
  assert.equal(pack.count, 1);
  assert.equal(pack.entities[0].iata, 'PVG');
  assert.equal(pack.entities[0].icao, 'ZSPD');
});

test('aircraft pack records model/family classes and short names', () => {
  const rows = [
    {
      item: uri('http://www.wikidata.org/entity/Q30'), class: uri('http://www.wikidata.org/entity/Q15056995'),
      short: binding('X1', { 'xml:lang': 'mul' }), maker: uri('http://www.wikidata.org/entity/Q67'),
      makerLabel: binding('Airbus'), en: binding('X One', { 'xml:lang': 'en' }), zh: binding('X 一', { 'xml:lang': 'zh' }),
    },
  ];
  const pack = buildAircraftPack(rows);
  assert.equal(pack.count, 1);
  assert.deepEqual(pack.entities[0].classes, ['model']);
  assert.deepEqual(pack.entities[0].shortNames, ['X1']);
});

test('variant rows without a manufacturer claim still reach the crosswalk', () => {
  const merged = mergeAircraftVariants([], [{
    item: uri('http://www.wikidata.org/entity/Q40'), class: uri('http://www.wikidata.org/entity/Q15056995'),
    label: binding('X One', { 'xml:lang': 'en' }), match: binding('X1', { 'xml:lang': 'en' }),
    zh: binding('X 一', { 'xml:lang': 'zh' }),
  }]);
  assert.equal(merged.bindings.length, 1);
  assert.equal(merged.bindings[0].en.value, 'X One');
  assert.equal(merged.aliases.length, 1);
  assert.equal(merged.aliases[0].alias.value, 'X1');
  assert.equal(merged.aliases[0].lang.value, 'en');
});

test('crosswalk distinguishes mapped, ambiguous, family-only and no match', () => {
  const crosswalk = buildEquipmentCrosswalk(taxonomy, aircraftPack);
  const byId = Object.fromEntries(crosswalk.rows.map(row => [row.aerionVariantId, row]));
  assert.equal(byId['aircraft:X1'].status, 'mapped');
  assert.equal(byId['aircraft:X1'].wikidata, 'Q1');
  assert.deepEqual(byId['aircraft:X1'].matchedOn, { kind: 'name', key: 'x one', value: 'X One' });
  assert.equal(byId['aircraft:X2'].status, 'ambiguous');
  assert.equal(byId['aircraft:X2'].reason, 'multiple_name_matches');
  assert.equal(byId['aircraft:X2'].wikidata, null);
  assert.deepEqual(byId['aircraft:X2'].candidates, ['Q2', 'Q3']);
  assert.equal(byId['aircraft:XL'].status, 'unmapped');
  assert.equal(byId['aircraft:XL'].reason, 'no_match');
  assert.deepEqual(byId['aircraft:XL'].familyCandidates, []);
  assert.equal(byId['aircraft:XF'].status, 'unmapped');
  assert.equal(byId['aircraft:XF'].reason, 'family_only');
  assert.equal(byId['aircraft:XF'].wikidata, null);
  assert.deepEqual(byId['aircraft:XF'].familyCandidates, ['QF']);
  assert.equal(byId['aircraft:XU'].status, 'unmapped');
  assert.equal(crosswalk.summary.mapped, 1);
  assert.equal(crosswalk.summary.ambiguous, 1);
  assert.equal(crosswalk.summary.unmapped, 3);
  assert.equal(crosswalk.summary.familyOnly, 1);
  assert.equal(crosswalk.summary.noMatch, 2);
  assert.equal(crosswalk.summary.coverage, 20);
});

test('an exact identity match does not depend on the Wikidata model/family class', () => {
  const pack = {
    kind: 'aircraft',
    entities: [aircraft('Q9', 'Airbus A319', { zh: '空中客车A319', classes: ['family'], aliases: ['A319'], shortNames: ['319'] })],
  };
  const crosswalk = buildEquipmentCrosswalk(
    { version: 'test.1', variants: [{ id: 'aircraft:A319', code: 'A319', iata: '319', name: 'A319', manufacturer: 'Airbus', family: 'A320' }] },
    pack,
  );
  assert.equal(crosswalk.rows[0].status, 'mapped');
  assert.equal(crosswalk.rows[0].wikidata, 'Q9');
  assert.deepEqual(crosswalk.rows[0].matchedOn, { kind: 'name', key: 'airbus a319', value: 'Airbus A319' });
});

test('a broader type label never answers a specific variant question', () => {
  const pack = {
    kind: 'aircraft',
    entities: [aircraft('Q5', 'Boeing 737', { zh: '波音737', classes: ['family'], aliases: ['737'] })],
  };
  const crosswalk = buildEquipmentCrosswalk(
    { version: 'test.1', variants: [{ id: 'aircraft:B738', code: 'B738', iata: '738', name: '737-800', manufacturer: 'Boeing', family: '737' }] },
    pack,
  );
  assert.equal(crosswalk.rows[0].status, 'unmapped');
  assert.equal(crosswalk.rows[0].reason, 'family_only');
  assert.equal(crosswalk.rows[0].wikidata, null);
  assert.deepEqual(crosswalk.rows[0].familyCandidates, ['Q5']);
});

test('a Wikidata family aggregate is never published as a specific variant identity', () => {
  const taxonomyWithAggregates = {
    version: 'test.1',
    variants: [
      { id: 'aircraft:A320', code: 'A320', iata: '320', name: 'A320', manufacturer: 'Airbus', family: 'A320' },
      { id: 'aircraft:A20N', code: 'A20N', iata: '32N', name: 'A320neo', manufacturer: 'Airbus', family: 'A320neo' },
    ],
  };
  const pack = {
    kind: 'aircraft',
    entities: [
      aircraft('Q6475', 'Airbus A320 family', { zh: '空中客车A320系列', classes: ['family'], aliases: ['A320'] }),
      aircraft('Q6488', 'Airbus A320neo family', { zh: '空中客车A320neo系列', classes: ['family'], aliases: ['A320neo'] }),
    ],
  };
  const crosswalk = buildEquipmentCrosswalk(taxonomyWithAggregates, pack);
  const byId = Object.fromEntries(crosswalk.rows.map(row => [row.aerionVariantId, row]));
  for (const id of ['aircraft:A320', 'aircraft:A20N']) {
    assert.equal(byId[id].status, 'unmapped');
    assert.equal(byId[id].reason, 'family_only');
    assert.equal(byId[id].wikidata, null);
  }
  assert.deepEqual(byId['aircraft:A320'].familyCandidates, ['Q6475']);
  assert.deepEqual(byId['aircraft:A20N'].familyCandidates, ['Q6488']);
  assert.equal(crosswalk.summary.familyOnly, 2);
  assert.equal(crosswalk.summary.noMatch, 0);
  assert.equal(crosswalk.summary.coverage, 0);
});

test('an aggregate alias cannot turn an exact variant match into ambiguity', () => {
  const pack = {
    kind: 'aircraft',
    entities: [
      aircraft('Q7', 'Airbus A320', { zh: '空中客车A320', classes: ['family'], aliases: ['A320'] }),
      aircraft('Q6475', 'Airbus A320 family', { zh: '空中客车A320系列', classes: ['family'], aliases: ['A320'] }),
    ],
  };
  const crosswalk = buildEquipmentCrosswalk(
    { version: 'test.1', variants: [{ id: 'aircraft:A320', code: 'A320', iata: '320', name: 'A320', manufacturer: 'Airbus', family: 'A320' }] },
    pack,
  );
  assert.equal(crosswalk.rows[0].status, 'mapped');
  assert.equal(crosswalk.rows[0].wikidata, 'Q7');
});

test('shared aliases make resolution ambiguous and never pick a concrete variant', () => {
  const index = buildEquipmentIndex({
    rows: [
      { aerionVariantId: 'aircraft:X1', icao8643: 'X1', iataType: 'X1', aliases: ['X One', 'Common'] },
      { aerionVariantId: 'aircraft:X2', icao8643: 'X2', iataType: 'X2', aliases: ['Shared Name', 'Common'] },
    ],
  });
  const shared = resolveEquipment('Common', index);
  assert.equal(shared.status, 'ambiguous');
  assert.equal(shared.variantId, null);
  assert.deepEqual(shared.candidates, ['aircraft:X1', 'aircraft:X2']);
  assert.equal(resolveEquipment('X1', index).status, 'mapped');
  assert.equal(resolveEquipment('X1', index).variantId, 'aircraft:X1');
  assert.equal(resolveEquipment('x1', index).variantId, 'aircraft:X1');
});

test('resolution strips parenthetical config and manufacturer prefixes', () => {
  const pack = {
    kind: 'aircraft',
    entities: [aircraft('Q1', 'X One', { zh: 'X 一', aliases: ['X One'], shortNames: ['X1'] })],
  };
  const crosswalk = buildEquipmentCrosswalk(
    { ...taxonomy, variants: [{ id: 'aircraft:X1', code: 'X1', iata: 'X1', name: 'X One', manufacturer: 'Maker', family: 'X' }] },
    pack,
  );
  const index = buildEquipmentIndex(crosswalk);
  assert.equal(resolveEquipment('X1 (winglets)', index).variantId, 'aircraft:X1');
  assert.equal(resolveEquipment('Airbus X One', index).variantId, 'aircraft:X1');
  assert.equal(resolveEquipment('X One', index).variantId, 'aircraft:X1');
});

test('equipment report counts every row and keeps unmapped codes', () => {
  const pack = {
    kind: 'aircraft',
    entities: [aircraft('Q1', 'X One', { zh: 'X 一', aliases: ['Common'], shortNames: ['X1'] })],
  };
  const crosswalk = buildEquipmentCrosswalk(
    { ...taxonomy, variants: [{ id: 'aircraft:X1', code: 'X1', iata: 'X1', name: 'X One', manufacturer: 'Maker', family: 'X' }] },
    pack,
  );
  const index = buildEquipmentIndex(crosswalk);
  const report = equipmentReport([
    { aircraftTypeRaw: 'X1' },
    { aircraftTypeRaw: 'X1' },
    { aircraftTypeRaw: 'Common' },
    { aircraftTypeRaw: 'Mystery Jet' },
  ], index);
  assert.equal(report.total, 4);
  assert.equal(report.records, 4);
  assert.equal(report.blank, 0);
  assert.equal(report.mapped, 3);
  assert.equal(report.unknown, 1);
  assert.equal(report.coverage, 75);
  assert.deepEqual(report.topUnmapped, [{ raw: 'Mystery Jet', count: 1, status: 'unknown_equipment' }]);
});

test('equipment report keeps blank equipment explicit instead of hiding it', () => {
  const index = buildEquipmentIndex({ rows: [{ aerionVariantId: 'aircraft:X1', icao8643: 'X1', iataType: 'X1', aliases: ['X One'] }] });
  const report = equipmentReport([{ aircraftTypeRaw: 'X1' }, { aircraftTypeRaw: '   ' }, {}], index);
  assert.equal(report.records, 3);
  assert.equal(report.total, 1);
  assert.equal(report.blank, 2);
  assert.equal(report.mapped, 1);
  assert.equal(report.coverage, 100);
});

test('entity report lists unresolved ledger codes instead of dropping them', () => {
  const airlines = { entities: [{ id: 'Q10', iata: 'MU', names: { en: 'China Eastern Airlines', zh: '中国东方航空' } }] };
  const airports = { entities: [{ id: 'Q20', iata: 'PVG', names: { en: 'Shanghai Pudong', zh: '上海浦东' } }] };
  const crosswalk = { rows: [{ aerionVariantId: 'aircraft:X1', icao8643: 'X1', iataType: 'X1', aliases: ['X One'] }] };
  const report = entityResolutionReport([
    { marketingCarrier: 'mu', from: 'pvg', to: 'XXX', aircraftActual: 'X1' },
    { marketingCarrier: 'QQ', from: 'PVG', to: 'YYY', aircraftActual: 'ZZ' },
  ], { airlines, airports, equipment: buildEquipmentIndex(crosswalk) });
  assert.deepEqual(report.airlines.unresolved, [{ code: 'QQ', count: 1 }]);
  assert.deepEqual(report.airlines.resolved, [{ code: 'MU', count: 1, id: 'Q10', name: 'China Eastern Airlines' }]);
  assert.deepEqual(report.airports.unresolved, [{ code: 'XXX', count: 1 }, { code: 'YYY', count: 1 }]);
  assert.equal(report.aircraft.resolved.length, 1);
  assert.equal(report.aircraft.unresolved[0].raw, 'ZZ');
});

test('every in-scope taxonomy variant appears in the pinned aircraft query values', async () => {
  const taxonomy = JSON.parse(await readFile('data/taxonomy.json', 'utf8'));
  const values = new Set();
  for (const name of ['aircraft-variants', 'aircraft-variant-aliases']) {
    const text = await readFile(`data/entities/query/${name}.rq`, 'utf8');
    const block = /VALUES \?match \{([\s\S]*?)\}/.exec(text);
    assert.ok(block, `${name} must contain a VALUES ?match block`);
    for (const hit of block[1].matchAll(/"([^"]+)"@en/g)) values.add(normalizeKey(hit[1]));
  }
  const missing = taxonomy.variants
    .filter(variant => variant.included !== false && !values.has(normalizeKey(variant.name)))
    .map(variant => variant.name);
  assert.deepEqual(missing, [], `pinned aircraft queries miss taxonomy variants: ${missing.join(', ')}`);
});

test('the label and alias variant queries pin the same vocabulary', async () => {
  const vocabulary = async name => {
    const text = await readFile(`data/entities/query/${name}.rq`, 'utf8');
    const block = /VALUES \?match \{([\s\S]*?)\}/.exec(text);
    assert.ok(block, `${name} must contain a VALUES ?match block`);
    return block[1];
  };
  assert.equal(
    await vocabulary('aircraft-variant-aliases'),
    await vocabulary('aircraft-variants'),
    'the label and alias queries must be generated from the same variant vocabulary',
  );
});

test('fetch metadata binds the pinned query to the cached result', async () => {
  const queryText = 'SELECT ?s WHERE { ?s ?p ?o }';
  const rawText = JSON.stringify({ head: { vars: ['s'] }, results: { bindings: [{ s: { value: 'x' } }] } });
  const meta = { querySha256: sha256(queryText), sha256: sha256(rawText), rows: 1 };
  assert.deepEqual(provenanceErrors({ queryText, rawText, meta }), []);
  assert.match(provenanceErrors({ queryText: `${queryText} `, rawText, meta }).join('; '), /query text changed/);
  assert.match(provenanceErrors({ queryText, rawText: rawText.replace('"x"', '"y"'), meta }).join('; '), /cached result/);
  assert.match(provenanceErrors({ queryText, rawText, meta: null }).join('; '), /missing fetch metadata/);
  assert.match(provenanceErrors({ queryText, rawText, meta: { ...meta, rows: 2 } }).join('; '), /row count/);
});

test('generated entity packs, crosswalk and hashes reproduce the cached result', async () => {
  const raw = {};
  for (const name of ['airlines', 'airline-aliases', 'aircraft', 'aircraft-variants', 'aircraft-variant-aliases', 'aircraft-aliases', 'airports', 'airport-aliases']) {
    raw[name] = JSON.parse(await readFile(`data/entities/raw/${name}.json`, 'utf8'));
  }
  const manifest = JSON.parse(await readFile('data/sources/wikidata.json', 'utf8'));
  const taxonomy = JSON.parse(await readFile('data/taxonomy.json', 'utf8'));
  const airlines = buildAirlinePack(raw.airlines.results.bindings, raw['airline-aliases'].results.bindings);
  const variants = mergeAircraftVariants(raw.aircraft.results.bindings, [
    ...raw['aircraft-variants'].results.bindings,
    ...raw['aircraft-variant-aliases'].results.bindings,
  ]);
  const aircraft = buildAircraftPack(variants.bindings, [...raw['aircraft-aliases'].results.bindings, ...variants.aliases]);
  const airports = buildAirportPack(raw.airports.results.bindings, raw['airport-aliases'].results.bindings);
  const crosswalk = buildEquipmentCrosswalk(taxonomy, aircraft);
  crosswalk.version = manifest.version;

  for (const [name, pack] of Object.entries({ airlines, aircraft, airports })) {
    const committed = await readFile(`data/entities/${name}.json`, 'utf8');
    assert.equal(committed, canonicalJson(pack), `${name} pack is not reproducible from the cached result`);
  }
  const committedCrosswalk = await readFile('data/crosswalk/equipment.json', 'utf8');
  assert.equal(committedCrosswalk, canonicalJson(crosswalk), 'crosswalk is not reproducible from the cached result');
  const index = JSON.parse(await readFile('data/entities/index.json', 'utf8'));
  assert.equal(index.counts.total, airlines.count + aircraft.count + airports.count);
  for (const result of manifest.results) {
    const text = await readFile(result.path, 'utf8');
    assert.equal(sha256(text), result.sha256, `${result.path} hash drifted from the manifest`);
  }
  for (const query of manifest.queries) {
    const text = await readFile(query.path, 'utf8');
    assert.equal(sha256(text), query.sha256, `${query.path} hash drifted from the manifest`);
  }
  for (const result of manifest.results) {
    const meta = JSON.parse(await readFile(`data/entities/raw/${result.name}.meta.json`, 'utf8'));
    const query = manifest.queries.find(candidate => candidate.name === result.name);
    assert.equal(meta.querySha256, query.sha256, `${result.name} fetch metadata is bound to a different query`);
    assert.equal(meta.sha256, result.sha256, `${result.name} fetch metadata is bound to a different result`);
    assert.equal(meta.rows, result.rows, `${result.name} fetch metadata row count drifted`);
  }
  assert.equal(sha256(await readFile('data/entities/index.json', 'utf8')), manifest.contentSha256);
});

test('the dataset date and success stamp come from the newest fetched query', async () => {
  const manifest = JSON.parse(await readFile('data/sources/wikidata.json', 'utf8'));
  const latest = manifest.results.map(result => result.fetchedAt).sort().at(-1);
  assert.ok(latest, 'the source manifest pins no fetch time');
  assert.ok(!Number.isNaN(Date.parse(latest)), 'fetch time is not a timestamp');
  assert.equal(manifest.lastSuccessAt, latest, 'lastSuccessAt must be the newest real fetch');
  assert.equal(manifest.retrievedAt, latest.slice(0, 10), 'retrievedAt must be the date of the newest real fetch');
  const crosswalk = JSON.parse(await readFile('data/sources/equipment-crosswalk.json', 'utf8'));
  assert.equal(crosswalk.lastSuccessAt, latest);
  assert.equal(crosswalk.retrievedAt, latest.slice(0, 10));
  const index = JSON.parse(await readFile('data/entities/index.json', 'utf8'));
  assert.equal(index.retrievedAt, manifest.retrievedAt);
});

test('every published entity has both languages and every taxonomy variant is in the crosswalk', async () => {
  const taxonomy = JSON.parse(await readFile('data/taxonomy.json', 'utf8'));
  let aliasedEn = 0;
  let aliasedZh = 0;
  for (const name of ['airlines', 'aircraft', 'airports']) {
    const pack = JSON.parse(await readFile(`data/entities/${name}.json`, 'utf8'));
    assert.ok(pack.count > 0, `${name} pack is empty`);
    assert.equal(pack.entities.length, pack.count);
    assert.equal(new Set(pack.entities.map(entity => entity.id)).size, pack.entities.length, `${name} ids are not unique`);
    for (const entity of pack.entities) {
      assert.ok(entity.names.en, `${entity.id} has no English name`);
      assert.ok(entity.names.zh, `${entity.id} has no Chinese name`);
      assert.ok(entity.aliases.en.length >= 1, `${entity.id} has no English alias`);
      assert.ok(entity.aliases.zh.length >= 1, `${entity.id} has no Chinese alias`);
      if (entity.aliases.en.some(alias => alias !== entity.names.en)) aliasedEn++;
      if (entity.aliases.zh.some(alias => alias !== entity.names.zh)) aliasedZh++;
    }
  }
  const index = JSON.parse(await readFile('data/entities/index.json', 'utf8'));
  assert.deepEqual(index.labelCoverage, { en: index.counts.total, zh: index.counts.total });
  assert.deepEqual(index.aliasCoverage, { en: aliasedEn, zh: aliasedZh });
  const crosswalk = JSON.parse(await readFile('data/crosswalk/equipment.json', 'utf8'));
  assert.deepEqual(
    crosswalk.rows.map(row => row.aerionVariantId).sort(),
    taxonomy.variants.map(variant => variant.id).sort(),
    'every taxonomy variant must have exactly one crosswalk row',
  );
  for (const row of crosswalk.rows) {
    assert.ok(['mapped', 'ambiguous', 'unmapped'].includes(row.status));
    if (row.status === 'mapped') {
      assert.ok(row.wikidata, `${row.aerionVariantId} is mapped without a QID`);
      assert.ok(row.matchedOn, `${row.aerionVariantId} is mapped without a match reason`);
      assert.ok(['name', 'alias', 'designator'].includes(row.matchedOn.kind));
      assert.equal(row.reason, null);
      assert.deepEqual(row.candidates, [row.wikidata]);
    }
    if (row.status === 'ambiguous') {
      assert.equal(row.wikidata, null);
      assert.ok(row.candidates.length > 1, `${row.aerionVariantId} is ambiguous with fewer than two candidates`);
    }
    if (row.status === 'unmapped') {
      assert.equal(row.wikidata, null);
      assert.ok(['family_only', 'no_match'].includes(row.reason), `${row.aerionVariantId} has an unknown unmapped reason`);
    }
  }
  assert.equal(crosswalk.summary.mapped + crosswalk.summary.ambiguous + crosswalk.summary.unmapped, crosswalk.summary.variants);
  assert.equal(crosswalk.summary.familyOnly + crosswalk.summary.noMatch, crosswalk.summary.unmapped);
  const aircraft = JSON.parse(await readFile('data/entities/aircraft.json', 'utf8'));
  const aircraftById = new Map(aircraft.entities.map(entity => [entity.id, entity]));
  for (const row of crosswalk.rows) {
    if (row.status !== 'mapped') continue;
    const entity = aircraftById.get(row.wikidata);
    assert.ok(entity, `${row.aerionVariantId} maps to ${row.wikidata}, which is not in the aircraft pack`);
    assert.doesNotMatch(entity.names.en, /\b(family|series|group)\b/i, `${row.aerionVariantId} maps to an aggregate item`);
    assert.ok(
      row.aliases.some(alias => normalizeKey(alias) === row.matchedOn.key),
      `${row.aerionVariantId} match key ${row.matchedOn.key} is not present in the published aliases`,
    );
  }
});
