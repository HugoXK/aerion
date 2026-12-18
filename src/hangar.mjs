// The Hangar. Three things are kept apart on purpose:
//
//   library     — what the active registry knows, with its version, its scope
//                 and the evidence window that produced it;
//   collection  — what the traveller's confirmed legs unlock, with the
//                 denominator that makes the number mean something;
//   artwork     — which entities have a usable side profile or mark.
//
// A missing mark never hides an entity and never blocks a collection; a
// collection unlocks only from a confirmed leg; a code the registry does not
// know stays unknown. Nothing here writes to the ledger.
import { collection as collect, lifecycleSentence } from './domain/collection.mjs';
import { icon } from './icons.mjs';
import {
  activeAircraftRegistry,
  activeAirlineRegistry,
  lifecycleFor,
  loadRegistries,
  registryStatus,
  useCoreRegistries,
} from './domain/registry.mjs';
import { ASSET_REASONS, assetFor, loadAssetManifest, monogram } from './domain/assets.mjs';
import { catalogueAirline, catalogueAirlines, catalogueState, loadCatalogue, searchCatalogue } from './domain/catalogue.mjs';
import { datasetCopy } from './domain/copy.mjs';
import { libraryAddresses, libraryExcluded, libraryLabel, libraryState, loadLibrary, searchLibrary } from './domain/library.mjs';
import { airlineExperience, EXPERIENCE_LABELS, experienceFor, experienceIndex, isLit, isLitRow, selectWall, shownState } from './domain/experience.mjs';
import { earliestFreshness } from './domain/freshness.mjs';
import { isConfirmed } from './domain/semantics.mjs';
import { byId, queryAll } from './shell/dom.mjs';
import { addWish, prefillResearch } from './explore.mjs';
import { stampUnlocks } from './motion.mjs';

const SOURCE_KEY = 'aerion.registry.v1';

/**
 * The cutoff of the two denominators the Hangar shows together. A version
 * string is a build label, not a date, so no surface prints one: the date
 * comes from the source manifests, and the older of the two wins.
 */
function activeFreshness() {
  const status = registryStatus();
  return earliestFreshness([status.aircraft.freshness, status.airlines.freshness]);
}

export const STATE_LABELS = Object.freeze({
  flown: '已飞',
  pending: '待确认',
  missing: '未飞',
  excluded: '不计入',
  unknown: '未归类',
});

export const HALL_FILTERS = Object.freeze([
  ['all', '全部'],
  ['flown', '已飞'],
  ['pending', '待确认'],
  ['missing', '未飞'],
  ['excluded', '不计入'],
  ['unknown', '未归类'],
]);

// The legend at the entrance says what each state means, in the same words the
// filter chips use. It documents the vocabulary; it never changes a state.
const LEGEND_HINTS = Object.freeze({
  flown: '已确认航段解锁',
  pending: '航段待确认，确认后解锁',
  missing: '在机库范围内，尚未记录',
  excluded: '不计入完成度',
  unknown: '分类未覆盖',
});

// The bias of a window is a property of the dataset, not of the UI: a pack
// that says which dataset it came from gets the sentence that dataset requires.
const WINDOW_BIAS = Object.freeze({
  'bts-t100-intl': 'BTS T-100 国际航段只覆盖至少一端在美国的航段，因此机库范围偏向美国市场。',
});

// What each source contributes, in the words the disclosure uses. A role that
// is not listed is printed as the pack wrote it, never dropped.
const SOURCE_ROLES = Object.freeze({
  'curated core': '精选目录',
  'observed window': '观测窗口',
  'identity for reported names': '申报名称的身份',
  'curated facts for observed designators': '观测代码的人工核对',
  'curated display names, code mappings and merges': '人工名称、代码映射与合并',
  'airport table': '机场目录',
});

const node = (tag, text, cls, glyph) => {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (cls) element.className = cls;
  if (glyph) element.append(icon(glyph, 'glyph-trail'));
  return element;
};
const link = (text, href, glyph) => {
  const anchor = node('a', text, undefined, glyph);
  anchor.href = href;
  return anchor;
};
const announce = message => {
  const line = byId('status');
  if (line) line.textContent = message;
};
const button = (text, run) => {
  const element = node('button', text, 'secondary');
  element.type = 'button';
  element.onclick = async () => {
    element.disabled = true;
    try {
      await run();
    } catch (error) {
      announce(error.message);
    } finally {
      element.disabled = false;
    }
  };
  return element;
};

const view = {
  filter: { aircraft: 'all', airport: 'all' },
  query: { aircraft: '' },
  stage: null,
  stageView: null,
  aircraftView: null,
  airportQuery: '',
  // The airline figure is counted by the carrier that operated the leg or by
  // the brand the ticket carried. Every surface that lights an airline reads
  // this one value, so the wall, the banner and a detail page cannot disagree.
  dimension: 'operating',
  wall: { query: '', page: 1, state: 'all', sort: 'lit', sortChosen: false },
  assetsRequested: false,
  catalogueRequested: false,
};

/** The dimension the airline collection is counted in. */
export function airlineDimension() {
  return view.dimension === 'marketing' ? 'marketing' : 'operating';
}

// -------------------------------------------------------------- denominator

export function registrySource() {
  try {
    return JSON.parse(localStorage.getItem(SOURCE_KEY) || '{}').source === 'pack' ? 'pack' : 'core';
  } catch {
    return 'core';
  }
}

function saveSource(source) {
  try {
    localStorage.setItem(SOURCE_KEY, JSON.stringify({ source }));
  } catch {
    // A private window can refuse storage; the choice then lasts for the session.
  }
}

/** Switch the denominator. The status says what is actually active. */
export async function applyRegistrySource(source) {
  const status = source === 'pack' ? await loadRegistries() : useCoreRegistries();
  saveSource(source);
  return status;
}

/** Apply the stored choice at start-up. The curated core is the default. */
export async function restoreRegistrySource() {
  return registrySource() === 'pack' ? loadRegistries() : registryStatus();
}

// ------------------------------------------------------------- pure helpers

export function filterStates(states, filter) {
  if (!filter || filter === 'all') return states;
  return states.filter(state => state.state === filter);
}

