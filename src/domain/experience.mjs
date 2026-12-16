// What the ledger proves about one entity, independent of any registry: how
// many confirmed legs the traveller experienced it on, how many confirmed legs
// only named it as the marketing brand, and how many unconfirmed legs touch
// it. The Hangar walls, the catalogue room and a detail page read this one
// index, so no two surfaces can disagree about whether an entity is lit.
//
// A collection unlocks only from a confirmed leg: `pending` is never lit, and
// a confirmed leg that merely carries a marketing brand is shown as booked and
// never counted as experienced. An entity the registry does not count is still
// something the traveller flew, so it is lit like any other and only the words
// beside the picture say that it stays out of the completion figure. Nothing
// here touches the DOM, the network or storage.
import { datasetCopy } from './copy.mjs';
import { carriersOf, experiencedCarrier, isConfirmed } from './semantics.mjs';

/** The one state that lights an entity up. Everything else is drawn unlit. */
export const isLit = state => state === 'flown';

/**
 * The state a registry row is drawn in. A row the registry keeps out of the
 * completion figure stays `excluded` for counting, and a confirmed leg still
 * lights it: the traveller flew it, and only the caption says it is not
 * counted.
 */
export const shownState = row => (row?.state === 'excluded' && row.legs > 0 ? 'flown' : row?.state || 'unknown');

/** The same predicate for a registry row rather than for a state name. */
export const isLitRow = row => isLit(shownState(row));

/** The wall's vocabulary. A catalogue entry is a library tier, not a counted set. */
export const EXPERIENCE_LABELS = Object.freeze({
  flown: '已体验',
  pending: '待确认',
  missing: '尚未体验',
  excluded: '不计入',
  unknown: '未归类',
});

/** Wall order when the traveller asks for what they have experienced first. */
export const WALL_ORDER = Object.freeze({ flown: 0, pending: 1, missing: 2, excluded: 3, unknown: 4 });

const KINDS = Object.freeze(['aircraft', 'airline', 'airport']);

/**
 * One pass over the ledger, keyed by the codes the traveller actually wrote.
 * A leg counts once per entity, whatever the number of times the code appears
 * on it, and the index is keyed by raw ledger codes on purpose: the registry
 * may fold a reporting code into a carrier, and the library tier has to answer
 * for the code the traveller sees.
 */
export function experienceIndex(flights) {
  const index = { aircraft: new Map(), airline: new Map(), airport: new Map() };
  const entry = (kind, code) => {
    const map = index[kind];
    let row = map.get(code);
    if (!row) {
      row = { experienced: 0, booked: 0, pending: 0 };
      map.set(code, row);
    }
    return row;
  };
  for (const flight of flights) {
    const confirmed = isConfirmed(flight);
    const operator = experiencedCarrier(flight).code;
    const touched = {
      aircraft: flight.aircraftActual ? [flight.aircraftActual] : [],
      airline: carriersOf(flight),
      airport: [flight.from, flight.to].filter(Boolean),
    };
    for (const kind of KINDS) {
      for (const code of new Set(touched[kind])) {
        const row = entry(kind, code);
        if (!confirmed) row.pending++;
        else if (kind === 'airline' && operator !== code) {
          row.booked++;
          if (flight.date && (!row.firstBooked || flight.date < row.firstBooked)) row.firstBooked = flight.date;
        } else {
          row.experienced++;
          if (kind === 'airline' && flight.date && (!row.first || flight.date < row.first)) row.first = flight.date;
        }
      }
    }
  }
  return index;
}

/**
 * The experience of one entity. `states` are the rows of the active registry
 * when the entity is in it; a library entry has none. `counted` says whether
 * the entity is part of the completion figure, and `reason` carries the
 * registry's own sentence when it is not. `first` is the earliest confirmed
 * leg the ledger dates for the entity.
 *
 * `brand` is the marketing-brand dimension of the airline registry: a confirmed
 * leg that only carries the code as its marketing brand is then an experience
 * of the brand. The operating dimension keeps such a leg booked and unlit.
 */
export function experienceFor(index, kind, code, states, { brand = false } = {}) {
  const hit = index[kind]?.get(code) || { experienced: 0, booked: 0, pending: 0 };
  const stateRow = states?.find(state => state.code === code);
  const excluded = stateRow?.state === 'excluded';
  const counted = Boolean(stateRow) && !excluded;
  const reason = excluded ? datasetCopy(stateRow.reason) : '';
  const experienced = hit.experienced + (brand ? hit.booked : 0);
  const booked = brand ? 0 : hit.booked;
  const first = [brand ? hit.firstBooked : '', hit.first].filter(Boolean).sort()[0] || '';
  const parts = [];
  if (experienced) parts.push(experienced + ' 次飞行经历' + (first ? ' · 首次乘坐 ' + first : '') + (brand && hit.booked ? '（其中 ' + hit.booked + ' 段仅作为营销方）' : ''));
  if (booked) parts.push(booked + ' 段仅作为营销方');
  if (hit.pending) parts.push(hit.pending + ' 段待确认');
  if (excluded) parts.push('不计入完成度' + (reason ? '：' + reason : ''));
  else if (experienced && !stateRow) parts.push('不在当前机库范围内');
  const untouched = kind === 'airline' ? '尚未乘坐' : '尚未体验';
  if (!experienced && !booked && !hit.pending) {
    return { text: excluded ? parts.join(' · ') : untouched, badge: excluded ? 'excluded' : stateRow ? stateRow.state : 'missing', counted, reason, experienced: 0, first };
  }
  return {
    text: parts.join(' · '),
    badge: experienced ? 'flown' : hit.pending ? 'pending' : excluded ? 'excluded' : 'missing',
    counted,
    reason,
    experienced,
    first,
  };
}

// The wall and an airline's detail page read the same predicate. The passenger
// catalogue has no completion target of its own: only actual flights decide
// whether a library entry is lit, and the registry rows add nothing but the
// sentence that says where the entry stands in the Hangar's own figure.
export const airlineExperience = (index, code, states, options) => experienceFor(index, 'airline', code, states, options);

/**
 * The mark wall's view of a row set: every row with its experience, the tally
 * the filter chips show, and the order the traveller asked for. The tally is
 * taken before the state filter, so a chip always says how many rows the
 * current search would give it. `rank` keeps the order the caller ranked the
 * rows in — a search result stays in relevance order.
 */
export function selectWall(rows, index, states, { state = 'all', sort = 'code', brand = false } = {}) {
  const tiles = rows.map(row => ({ row, experience: airlineExperience(index, row.code, states, { brand }) }));
  // One chip per state the wall can draw. `excluded` is its own chip: an
  // airline the registry keeps out of the figure is neither flown nor missing.
  const tally = { all: tiles.length, flown: 0, pending: 0, missing: 0, excluded: 0 };
  for (const tile of tiles) if (tile.experience.badge !== 'all' && Object.hasOwn(tally, tile.experience.badge)) tally[tile.experience.badge]++;
  const filtered = state === 'all' ? tiles : tiles.filter(tile => tile.experience.badge === state);
  if (sort === 'rank') return { tiles: filtered, tally };
  const byCode = (a, b) => a.row.code.localeCompare(b.row.code);
  const sorted = [...filtered].sort(
    sort === 'name'
      ? (a, b) => a.row.name.localeCompare(b.row.name) || byCode(a, b)
      : sort === 'lit'
        ? (a, b) => (WALL_ORDER[a.experience.badge] ?? 4) - (WALL_ORDER[b.experience.badge] ?? 4) || byCode(a, b)
        : byCode,
  );
  return { tiles: sorted, tally };
}