/** Group rows by a key, sorted by key, keeping every row. */
export function groupBy(rows, keyOf) {
  const groups = new Map();
  for (const row of rows) {
    const key = keyOf(row) || '未归类';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return [...groups].sort((a, b) => a[0].localeCompare(b[0]));
}

/**
 * Airports the ledger touches, in the same four states as every other
 * collection. `missing` is not listed: the catalogue is far too large to
 * enumerate, so the hall searches it instead.
 */
export function airportStates(flights, airports) {
  const rows = new Map();
  const touch = (code, flight, confirmed) => {
    if (!code) return;
    const airport = airports?.get(code);
    const row = rows.get(code) || {
      code,
      name: airport?.[1] || code,
      country: airport?.[4] || '未归类',
      state: confirmed ? 'flown' : 'pending',
      legs: 0,
      pendingLegs: 0,
      firstDate: '',
      lastDate: '',
    };
    if (confirmed) {
      row.state = 'flown';
      row.legs++;
      if (!row.firstDate || flight.date < row.firstDate) row.firstDate = flight.date;
      if (!row.lastDate || flight.date > row.lastDate) row.lastDate = flight.date;
    } else {
      row.pendingLegs++;
    }
    rows.set(code, row);
  };
  for (const flight of flights) {
    const confirmed = isConfirmed(flight);
    for (const code of [flight.from, flight.to]) touch(code, flight, confirmed);
  }
  return [...rows.values()].sort((a, b) => b.legs - a.legs || a.code.localeCompare(b.code));
}

/** The entity behind a detail route, resolved through the active registry. */
export function hangarEntity(kind, code) {
  if (kind === 'aircraft') {
    const registry = activeAircraftRegistry();
    const entity = registry.type(code);
    if (!entity) return null;
    return {
      kind,
      code: entity.code,
      name: entity.name,
      manufacturer: entity.manufacturer,
      family: entity.family,
      engines: entity.engines,
      widebody: entity.widebody,
      maxSeats: entity.maxSeats || null,
      tier: entity.tier || 'core',
      evidence: entity.evidence || null,
      registry,
    };
  }
  if (kind === 'airline') {
    const registry = activeAirlineRegistry();
    const entity = registry.airline(code);
    if (entity) {
      return {
        kind,
        code: entity.code,
        name: entity.name,
        country: entity.country || '',
        icao: entity.icao || '',
        tier: entity.tier || 'core',
        evidence: entity.evidence || null,
        lifecycle: lifecycleFor(code),
        registry,
      };
    }
    // The catalogue is a library tier: the product can name the airline and
    // show its mark, and it says so instead of pretending the registry knows it.
    const row = catalogueAirline(code);
    if (row) {
      return { kind, code: row.code, name: row.name, country: row.country || '', icao: row.icao || '', tier: 'catalogue', evidence: null, lifecycle: lifecycleFor(code), registry: null };
    }
    // A code only the ledger knows is still an entity: it gets a detail page
    // that says so, instead of a route that pretends the code does not exist.
    const hit = flightIndex().airline.get(code);
    if (hit && (hit.experienced || hit.booked || hit.pending)) {
      return { kind, code, name: code, country: '', icao: '', tier: 'ledger', evidence: null, registry: null };
    }
    return null;
  }
  if (kind === 'airport') {
    const row = window.aerionAirports?.get(code);
    if (!row) return null;
    return { kind, code: row[0], name: row[1], country: row[4] || '', lat: row[2], lon: row[3] };
  }
  return null;
}

/**
 * The entity for a detail route. A deep link to an airline the registry does
 * not know still resolves once the catalogue has been read, so a mark wall
 * tile and a shared link behave the same way.
 */
export async function resolveEntity(kind, code) {
  let entity = hangarEntity(kind, code);
  if (kind === 'airline' && catalogueState().state === 'idle') {
    await loadCatalogue();
    entity = hangarEntity(kind, code);
  }
  return entity;
}

function exhibitMeta(kind, row) {
  if (kind === 'aircraft') {
    return [row.manufacturer, row.family, row.widebody ? '宽体' : '窄体', row.engines ? row.engines + ' 发' : ''].filter(Boolean).join(' · ');
  }
  if (kind === 'airline') return [row.country, row.icao ? 'ICAO ' + row.icao : ''].filter(Boolean).join(' · ');
  return row.country || '';
}

function exhibitState(row) {
  if (shownState(row) === 'flown') {
    const parts = ['已飞 ' + row.legs + ' 次'];
    if (row.assumedLegs) parts.push('其中 ' + row.assumedLegs + ' 次推定');
    if (row.firstDate) parts.push('首次 ' + row.firstDate);
    // Flown and not counted: the leg is real, and the reason it stays out of
    // the completion figure is printed beside it.
    if (row.state === 'excluded') parts.push('不计入完成度' + (row.reason ? '：' + datasetCopy(row.reason) : ''));
    return parts.join(' · ');
  }
  if (row.state === 'pending') return row.pendingLegs + ' 段待确认 · 确认其中一段后解锁';
  if (row.state === 'missing') return '在机库范围内，尚未记录';
  return [datasetCopy(row.reason) || STATE_LABELS[row.state] || '', row.pendingLegs ? row.pendingLegs + ' 段待确认' : ''].filter(Boolean).join(' · ');
}

// ------------------------------------------------------------------ pieces

function plate(kind, row, lit = true) {
  const asset = assetFor(kind, row.code);
  const holder = node('div', undefined, 'exhibit-plate');
  if (asset.state === 'ready') {
    holder.append(plateImage(asset));
  } else {
    const mark = node('span', monogram(kind, row).text, 'plate-mark');
    mark.setAttribute('aria-hidden', 'true');
    // The stand-in says so: a typographic mark is not a picture of the aircraft
    // or the airline, and the reason is on the detail page.
    holder.append(mark, node('span', '素材待补', 'plate-note'));
  }
  holder.dataset.kind = kind;
  holder.dataset.asset = asset.state;
  // A mark drawn in light ink is placed on the inverse plate; the plate fill is
  // the only thing the tone changes, never the mark itself.
  holder.dataset.tone = asset.tone;
  // The picture carries the collection state: an entity that is not unlocked is
  // drawn from the same file, filtered in CSS (ADR-0009 §7). The code, the name
  // and the state word sit outside the plate and keep their own contrast.
  holder.dataset.lit = String(lit);
  return holder;
}

/**
 * The picture a plate shows. It fills the plate, and a raster mark is never
 * enlarged beyond twice its own pixels: a small file stays crisp instead of
 * being blown up. A vector mark has no pixel size, so it is free to fill.
 */
function plateImage(asset) {
  const image = node('img');
  image.src = asset.src;
  image.alt = '';
  image.loading = 'lazy';
  image.decoding = 'async';
  if (asset.src.endsWith('.png') && asset.width > 0 && asset.height > 0) {
    image.style.maxWidth = asset.width * 2 + 'px';
    image.style.maxHeight = asset.height * 2 + 'px';
  }
  return image;
}

/** The plate a card or a detail page shows: the asset when it is usable, a monogram when it is not. */
export function exhibitPlate(kind, row, lit = true) {
  return plate(kind, row, lit);
}

function exhibit(kind, row) {
  const article = node('article', undefined, 'exhibit');
  const state = shownState(row);
  const lit = isLit(state);
  article.dataset.state = state;
  article.dataset.lit = String(lit);
  // The key lets the unlock stamp tell a state that changed from a state that
  // was already there; the state itself is always written as a word below.
  article.dataset.entityKey = kind + ':' + row.code;
  article.dataset.entityState = state;
  if (kind === 'aircraft') {
    const picture = plate(kind, row, lit);
    const title = link(row.name || row.code, '#/detail/aircraft/' + encodeURIComponent(row.code));
    title.className = 'model-name';
    const badge = node('span', lit ? '已收藏' : state === 'missing' ? '未乘坐' : STATE_LABELS[state] || state, 'model-badge');
    const heading = node('div', undefined, 'model-heading');
    heading.append(node('span', row.manufacturer || 'AIRCRAFT'), badge);
    const footer = node('div', undefined, 'model-footer');
    footer.append(title, node('span', row.code, 'model-code'));
    article.classList.add('model');
    article.append(heading, picture, footer);
    if (state !== 'missing') article.append(node('p', exhibitState(row), 'exhibit-state'));
    return article;
  }
  const code = node('p', undefined, 'exhibit-code');
  code.append(link(row.code, '#/detail/' + kind + '/' + encodeURIComponent(row.code)));
  article.append(
    plate(kind, row, lit),
    code,
    node('p', row.name || row.code, 'exhibit-name'),
    node('p', exhibitMeta(kind, row), 'exhibit-meta'),
    node('p', exhibitState(row), 'exhibit-state'),
    node('span', STATE_LABELS[state] || state, 'state state-' + state),
  );
  return article;
}

function exhibitGrid(kind, rows) {
  const grid = node('div', undefined, 'exhibit-grid');
  for (const row of rows) grid.append(exhibit(kind, row));
  return grid;
}

function group(kind, title, eyebrow, rows) {
  const section = node('section', undefined, 'hall-group');
  const heading = node('h4', title, 'hall-group-title');
  if (eyebrow) section.append(node('p', eyebrow, 'eyebrow'));
  section.append(heading, exhibitGrid(kind, rows));
  return section;
}

function listed(title, rows, describe) {
  const section = node('section', undefined, 'hall-group');
  section.append(node('h4', title, 'hall-group-title'));
  for (const row of rows) section.append(node('p', describe(row), 'muted'));
  return section;
}

// One line for an entity the registry does not count. The reason is the
// dataset's own sentence, in the product's words.
const uncountedLine = row => row.code + ' · ' + row.name + ' — ' + datasetCopy(row.reason) + (row.pendingLegs ? ' · ' + row.pendingLegs + ' 段待确认' : '');

function hallMeta(rows) {
  const count = state => rows.filter(row => row.state === state).length;
  return ['已飞 ' + count('flown'), '待确认 ' + count('pending'), '未飞 ' + count('missing'), '不计入 ' + count('excluded'), '未归类 ' + count('unknown')]
    .join(' · ');
}

/**
 * Filter chips for a hall or for the wall. `options` are `[value, label, count]`;
 * a count is shown when the caller knows one. The chips are updated in place:
 * replacing them would drop the focus of the control the keyboard user just
 * pressed.
 */
function renderFilters(id, filter, options = HALL_FILTERS) {
  const holder = byId(id);
  if (!holder) return;
  if (holder.childElementCount !== options.length) {
    holder.replaceChildren(
      ...options.map(([value, label]) => {
        const chip = node('button', label, 'chip');
        chip.type = 'button';
        chip.dataset.filter = value;
        return chip;
      }),
    );
  }
  for (const chip of holder.querySelectorAll('[data-filter]')) {
    const option = options.find(([value]) => value === chip.dataset.filter);
    if (!option) continue;
    chip.textContent = option[2] === undefined ? option[1] : option[1] + ' ' + option[2];
    chip.setAttribute('aria-pressed', String(chip.dataset.filter === filter));
  }
}

function emptyNote(text) {
  return node('p', text, 'muted');
}

// ------------------------------------------------------------ gap → agent

// The entrance lists the gaps the ledger can prove and offers the two actions
// that stay honest about them: hand the entity to the research agent, or write
// it down as a wish. Neither claims a route exists, because no route data is
// local, and neither unlocks anything.
function renderGaps(aircraftView) {
  const root = byId('hangar-gaps');
  if (!root) return;
  // An archive with no leg has no gap worth naming: every entity in the
  // denominator would be a gap, and a wall of 未飞 says nothing about the
  // traveller. The strip starts to mean something only once a leg exists.
  const empty = !(window.aerionState?.()?.flights || []).length;
  const rows = empty
    ? []
    : [
        ...aircraftView.pending.map(row => ({ kind: 'aircraft', row })),
        ...aircraftView.missing.map(row => ({ kind: 'aircraft', row })),
      ].slice(0, 6);
  // A re-render that changes nothing must not drop the focus of the control the
  // traveller just pressed.
  const signature = (empty ? 'empty|' : '') + rows.map(({ kind, row }) => kind + row.code + row.state).join('|');
  if (root.dataset.signature === signature) return;
  root.dataset.signature = signature;
  root.replaceChildren(node('p', '缺口 · 交给探索 Agent', 'eyebrow'));
  if (empty) {
    root.append(
      node('p', '还没有航段，缺口清单在第一段飞行之后才会出现。下面的机库可以先看。', 'muted'),
      button('记录第一段飞行', () => {
        location.hash = '#/add';
      }),
    );
    return;
  }
  if (!rows.length) {
    root.append(node('p', '机库范围没有缺口：已确认航段覆盖了每一个计入完成度的实体。', 'muted'));
    return;
  }
  const list = node('ul', undefined, 'gap-list');
  for (const { kind, row } of rows) {
    const name = row.name || row.code;
    const meta = kind === 'aircraft' ? [row.manufacturer, row.family].filter(Boolean).join(' · ') : row.country || '';
    const item = node('li');
    const head = node('p', undefined, 'gap-head');
    head.append(
      node('span', (kind === 'aircraft' ? '机型' : '航司') + ' · ' + row.code, 'gap-code'),
      node('span', STATE_LABELS[row.state] || row.state, 'state state-' + row.state),
    );
    item.append(head, node('p', name, 'gap-name'));
    if (meta && meta !== name) item.append(node('p', meta, 'gap-meta'));
    const tools = node('span', undefined, 'gap-tools');
    tools.append(
      button('交给 Agent 研究', () => prefillResearch({ kind, code: row.code, name })),
      button('加入心愿单', async () => {
        if (await addWish({ kind, code: row.code })) announce('已加入心愿单：' + row.code + ' · 心愿不会解锁任何收藏。');
      }),
    );
    item.append(tools);
    list.append(item);
  }
  root.append(
    list,
    node('p', '根据历史航线探索下一段旅程，出发前请确认最新班次。', 'muted'),
  );
}

// -------------------------------------------------------------- legend

function renderLegend() {
  const root = byId('hangar-legend');
  if (!root || root.childElementCount) return;
  root.replaceChildren(
    ...Object.entries(STATE_LABELS).map(([state, label]) => {
      const item = node('li');
      item.append(node('span', label, 'state state-' + state), node('small', LEGEND_HINTS[state] || ''));
      return item;
    }),
  );
}

// ------------------------------------------------------------------ stage

// The stage shows one exhibit at scale. The shelf under it is the traveller's
// own collection — the types a confirmed or a pending leg has touched — so the
// stage never borrows an exhibit the archive does not contain, and an empty
// archive gets an empty stage.

function stagePlate(kind, row, lit = true) {
  const asset = assetFor(kind, row.code);
  const holder = node('div', undefined, 'stage-plate');
  holder.dataset.kind = kind;
  holder.dataset.asset = asset.state;
  holder.dataset.tone = asset.tone;
  // Same predicate as every other plate: the picture is filtered, the words
  // printed beside it are not.
  holder.dataset.lit = String(lit);
  if (asset.state === 'ready') {
    const image = plateImage(asset);
    image.className = 'stage-image';
    // The stage is the first thing on the page: it must not wait for a lazy
    // image to arrive.
    image.loading = 'eager';
    const raster = asset.src.endsWith('.png') && asset.width > 0 && asset.height > 0;
    if (raster) {
      // A raster is shown at its own pixels. Enlarging a 474 px file to fill an
      // 800 px stage is exactly what makes the artwork look cheap, so the
      // stage says how many pixels it has instead of pretending.
      image.style.maxWidth = asset.width + 'px';
      image.style.maxHeight = asset.height + 'px';
    } else {
      image.style.width = '100%';
    }
    const mount = node('div', undefined, 'stage-mount');
    mount.dataset.tone = asset.tone;
    mount.append(image);
    holder.append(mount);
    const credit = [asset.attribution, raster ? asset.width + ' × ' + asset.height + ' px 素材，原尺寸显示' : ''].filter(Boolean).join(' · ');
    if (credit) holder.append(node('p', credit, 'stage-credit'));
    return holder;
  }
  // A designed plate, not a silhouette: the missing artwork is stated in words,
  // and the entity stays named, counted and collectable without it.

  const frame = node('div', undefined, 'stage-missing');
  frame.append(
    node('p', row.code, 'stage-missing-code'),
    node('p', '素材待补', 'stage-missing-note'),
    node('p', asset.reason || ASSET_REASONS.missing, 'stage-missing-reason'),
    node('p', row.state === 'excluded' ? '没有图片不影响收藏：已确认的航段照样点亮这个型号，它只是不计入完成度。' : '没有图片不影响收藏：这个型号仍然计入完成度。', 'stage-missing-fact'),
  );
  holder.append(frame);
  return holder;
}

function stageFigure(row) {
  const figure = node('figure', undefined, 'stage-figure');
  const state = shownState(row);
  const lit = isLit(state);
  figure.dataset.state = state;
  figure.dataset.lit = String(lit);
  const caption = node('figcaption', undefined, 'stage-caption');
  const title = node('h3', row.code, 'stage-code');
  title.id = 'hangar-stage-title';
  const facts = node('dl', undefined, 'stage-facts');
  const fact = (term, value) => {
    if (value) facts.append(node('dt', term), node('dd', value));
  };
  fact('名称', row.name && row.name !== row.code ? row.name : '');
  fact('制造商', row.manufacturer);
  fact('家族', row.family);
  fact('构型', [row.widebody ? '宽体' : '窄体', row.engines ? row.engines + ' 发' : ''].filter(Boolean).join(' · '));
  fact('我的航段', exhibitState(row));
  caption.append(
    node('p', '展台 · AIRCRAFT', 'eyebrow'),
    title,
    node('span', STATE_LABELS[state] || state, 'state state-' + state),
    facts,
    link('查看详情', '#/detail/aircraft/' + encodeURIComponent(row.code), 'arrow-right'),
  );
  figure.append(stagePlate('aircraft', row, lit), caption);
  return figure;
}

function stageShelf(shelf, current) {
  const wrap = node('div', undefined, 'stage-shelf-wrap');
  const list = node('ol', undefined, 'stage-shelf');
  list.setAttribute('aria-label', '已收藏的机型');
  const shown = shelf.slice(0, 24);
  for (const row of shown) {
    const item = node('li');
    const pick = node('button', undefined, 'stage-pick');
    pick.type = 'button';
    pick.dataset.code = row.code;
    pick.dataset.state = shownState(row);
    pick.dataset.lit = String(isLitRow(row));
    pick.setAttribute('aria-pressed', String(row.code === current.code));
    pick.setAttribute('aria-label', row.code + ' · ' + (STATE_LABELS[shownState(row)] || row.state));
    pick.append(plate('aircraft', row, isLitRow(row)), node('span', row.code, 'stage-pick-code'));
    item.append(pick);
    list.append(item);
  }
  wrap.append(list);
  if (shelf.length > shown.length) {
    wrap.append(node('p', '还有 ' + (shelf.length - shown.length) + ' 个已收藏的型号在机型图鉴中。', 'muted stage-shelf-note'));
  }
  return wrap;
}

function stageEmpty() {
  const box = node('div', undefined, 'stage-empty');
  box.append(

    node('p', '第一架飞机，等你揭幕', 'stage-empty-title'),
    node('p', '填写实际机型并确认已飞，该机型就会出现在这里。', 'muted'),
    link('记录一段飞行', '#/add', 'arrow-right'),
  );
  return box;
}

function renderStage(aircraftView) {
  const host = byId('hangar-stage');
  if (!host) return;
  view.stageView = aircraftView;
  const shelf = aircraftView.states
    .filter(row => shownState(row) === 'flown' || row.state === 'pending')
    .sort(byLegsThenCode);
  const current = shelf.find(row => row.code === view.stage) || shelf[0] || null;
  if (current) view.stage = current.code;
  host.replaceChildren(...(current ? [stageFigure(current), stageShelf(shelf, current)] : [stageEmpty()]));
}

// ------------------------------------------------------------------ strip

function renderStrip(index) {
  const visits = [...index.airline].filter(([, row]) => row.experienced);
  const frequent = visits.sort((a,b) => b[1].experienced - a[1].experienced)[0];
  const recent = visits.filter(([,row]) => row.first).sort((a,b) => b[1].first.localeCompare(a[1].first))[0];
  const plateFor = (title, value, note) => {
    const holder = node('div', undefined, 'hangar-plate');
    holder.append(node('p', title, 'eyebrow'), node('p', value, 'plate-value'), node('p', note, 'muted'));
    return holder;
  };
  const name = code => catalogueAirline(code)?.name || code;
  byId('hangar-strip').replaceChildren(
    plateFor('乘坐过的航司', visits.length + ' 家', '累计乘坐 ' + visits.reduce((n, [,row]) => n + row.experienced, 0) + ' 次'),
    plateFor('最常乘坐', frequent ? name(frequent[0]) : '—', frequent ? frequent[1].experienced + ' 次' : '暂无乘坐记录'),
    plateFor('最近点亮', recent ? name(recent[0]) : '—', recent ? recent[1].first : '记录一次飞行后点亮'),
  );
}

// ------------------------------------------------------------- disclosure

// The one sentence that says what the aircraft figure counts. It is printed
// beside the figure, so the scope is never hidden in another room.
function scopeLine() {
  const status = registryStatus();
  const active = status.aircraft.source === 'pack';
  const window = status.aircraft.window || status.airlines.window;
  const bias = active && window ? WINDOW_BIAS[window.datasetId] : '';
  return [active ? '按扩展目录统计：加入历史航班记录中的机型。' : '按精选目录统计：常见客运机型。', bias, '范围与来源见「统计范围」展厅。']
    .filter(Boolean)
    .join(' ');
}

function renderDisclosure() {
  const status = registryStatus();
  const badge = byId('hangar-registry-badge');
  const line = byId('hangar-registry-status');
  const detail = byId('hangar-registry-detail');
  if (!detail) return;
  const active = status.aircraft.source === 'pack';
  const wanted = registrySource();
  if (badge) badge.textContent = active ? '扩展目录' : '精选目录';

  for (const input of queryAll('input[name=registry-source]')) input.checked = input.value === wanted;

  if (line) {
    if (wanted === 'pack' && !active) line.textContent = '暂时无法加载扩展目录，已切换到精选目录。';
    else if (active) line.textContent = '已加入历史航班记录中的机型。';
    else line.textContent = '当前按精选机型统计收藏进度。';
  }

  const parts = [];
  const freshness = activeFreshness();
  parts.push(node('p', freshness.label + (freshness.curated && freshness.date !== freshness.curated ? ' · 精选目录核对至 ' + freshness.curated : '')));
  parts.push(node('p', '航司图鉴始终展示完整客运航司目录，不受机型范围影响。'));
  const lib = libraryState();
  if (lib.state === 'ready') {
    parts.push(
      node(
        'p',
        '客运库：' +
          lib.counts.aircraft +
          ' 个机型、' +
          lib.counts.airlines +
          ' 家客运航司，另有 ' +
          (lib.counts.excludedAircraft + lib.counts.excludedAirlines) +
          ' 条不收录记录（逐条标注类别、依据与原因）。检索于 ' +
          lib.retrievedAt +
          ' · ' +
          lib.licence +
          '。它是身份层：条目按 Wikidata 编号寻址，代码只作参考，不进入任何完成度。',
      ),
    );
  } else if (lib.state !== 'idle') {
    parts.push(node('p', '客运库暂不可用（' + lib.failure + '）：搜索与图鉴仍按现有目录工作。'));
  }
  const window = status.aircraft.window || status.airlines.window;
  if (active && window) {
    parts.push(
      node(
        'p',
        '观测窗口：' +
          window.datasetId +
          ' ' +
          window.datasetVersion +
          ' · ' +
          window.firstMonth +
          ' 至 ' +
          window.lastMonth +
          '（' +
          window.months +
          ' 个月）· 服务等级 ' +
          window.serviceClass +
          (window.minAverageSeats ? ' · 平均每班不少于 ' + window.minAverageSeats + ' 座' : ''),
      ),
    );
    if (WINDOW_BIAS[window.datasetId]) parts.push(node('p', WINDOW_BIAS[window.datasetId]));
    parts.push(node('p', '没有被这个窗口观测到的实体不等于不存在；它们只是不在这个机库范围内。'));
  }
  const exclusions = [...new Set([...status.aircraft.exclusions])];
  if (exclusions.length) {
    const list = node('ul');
    for (const item of exclusions) list.append(node('li', datasetCopy(item)));
    parts.push(node('h3', '排除规则'), list);
  }
  // One row per source, with the date that source declares. A source that
  // declares none says so; no row prints a version string as if it were a date.
  const seen = new Set();
  const sources = [];
  for (const entry of [status.aircraft, status.airlines]) {
    for (const source of entry.freshness.sources) {
      if (seen.has(source.id)) continue;
      seen.add(source.id);
      sources.push(source);
    }
  }
  if (sources.length) {
    const list = node('ul');
    for (const source of sources) {
      list.append(node('li', source.id + ' · ' + (SOURCE_ROLES[source.role] || source.role || '来源') + ' · ' + (source.date ? '数据截止 ' + source.date : '未标注日期')));
    }
    parts.push(node('h3', '来源'), list);
  }
  detail.replaceChildren(...parts);

  // The way to say that something here is stale or wrong. It is rebuilt only
  // when the data behind it changes, so a note being typed survives a render.
  const holder = byId('data-report');
  if (holder) {
    const signature = freshness.label + '|' + (active ? 'pack' : 'core');
    if (holder.dataset.signature !== signature) {
      holder.dataset.signature = signature;
      import('./report.mjs').then(({ reportBlock }) => {
        if (holder.dataset.signature !== signature) return;
        holder.replaceChildren(reportBlock({ asOf: freshness.date, tier: active ? '扩展目录' : '精选目录' }));
      }).catch(() => { delete holder.dataset.signature; });
    }
  }
}

// ------------------------------------------------------------------ halls

// A hall answers two questions in order: what have I flown, and what is still
// out there. The second list is the whole denominator, drawn unlit under the
// first, so the room shows the collection at a glance; it stays collapsible,
// because a traveller who only wants their own aircraft can fold it away.
const STATE_ORDER = Object.freeze([
  ['flown', '已飞'],
  ['pending', '待确认'],
  ['missing', '未飞'],
]);

const byLegsThenCode = (a, b) => b.legs - a.legs || b.pendingLegs - a.pendingLegs || a.code.localeCompare(b.code);
const byFamilyThenCode = (a, b) =>
  (a.manufacturer || '').localeCompare(b.manufacturer || '') || (a.family || '').localeCompare(b.family || '') || a.code.localeCompare(b.code);

// One pass over the ledger per state, keyed by the flights array itself: a
// lookup that runs twice in one route costs one pass, and a ledger change
// always produces a new array.
let indexCache = { flights: null, index: null };
function flightIndex() {
  const flights = window.aerionState?.()?.flights || [];
  if (indexCache.flights !== flights) indexCache = { flights, index: experienceIndex(flights) };
  return indexCache.index;
}

function folded(summaryText, build, open = true) {
  const details = node('details', undefined, 'hall-more');
  details.open = open;
  details.append(node('summary', summaryText), ...build());
  return details;
}

// A hall search reads the whole registry, not only what the default view shows:
// the code, the name and the fields a traveller would type. Results keep the
// state order, so what was flown is still the first thing in the room.
const HALL_SEARCH_LIMIT = 60;
const SEARCH_ORDER = Object.freeze({ flown: 0, pending: 1, missing: 2, unknown: 3 });

function searchRows(kind, rows, query) {
  const needle = String(query || '').trim().toLowerCase();
  if (!needle) return null;
  const fields = row =>
    kind === 'aircraft'
      ? [row.code, row.name, row.manufacturer, row.family]
      : kind === 'airline'
        ? [row.code, row.name, row.country, row.icao]
        : [row.code, row.name, row.country];
  return rows
    .filter(row => fields(row).filter(Boolean).join(' ').toLowerCase().includes(needle))
    .sort((a, b) => (SEARCH_ORDER[a.state] ?? 4) - (SEARCH_ORDER[b.state] ?? 4) || a.code.localeCompare(b.code));
}

function searchResult(kind, hits, emptyText) {
  const nodes = [node('h4', '搜索结果 · ' + hits.length + ' 项', 'hall-group-title')];
  nodes.push(hits.length ? exhibitGrid(kind, hits.slice(0, HALL_SEARCH_LIMIT)) : emptyNote(emptyText));
  if (hits.length > HALL_SEARCH_LIMIT) nodes.push(node('p', '仅展示前 ' + HALL_SEARCH_LIMIT + ' 项，继续输入以缩小范围。', 'muted'));
  return nodes;
}

function stateGroups(kind, rows) {
  const nodes = [];
  for (const [state, label] of STATE_ORDER) {
    const part = rows.filter(row => row.state === state).sort(byLegsThenCode);
    if (part.length) nodes.push(group(kind, label + ' ' + part.length, '', part));
  }
  return nodes;
}

/** Rows a filter selects, and the rows that stay folded in the default view. */
function splitHall(states, filter) {
  if (filter === 'all') {
    return {
      shown: states.filter(row => row.state === 'flown' || row.state === 'pending'),
      folded: states.filter(row => row.state === 'missing'),
    };
  }
  if (filter === 'unknown') return { shown: [], folded: [] };
  return { shown: filterStates(states, filter).filter(row => row.state !== 'excluded'), folded: [] };
}

function renderAircraftHall(aircraftView = view.aircraftView) {
  const body = byId('aircraft');
  if (!body || !aircraftView) return;
  const filter = view.filter.aircraft;
  const { shown, folded: missing } = splitHall(aircraftView.states, filter);
  const excluded = aircraftView.states.filter(row => row.state === 'excluded');
  const flownOutside = excluded.filter(row => row.legs > 0);
  const uncounted = excluded.filter(row => !(row.legs > 0));
  const unknown = aircraftView.unknown;
  const meta = byId('aircraft-hall-meta');
  if (meta) meta.textContent = hallMeta([...aircraftView.states, ...unknown]) + ' · 计入完成度 ' + aircraftView.completion.denominator;
  renderFilters('aircraft-filters', filter);
  const matches = searchRows('aircraft', [...aircraftView.states, ...unknown], view.query.aircraft);
  if (matches) {
    const nodes = searchResult('aircraft', matches.filter(row => row.state !== 'excluded' || row.legs > 0), '当前分类里没有匹配的机型；分类之外的代码会出现在「未归类」里。');
    const outside = matches.filter(row => row.state === 'excluded' && !(row.legs > 0));
    if (outside.length) nodes.push(listed('不计入完成度', outside, uncountedLine));
    body.replaceChildren(...nodes);
    return;
  }
  const nodes = [];
  if (filter === 'all' && !shown.length && missing.length) {
    nodes.push(emptyNote('还没有已确认的航段；机库范围内的 ' + missing.length + ' 个型号都列在下方「未飞」中。'));
  }
  // The hall groups by collection state, never by artwork: a type without a
  // profile keeps its place in its state group with a typographic plate that
  // says 素材待补, and opens the same detail page.
  nodes.push(...stateGroups('aircraft', shown));
  if (missing.length) {
    // The untouched part of the denominator stays one wall of exhibits, sorted
    // so the variants of a family sit together; the family room is where they
    // are grouped into cases with their coverage.
    nodes.push(folded('未飞 ' + missing.length + ' 个型号', () => [exhibitGrid('aircraft', [...missing].sort(byFamilyThenCode))]));
  }
  if (!shown.length && !missing.length && !unknown.length && !flownOutside.length) nodes.push(emptyNote('没有符合筛选条件的机型。'));
  // Flown and not counted: an exhibit like any other flown type, lit by the
  // confirmed leg, with the reason it stays out of the figure in its caption.
  if (flownOutside.length) nodes.push(group('aircraft', '已飞 · 不计入完成度 ' + flownOutside.length, '', flownOutside));
  if (uncounted.length) nodes.push(listed('不计入完成度', uncounted, uncountedLine));
  if (unknown.length) {
    nodes.push(
      listed('未归类机型', unknown, row =>
        [row.code, row.name && row.name !== row.code ? row.name : '', row.legs ? row.legs + ' 次已飞' : '', row.pendingLegs ? row.pendingLegs + ' 段待确认' : '', datasetCopy(row.reason)]
          .filter(Boolean)
          .join(' · '),
      ),
    );
  }
  if (!nodes.length) nodes.push(emptyNote('这个筛选条件下没有条目。'));
  body.replaceChildren(...nodes);
}

function renderAirportHall() {
  const body = byId('airports');
  if (!body) return;
  const flights = window.aerionState?.()?.flights || [];
  const airports = window.aerionAirports;
  const rows = airportStates(flights, airports);
  const filter = view.filter.airport;
  const meta = byId('airports-hall-meta');
  if (meta) meta.textContent = hallMeta(rows) + ' · 目录共 ' + (airports?.size || 0) + ' 个机场';
  renderFilters('airports-filters', filter);
  const nodes = [];
  const query = view.airportQuery.trim().toLowerCase();
  if (query) {
    const known = new Map(rows.map(row => [row.code, row]));
    const hits = [];
    for (const airport of airports?.values() || []) {
      if (hits.length >= 20) break;
      if (![airport[0], airport[1], airport[4]].join(' ').toLowerCase().includes(query)) continue;
      const row = known.get(airport[0]) || { code: airport[0], name: airport[1], country: airport[4], state: 'missing', legs: 0, pendingLegs: 0 };
      hits.push(row);
    }
    nodes.push(node('h4', '搜索结果 · ' + hits.length + (hits.length === 20 ? '+（仅展示前 20 项）' : ''), 'hall-group-title'));
    nodes.push(hits.length ? exhibitGrid('airport', hits) : emptyNote('目录中没有匹配的机场。'));
  } else {
    nodes.push(...stateGroups('airport', filterStates(rows, filter)));
    if (filter === 'missing') nodes.push(emptyNote('未到访的机场太多，无法列举；请用上方搜索按代码、名称或国家查找。'));
    else if (!nodes.length) nodes.push(emptyNote('这个筛选条件下没有条目。'));
  }
  body.replaceChildren(...nodes);
}

// ------------------------------------------------------------ family tree

// The families of the active registry, each with every variant it lists and
// the state of that variant. It answers a different question from the aircraft
// hall: not "what have I flown" but "how complete is each family". A variant
// outside the denominator stays visible with its own stamp; nothing here is
// added to a denominator, and a family is never shown as complete because a
// variant was dropped.
const VARIANT_ORDER = Object.freeze({ flown: 0, pending: 1, missing: 2, excluded: 3, unknown: 4 });

export function familyCards(states) {
  return groupBy(states, row => (row.manufacturer || '未归类') + ' / ' + (row.family || '未归类')).map(([key, members]) => {
    const [maker, family] = key.split(' / ');
    const included = members.filter(row => row.included !== false);
    const flown = included.filter(row => row.state === 'flown').length;
    const card = node('article', undefined, 'family-card');
    const count = node('p', undefined, 'family-count');
    // The figure and the label are two unbreakable runs: a narrow card must not
    // split 已飞 / 计入, and must not leave the ratio's denominator behind.
    if (included.length) count.append(node('b', String(flown)), node('span', ' / ' + included.length), node('span', ' 已飞 / 计入'));
    else count.append(node('span', '全部 ' + members.length + ' 个型号都不计入完成度'));
    const meter = node('div', undefined, 'coverage-meter');
    meter.setAttribute('aria-hidden', 'true');
    const covered = node('span', undefined, 'coverage-meter-covered');
    covered.style.width = (included.length ? (flown / included.length) * 100 : 0) + '%';
    meter.append(covered);
    const list = node('ul', undefined, 'family-variants');
    const ordered = [...members].sort(
      (a, b) => (VARIANT_ORDER[a.state] ?? 5) - (VARIANT_ORDER[b.state] ?? 5) || b.legs - a.legs || a.code.localeCompare(b.code),
    );
    for (const row of ordered) {
      const item = node('li', undefined, 'family-variant');
      const state = shownState(row);
      item.dataset.state = state;
      const anchor = link(row.code, '#/detail/aircraft/' + encodeURIComponent(row.code));
      anchor.setAttribute('aria-label', row.code + (row.name && row.name !== row.code ? ' · ' + row.name : ''));
      item.append(anchor, node('span', state === 'flown' && row.state === 'excluded' ? '已飞 · 不计入' : STATE_LABELS[state] || state, 'state state-' + state));
      list.append(item);
    }
    card.append(node('p', maker, 'eyebrow'), node('h4', family, 'family-name'), count);
    // A family with nothing in the denominator has no share to draw.
    if (included.length) card.append(meter);
    card.append(list);
    return { card, flown, denominator: included.length, excluded: members.length - included.length };
  });
}

function renderFamilyHall(aircraftView) {
  const body = byId('families');
  if (!body) return;
  const meta = byId('family-hall-meta');
  const families = familyCards(aircraftView.states);
  const flown = families.reduce((sum, family) => sum + family.flown, 0);
  const denominator = families.reduce((sum, family) => sum + family.denominator, 0);
  const excluded = families.reduce((sum, family) => sum + family.excluded, 0);
  if (meta) {
    meta.textContent =
      families.length +
      ' 个家族 · 已飞 ' +
      flown +
      ' / ' +
      denominator +
      ' 个计入完成度的型号' +
      (excluded ? ' · 另有 ' + excluded + ' 个型号不计入完成度' : '');
  }
  if (!families.length) {
    body.replaceChildren(emptyNote('没有任何机型可以按家族展示。'));
    return;
  }
  const grid = node('div', undefined, 'family-grid');
  grid.append(...families.map(family => family.card));
  body.replaceChildren(grid);
}

// -------------------------------------------------------------- catalogue

// The passenger library's own vocabulary, in the room's language. The kind, the
// field the rule read and the reason are printed as the pack states them.
const LIBRARY_KINDS = Object.freeze({ cargo: '货运', private: '私人航空', helicopter: '直升机', freighter: '货机', military: '军用', 'special-purpose': '特种用途', 'not-a-type': '不是机型', 'not-built': '未建造' });
const LIBRARY_VIA = Object.freeze({ name: '名称', description: '描述', designator: '代号', class: '分类', use: '用途', operator: '运营方', alias: '别名', curated: '人工目录' });

function renderCatalogue(aircraftView) {
  const search = byId('catalogue-search');
  const kindSelect = byId('catalogue-kind');
  const root = byId('catalogue-results');
  if (!search || !kindSelect || !root) return;
  const query = search.value.toLowerCase();
  const kind = kindSelect.value;
  const airports = window.aerionAirports;
  let rows;
  if (kind === 'airport') rows = [...(airports?.values() || [])].map(airport => [airport[0], airport[1], airport[4]]);
  // The fourth column is the eyebrow as it is set: the slash stays with the
  // maker, so a long name breaks after the separator instead of before it.
  else if (kind === 'aircraft') {
    rows = activeAircraftRegistry().entities.map(entity => [
      entity.code,
      entity.name,
      entity.manufacturer + ' / ' + entity.family,
      entity.manufacturer + '\u00a0/ ' + entity.family,
    ]);
  } else rows = catalogueAirlines().map(entity => [entity.code, entity.name, [entity.country, entity.icao].filter(Boolean).join(' · ') || '航司']);
  rows = rows.filter(row => row.slice(0, 3).join(' ').toLowerCase().includes(query));
  const states = kind === 'aircraft' ? aircraftView.states : null;
  const airlineStates = kind === 'airline' ? collect(window.aerionState?.()?.flights || [], activeAirlineRegistry(airlineDimension())).states : null;
  const index = flightIndex();
  const summary = byId('catalogue-summary');
  if (summary) summary.textContent = activeFreshness().label;
  const cards = rows.slice(0, 60).map(([code, title, sub, set]) => {
    const article = node('article', undefined, 'entity-card');
    const experience = kind === 'airline' ? airlineExperience(index, code, airlineStates, { brand: airlineDimension() === 'marketing' }) : experienceFor(index, kind, code, states);
    // A name that is only the code would print the code twice.
    const label = title && title !== code ? code + ' · ' + title : code;
    article.append(node('p', set || sub, 'eyebrow'), link(label, '#/detail/' + kind + '/' + encodeURIComponent(code)), node('p', experience.text, 'muted'));
    if (experience.badge && experience.badge !== 'missing') {
      article.append(node('span', EXPERIENCE_LABELS[experience.badge] || '不计入', 'state state-' + experience.badge));
    }
    return article;
  });
  // The passenger library answers for what the product's own catalogues do not
  // carry. A row whose addressing code a catalogue already shows in this result
  // is not repeated: it would be the same entity under a second name.
  const needle = query.trim();
  const hits = [];
  const left = [];
  if (needle && kind !== 'airport' && libraryState().state === 'ready') {
    const shown = new Set(rows.map(row => row[0].toUpperCase()));
    for (const row of searchLibrary(kind, needle, 12)) {
      if (hits.length < 8 && !libraryAddresses(kind, row).some(code => shown.has(code.toUpperCase()))) hits.push(row);
    }
    for (const row of libraryExcluded(kind)) if (left.length < 5 && row.name.toLowerCase().includes(needle)) left.push(row);
  }
  for (const row of hits) {
    const article = node('article', undefined, 'entity-card');
    article.dataset.tier = 'library';
    const sub = kind === 'aircraft' ? row.makers?.join('、') || '客运机型' : [...row.iata, ...row.icao].join(' · ');
    article.append(
      node('p', '客运库 · ' + sub, 'eyebrow'),
      link(libraryLabel(row), '#/detail/' + kind + '/' + row.id),
      node('p', (row.dissolved ? '已停运 ' + row.dissolved + ' · ' : '') + '身份条目 · 不计入完成度', 'muted'),
    );
    cards.push(article);
  }
  // What the rule left out is named here, with the kind, the signal and the
  // reason, so that a search for a cargo airline says why it is not listed.
  for (const row of left) {
    const note = node('p', '未收录：' + row.name + ' · ' + (LIBRARY_KINDS[row.kind] || row.kind) + ' · 依据' + (LIBRARY_VIA[row.via] || row.via) + '「' + row.reason + '」', 'muted');
    note.dataset.tier = 'excluded';
    note.style.gridColumn = '1 / -1';
    cards.push(note);
  }
  root.replaceChildren(...cards);
  const count = byId('catalogue-count');
  if (count) {
    count.textContent =
      rows.length + ' 项' +
      (rows.length > 60 ? ' · 显示前 60 项，可输入关键词缩小范围' : '') +
      (hits.length ? ' · 客运库另 ' + hits.length + ' 项' : '') +
      (left.length ? ' · 不收录 ' + left.length + ' 项' : '');
  }
}

// --------------------------------------------------------------- mark wall

// The wall is the library tier made visible: every airline the product can
// name and show a mark for. It is never a denominator, and a collected
// airline outside the active denominator is shown as collected and not
// counted. The page is bounded: one page of tiles at a time.
const WALL_PAGE = 16;
export const WALL_FILTERS = Object.freeze([
  ['all', '全部'],
  ['flown', '已点亮'],
  ['pending', '待确认'],
  ['missing', '未点亮'],
  ['excluded', '不计入'],
]);

function markTile(row, experience) {
  const article = node('article', undefined, 'mark-tile');
  const lit = isLit(experience.badge);
  const label = WALL_FILTERS.find(([state]) => state === experience.badge)?.[1] || EXPERIENCE_LABELS[experience.badge] || experience.badge;
  article.dataset.state = experience.badge;
  article.dataset.lit = String(lit);
  // The unlock stamp works on the wall as it does in a hall.
  article.dataset.entityKey = 'airline:' + row.code;
  article.dataset.entityState = experience.badge;
  const asset = assetFor('airline', row.code);
  const holder = node('a', undefined, 'mark-plate');
  holder.href = '#/detail/airline/' + encodeURIComponent(row.code);
  holder.setAttribute('aria-label', row.code + ' · ' + row.name + ' · ' + label);
  holder.dataset.asset = asset.state;
  holder.dataset.tone = asset.tone;
  holder.dataset.lit = String(lit);
  if (asset.state === 'ready') {
    holder.append(plateImage(asset));
  } else {
    const mark = node('span', monogram('airline', row).text, 'plate-mark');
    mark.setAttribute('aria-hidden', 'true');
    holder.append(mark);
  }
  const meta = node('p', undefined, 'mark-meta');
  meta.append(node('span', row.code, 'mark-code'), node('span', row.name, 'mark-name'));
  article.append(holder, meta);
  // Every tile carries its state as a word: a grey picture is never the only
  // signal, and a traveller can read the wall without seeing colour at all.
  article.append(node('span', label, 'state state-' + experience.badge));
  if (lit) article.append(node('small', experience.experienced + ' 次' + (experience.first ? ' · 首次乘坐 ' + experience.first : ''), 'mark-note'));
  // Collected but not counted: a library entry the registry does not know, or
  // an entity the registry keeps out of the completion figure. The tile is lit
  // like any other, because a confirmed leg is what lights it.
  if (experience.badge !== 'missing' && !experience.counted) {
    article.append(node('p', experience.reason ? '不计入完成度 · ' + experience.reason : '不在当前机库范围 · 不计入完成度', 'mark-note'));
  }
  // A carrier that ceased operating keeps its tile and its state; the sentence
  // says what happened, so a lit tile is never read as a flight still on sale.
  const lifecycle = lifecycleFor(row.code);
  if (lifecycle) article.append(node('p', lifecycleSentence(lifecycle), 'mark-note'));
  return article;
}

/** Hand a hall search to the wall, which is the room that holds the whole library. */
function selectRoom(id) {
  for (const button of queryAll('.room-index [data-room]')) {
    const active = button.dataset.room === id;
    button.setAttribute('aria-pressed', String(active));
    button.setAttribute('aria-controls', button.dataset.room);
    const room = byId(button.dataset.room);
    if (room) room.hidden = !active;
  }
}

function jumpToWall(query) {
  selectRoom('mark-wall-block');
  view.wall.query = query;
  view.wall.page = 1;
  view.wall.state = 'all';
  const input = byId('mark-wall-search');
  if (input) input.value = query;
  renderMarkWall();
  byId('mark-wall-block')?.scrollIntoView({ block: 'start' });
  input?.focus({ preventScroll: true });
}

/**
 * The order the wall is drawn in. A search is ranked by the catalogue, so the
 * wall keeps that ranking until the traveller asks for another order; `rank`
 * exists only while a query does.
 */
function syncWallSort() {
  const query = view.wall.query.trim();
  if (!query && view.wall.sort === 'rank') view.wall.sort = 'lit';
  else if (query && !view.wall.sortChosen) view.wall.sort = 'rank';
  const select = byId('mark-wall-sort');
  if (!select) return;
  const rank = select.querySelector('option[value=rank]');
  if (rank) rank.disabled = !query;
  if (select.value !== view.wall.sort) select.value = view.wall.sort;
}

export function renderMarkWall() {
  const root = byId('mark-wall');
  if (!root) return;
  const count = byId('mark-wall-count');
  const prev = byId('mark-wall-prev');
  const next = byId('mark-wall-next');
  const status = catalogueState();
  const ready = status.state === 'ready';
  const flights = window.aerionState?.()?.flights || [];
  const query = view.wall.query.trim();
  syncWallSort();
  const index = flightIndex();
  const brand = airlineDimension() === 'marketing';
  const registry = activeAirlineRegistry(airlineDimension());
  const states = collect(flights, registry).states;
  const rows = ready ? (query ? searchCatalogue(query, catalogueAirlines().length) : [...catalogueAirlines()]) : [];
  // Nothing the product knows may disappear because a mark is missing: an
  // airline the registry counts, and every code the ledger carries — flown,
  // booked or still pending — joins the catalogue rows. A code only the ledger
  // knows keeps its own name and stays explicit as unknown to the registry.
  const known = new Set(rows.map(row => row.code));
  const extra = [];
  for (const state of states) {
    if (known.has(state.code) || state.state === 'excluded') continue;
    known.add(state.code);
    extra.push({ code: state.code, name: state.name });
  }
  for (const [code, hit] of index.airline) {
    if (known.has(code) || !(hit.experienced || hit.booked || hit.pending)) continue;
    known.add(code);
    extra.push({ code, name: registry.airline(code)?.name || code });
  }
  const needle = query.toLowerCase();
  for (const row of extra) if (!query || (row.code + ' ' + row.name).toLowerCase().includes(needle)) rows.push(row);
  const { tiles, tally } = selectWall(rows, index, states, { state: view.wall.state, sort: view.wall.sort, brand });
  const progress = byId('wall-progress');
  if (progress) {
    progress.replaceChildren(
      node('strong', (query ? '搜索结果中' : '') + '已点亮 ' + tally.flown + ' 家航司'),
      node('span', brand ? '按营销品牌统计' : '按实际承运人统计'),
    );
  }
  const pages = Math.max(1, Math.ceil(tiles.length / WALL_PAGE));
  const page = Math.min(Math.max(1, view.wall.page), pages);
  view.wall.page = page;
  root.replaceChildren(...tiles.slice((page - 1) * WALL_PAGE, page * WALL_PAGE).map(({ row, experience }) => markTile(row, experience)));
  // The catalogue is the library tier, not the wall itself: while it is missing
  // or unreadable the wall still shows every airline the registry and the
  // ledger know, and says why the rest is absent.
  if (!ready) {
    root.prepend(
      emptyNote(
        status.state === 'missing'
          ? '没有本地素材目录；这里先显示机库范围内的航司。'
          : status.state === 'error'
            ? '素材目录暂时无法读取；这里先显示机库范围内的航司。'
            : '正在加载航司目录…',
      ),
    );
    if (status.state !== 'idle') {
      root.append(
        button('重新加载', async () => {
          await loadCatalogue(undefined, { force: true });
          renderHangar();
        }),
      );
    }
  }
  renderFilters('mark-wall-filters', view.wall.state, WALL_FILTERS.map(([value, text]) => [value, text, tally[value]]));
  const start = (page - 1) * WALL_PAGE;
  if (count) count.textContent = tiles.length ? (start + 1) + '–' + Math.min(start + WALL_PAGE, tiles.length) + ' / ' + tiles.length + ' 家' : '没有匹配的航司';
  const source = byId('wall-source');
  if (source) {
    const keptOut = status.exclusions?.count;
    source.textContent = [status.generated ? '目录更新于 ' + status.generated : '', keptOut ? '纯货运承运人与非航司运营人不收录（' + keptOut + ' 家）' : '']
      .filter(Boolean)
      .join(' · ');
  }
  const picker = byId('mark-wall-page');
  const pager = byId('mark-wall-pages');
  if (pager) pager.hidden = pages <= 1;
  if (picker && picker.options.length !== pages) {
    picker.replaceChildren(...Array.from({ length: pages }, (_, i) => new Option('第 ' + (i + 1) + ' / ' + pages + ' 页', String(i + 1))));
  }
  if (picker) picker.value = String(page);
  if (!tiles.length && ready) {
    const clear = button('查看全部航司', () => jumpToWall(''));
    root.append(clear);
  }
  if (prev) prev.disabled = page <= 1;
  if (next) next.disabled = page >= pages;
}

// ------------------------------------------------------------------- entry

function ensureSidecars() {
  if (!view.assetsRequested) {
    view.assetsRequested = true;
    loadAssetManifest().then(() => {
      renderHangar();
    });
  }
  if (!view.catalogueRequested) {
    view.catalogueRequested = true;
    if (catalogueState().state !== 'ready') loadCatalogue().then(() => renderHangar());
  }
  if (!view.libraryRequested) {
    view.libraryRequested = true;
    if (libraryState().state === 'idle') loadLibrary().then(() => renderHangar());
  }

}

export function renderHangar() {
  const flights = window.aerionState?.()?.flights || [];
  const aircraftView = collect(flights, activeAircraftRegistry());
  view.aircraftView = aircraftView;
  const {flown, denominator} = aircraftView.completion;
  const summary = byId('collection-summary');
  if (summary) summary.textContent = activeFreshness().label + ' · 机型 ' + flown + ' / ' + denominator;
  // The figure above is only as good as its scope, so the scope sentence sits
  // beside it instead of only in the room that explains it.
  const scope = byId('collection-scope');
  if (scope) scope.textContent = scopeLine();
  const index = flightIndex();
  const brand = airlineDimension() === 'marketing';
  const totals = byId('hangar-counts');
  if (totals) {
    totals.replaceChildren();
    for (const [kind, label] of [['aircraft','机型'], ['airline','航司'], ['airport','机场']]) {
      const total = [...index[kind].values()].filter(row => row.experienced || (brand && kind === 'airline' && row.booked)).length;
      const stat = node('span', label);
      stat.prepend(node('b', String(total).padStart(2, '0')));
      totals.append(stat);
    }
  }
  renderStage(aircraftView);
  renderStrip(index);
  renderLegend();
  renderGaps(aircraftView);
  renderDisclosure();
  renderAircraftHall(aircraftView);
  renderAirportHall();
  renderFamilyHall(aircraftView);
  renderCatalogue(aircraftView);
  renderMarkWall();
  stampUnlocks(document);
  ensureSidecars();
}

export function mountHangar() {
  const stage = byId('hangar-stage');
  if (stage) {
    stage.onclick = event => {
      const pick = event.target.closest('.stage-pick');
      if (!pick || !view.stageView) return;
      view.stage = pick.dataset.code;
      renderStage(view.stageView);
    };
  }
  const search = byId('catalogue-search');
  const kind = byId('catalogue-kind');
  if (search) search.oninput = renderHangar;
  if (kind) kind.onchange = renderHangar;
  const airportSearch = byId('airport-hall-search');
  if (airportSearch) {
    airportSearch.oninput = () => {
      view.airportQuery = airportSearch.value;
      renderAirportHall();
    };
  }
  const aircraftSearch = byId('aircraft-hall-search');
  if (aircraftSearch) {
    aircraftSearch.oninput = () => {
      view.query.aircraft = aircraftSearch.value;
      renderAircraftHall();
    };
  }
  const wallSearch = byId('mark-wall-search');
  if (wallSearch) {
    wallSearch.oninput = () => {
      view.wall.query = wallSearch.value;
      view.wall.page = 1;
      renderMarkWall();
    };
  }
  const wallFilters = byId('mark-wall-filters');
  if (wallFilters) {
    wallFilters.addEventListener('click', event => {
      const chip = event.target.closest('[data-filter]');
      if (!chip) return;
      view.wall.state = chip.dataset.filter;
      view.wall.page = 1;
      renderMarkWall();
    });
  }
  const wallSort = byId('mark-wall-sort');
  if (wallSort) {
    wallSort.onchange = () => {
      view.wall.sort = wallSort.value;
      view.wall.sortChosen = true;
      view.wall.page = 1;
      renderMarkWall();
    };
  }
  const dimension = byId('hangar-dimension');
  if (dimension) {
    dimension.value = airlineDimension();
    dimension.onchange = () => {
      view.dimension = dimension.value === 'marketing' ? 'marketing' : 'operating';
      view.wall.page = 1;
      renderHangar();
    };
  }
  const goToPage = page => {
    view.wall.page = page;
    renderMarkWall();
    byId('mark-wall')?.focus({ preventScroll: true });
    byId('mark-wall-block')?.scrollIntoView({ block: 'start' });
  };
  const pagePicker = byId('mark-wall-page');
  if (pagePicker) pagePicker.onchange = event => goToPage(Number(event.target.value));
  const pagePrev = byId('mark-wall-prev');
  if (pagePrev) pagePrev.onclick = () => goToPage(view.wall.page - 1);
  const pageNext = byId('mark-wall-next');
  if (pageNext) pageNext.onclick = () => goToPage(view.wall.page + 1);
  const halls = { 'aircraft-filters': 'aircraft', 'airports-filters': 'airport' };
  for (const [id, hall] of Object.entries(halls)) {
    byId(id)?.addEventListener('click', event => {
      const chip = event.target.closest('[data-filter]');
      if (!chip) return;
      view.filter[hall] = chip.dataset.filter;
      renderHangar();
    });
  }
  selectRoom('aircraft-hall');
  for (const button of queryAll('.room-index [data-room]')) {
    button.onclick = () => selectRoom(button.dataset.room);
  }
  for (const input of queryAll('input[name=registry-source]')) {
    input.onchange = async () => {
      if (!input.checked) return;
      const line = byId('hangar-registry-status');
      if (line) line.textContent = input.value === 'pack' ? '正在载入扩展目录…' : '正在切换到精选目录…';
      const status = await applyRegistrySource(input.value);
      window.aerionRender?.();
      renderHangar();
      const badge = byId('hangar-registry-badge');
      if (badge) badge.textContent = status.aircraft.source === 'pack' ? '扩展目录' : '精选目录';
    };
  }
}
