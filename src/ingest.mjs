// The ingestion pipeline: raw artefact → privacy filter → format detection →
// structured flight drafts → entity resolution → de-duplication → a proposal
// the traveller approves. Nothing in this module writes a leg and no draft
// ever lights a collection: the change-set engine is the only writer, and it
// writes what the traveller approves.
//
// The parser is deterministic and needs no model and no network. Every field
// it extracts carries the span it was read from, so a proposal can always be
// traced back to the words that produced it; a field it cannot read with
// certainty stays a candidate the traveller chooses, never a silent guess.
import { changeSetKey, planChanges, proposeChangeSet } from './changes.mjs';
import { LIMITS, flightKey, normalizeDraft } from './schema.mjs';
import { isConfirmed } from './domain/semantics.mjs';
import { sha256Hex } from './profile-schema.mjs';

export const INGEST_LIMITS = Object.freeze({ text: 20000, segment: 2000, spans: 40, candidates: 10 });

export class IngestError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'IngestError';
    this.code = code;
    this.details = details;
  }
}

const MASK = '\u2022';
const has = (table, code) => (table instanceof Map ? table.has(code) : Object.prototype.hasOwnProperty.call(table || {}, code));

// --- Places -----------------------------------------------------------------
// A place is only ever resolved against the airport table the product already
// ships: a code against the table itself, a name against the bilingual index
// that is filtered by that table. Only a code or the airport's own full name
// resolves on its own. Everything else — a substring, a city prefix, a phrase
// with one word missing — stays a choice the traveller makes, and a token that
// matches more airports than a draft may hold is reported as too many rather
// than filled with noise.
const CJK = /[\u3400-\u9fff]/;

export function buildPlaces(index, airports) {
  const rows = [];
  const byIata = new Map();
  const byIcao = new Map();
  const byName = new Map();
  const byWord = new Map();
  const byZh = new Map();
  const zhChars = new Set();
  const cache = new Map();
  let maxZh = 2;
  let maxEnWords = 1;
  const add = (map, key, code) => {
    if (!key) return;
    const hits = map.get(key) || [];
    if (!hits.includes(code)) hits.push(code);
    map.set(key, hits);
  };
  for (const row of index || []) {
    const [iata, icao, zh, en] = row;
    if (!iata || !has(airports, iata)) continue;
    const name = String(en || '').toLowerCase().trim();
    const entry = { code: iata, icao: icao || '', zh: zh || '', en: name };
    rows.push(entry);
    if (!byIata.has(iata)) byIata.set(iata, entry);
    if (entry.icao && !byIcao.has(entry.icao)) byIcao.set(entry.icao, entry);
    add(byName, name, iata);
    add(byZh, entry.zh, iata);
    for (const word of name.split(/[^a-z]+/).filter(value => value.length >= 3)) add(byWord, word, iata);
    maxEnWords = Math.max(maxEnWords, name.split(/\s+/).filter(Boolean).length);
    if (entry.zh) {
      maxZh = Math.max(maxZh, entry.zh.length);
      for (const char of entry.zh) zhChars.add(char);
    }
  }
  return { rows, byIata, byIcao, byName, byWord, byZh, zhChars, maxZh, maxEnWords, cache, airports };
}

const NONE = Object.freeze({ codes: [], exact: false, count: 0, how: 'none' });
const capped = (codes, cap, how) => ({ codes: codes.slice(0, cap), exact: false, count: codes.length, how });

function rowsWith(places, value) {
  const hits = [];
  for (const row of places.rows) if (row.zh && row.zh.includes(value) && !hits.includes(row.code)) hits.push(row.code);
  return hits;
}

function intersect(places, words) {
  let hits = null;
  for (const word of words) {
    const codes = places.byWord.get(word);
    if (!codes) return [];
    hits = hits ? hits.filter(code => codes.includes(code)) : [...codes];
    if (!hits.length) return [];
  }
  return hits || [];
}

function resolvePlace(places, value, loose) {
  const cap = INGEST_LIMITS.candidates;
  const upper = value.toUpperCase();
  const codes = [];
  if (has(places.airports, upper)) codes.push(upper);
  if (places.byIcao.has(upper) && !codes.includes(places.byIcao.get(upper).code)) codes.push(places.byIcao.get(upper).code);
  if (codes.length) return { codes: codes.slice(0, cap), exact: true, count: codes.length, how: 'code' };

  if (CJK.test(value)) {
    if (value.length < 2) return NONE;
    const exact = places.byZh.get(value);
    if (exact) return { codes: exact.slice(0, cap), exact: true, count: exact.length, how: 'name' };
    // A character no airport name uses cannot be part of one: skip the scan.
    const spelled = token => [...token].every(char => places.zhChars.has(char));
    const partial = spelled(value) ? rowsWith(places, value) : [];
    return partial.length ? capped(partial, cap, 'substring') : NONE;
  }

  const lower = value.toLowerCase();
  if (lower.length < 3) return NONE;
  const exact = places.byName.get(lower);
  if (exact) return { codes: exact.slice(0, cap), exact: true, count: exact.length, how: 'name' };
  const words = lower.split(/[^a-z]+/).filter(word => word.length >= 3);
  if (!words.length) return NONE;
  const all = intersect(places, words);
  if (all.length) return capped(all, cap, 'words');
  if (!loose || words.length < 2) return NONE;
  // One word the index does not carry — an abbreviation, a spelling — still
  // leaves a phrase that names airports: a choice, never a resolution.
  let tooMany = null;
  for (let drop = words.length - 1; drop >= 0; drop--) {
    const hits = intersect(places, words.filter((_, index) => index !== drop));
    if (!hits.length) continue;
    if (hits.length <= cap) return capped(hits, cap, 'words-minus-one');
    tooMany = tooMany || hits;
  }
  return tooMany ? capped(tooMany, cap, 'words-minus-one') : NONE;
}

/**
 * Every airport a token could mean. `exact` is true only when the token is the
 * airport's own code or its own full name, so a partial match stays a choice
 * even when one airport carries the words. `how` says what kind of match
 * produced the list and `count` is how many airports matched in all. With
 * `{loose: false}` a phrase with one unknown word is not offered at all, which
 * is what the privacy filter needs: it must not mistake a name for a place.
 */
export function placeMatch(places, token, options = {}) {
  const value = String(token || '').trim();
  if (!value || !places) return { ...NONE, codes: [] };
  const loose = options.loose !== false;
  const key = (loose ? 'l:' : 's:') + value;
  const hit = places.cache.get(key);
  if (hit) return { ...hit, codes: [...hit.codes] };
  const answer = resolvePlace(places, value, loose);
  places.cache.set(key, answer);
  return { ...answer, codes: [...answer.codes] };
}

// --- Privacy filter ---------------------------------------------------------
// Each rule's sensitive value is the tail of its match, so its offsets are the
// tail too and the label itself is never masked. Redaction is label-driven
// plus the ticket-number shape: it removes what it is told to look for, and
// the preview says how many spans it removed and of what kind. A name is read
// as up to three Latin words or one Chinese run, and it never takes a token
// that is a place, a connector or part of a flight number — masking a fact to
// protect a name would be a worse trade than leaving the name for the traveller
// to remove.
const REDACTION_RULES = [
  {
    kind: 'pnr',
    label: '预订号',
    pattern: /(?:PNR|预订号|订座记录编号|订座编号|订座号|booking\s*(?:reference|code|ref)|confirmation\s*(?:code|number)|record\s*locator)\s*[:#：]?\s*([A-Z0-9]{5,8})(?![A-Z0-9])/gi,
  },
  {
    kind: 'ticket',
    label: '票号',
    pattern: /(?:票号|客票号|机票号|ticket\s*(?:no|number)|e-?ticket)\s*[:#：]?\s*(\d{3}-?\d{10})(?!\d)/gi,
  },
  { kind: 'ticket', label: '票号', pattern: /(\d{3}-\d{10})(?!\d)/g },
  {
    kind: 'ffp',
    label: '常旅客号',
    pattern: /(?:常旅客(?:卡)?号?|会员(?:卡)?号|里程(?:卡)?号|FFP|frequent\s*flyer(?:\s*(?:no|number))?|mileage(?:\s*(?:no|number))?)\s*[:#：]?\s*([A-Z0-9][A-Z0-9-]{5,19})(?![A-Z0-9-])/gi,
  },
];
// Exported so the file-capture parsers recognise the same personal-name labels
// as the pasted-text pipeline: a "pax" field in a pass.json is as personal as
// "passenger name" in pasted text.
export const NAME_LABEL = /(?:旅客姓名|乘客姓名|姓名|旅客|乘客|passenger(?:\s*name)?|pax)\s*[:#：]?\s*/gi;
const NAME_TOKEN = /^[^\d\s,;，；。\n]+/;
export const NAME_LABEL_TOKEN = /^(?:旅客姓名|乘客姓名|姓名|旅客|乘客|passenger|pax|name)$/i;
const CONNECTOR_TOKEN = /^(?:[-–—→~＞>]+|至|到|飞往|前往|飞|to|from|via)$/i;
const LATIN_TOKEN = /^[A-Za-z][A-Za-z'.-]*$/;
// Words that are facts, never part of a name. A Latin name may run to three
// words ("John A. Smith"), and a Chinese line often carries the flight right
// after the name without a space, so the name stops where a fact begins.
const LATIN_FACT_WORDS = new Set([
  'economy', 'business', 'first', 'premium', 'class', 'cabin', 'seat', 'status', 'flown', 'cancelled', 'canceled', 'diverted',
  'scheduled', 'unknown', 'equipment', 'aircraft', 'booking', 'fare', 'registration', 'tail', 'flight', 'operated', 'operating',
  'carrier', 'airline', 'date', 'departure', 'arrival', 'origin', 'destination', 'terminal', 'gate', 'ticket', 'pnr', 'ref',
]);
const CJK_FACT_WORDS = [
  '超级经济舱', '超级经济', '经济舱', '头等舱', '公务舱', '商务舱', '超经', '头等', '公务', '商务', '经济',
  '计划机型', '实际机型', '执飞机型', '飞机型号', '机型', '座位号', '座位', '订座舱位', '子舱位', '舱位代码', '舱位', '客舱',
  '航班号', '航班', '注册号', '机身号', '机号', '状态', '已执飞', '已取消', '已备降', '已计划', '待确认', '已飞', '取消', '备降', '计划', '未知',
  '实际承运', '承运人', '飞往', '前往', '抵达', '到达', '降落', '出发', '始发', '执飞',
];

// Where a fact starts inside a long Chinese token: the earliest suffix that is
// a word the parser needs or a place the index carries. -1 when there is none.
function earliestFact(token, places) {
  for (let at = 0; at + 2 <= token.length; at++) {
    for (let len = Math.min(6, token.length - at); len >= 2; len--) {
      const piece = token.slice(at, at + len);
      if (CJK_FACT_WORDS.includes(piece)) return at;
      if (placeMatch(places, piece, { loose: false }).codes.length) return at;
    }
  }
  return -1;
}

// Whether a token after a name label is a place rather than a name. Only a
// code, an airport's own full name or a Chinese fragment of one counts: an
// English word that happens to appear in airport names ("John", "Smith") is a
// name, and leaving a name unmasked is the one mistake this filter must not
// make.
function isPlaceWord(places, value) {
  const match = placeMatch(places, value, { loose: false });
  if (!match.codes.length) return false;
  if (match.how === 'code' || match.how === 'name') return true;
  return CJK.test(value) && match.count <= INGEST_LIMITS.candidates;
}

function nameSpans(text, places) {
  const found = [];
  const label = new RegExp(NAME_LABEL.source, NAME_LABEL.flags);
  let match;
  while ((match = label.exec(text))) {
    const from = match.index + match[0].length;
    let at = from;
    let end = from;
    let runs = 0;
    for (let step = 0; step < 8 && runs < 3; step++) {
      const token = NAME_TOKEN.exec(text.slice(at));
      if (!token) break;
      const value = token[0];
      if (NAME_LABEL_TOKEN.test(value)) {
        at += value.length;
        const gap = /^\s+/.exec(text.slice(at));
        if (gap) at += gap[0].length;
        continue;
      }
      if (value.length < 2) break;
      if (CONNECTOR_TOKEN.test(value)) break;
      const latin = LATIN_TOKEN.test(value);
      if (latin && LATIN_FACT_WORDS.has(value.toLowerCase().replace(/\.+$/, ''))) break;
      // A place word is never a name on its own; a word after a name already
      // read is a surname even when some airport carries it.
      if (runs === 0 && isPlaceWord(places, value)) break;
      if (runs >= 1 && !latin) break;
      let take = value.length;
      if (/[0-9]/.test(text[at + value.length] || '')) {
        // The token ends inside a flight number: only what precedes the carrier
        // letters can be a name.
        const tail = /[A-Za-z]{2,3}$/.exec(value);
        take = tail ? tail.index : 0;
      } else if (!latin && value.length >= 5) {
        // A Chinese name is two to four characters; a longer run is a name and
        // a fact written together, so the name ends where the fact begins.
        const cut = earliestFact(value, places);
        take = cut >= 2 ? cut : value.length;
      }
      if (take < 2) break;
      end = at + take;
      runs += 1;
      at += value.length;
      const space = /^\s+/.exec(text.slice(at));
      if (!space) break;
      at += space[0].length;
    }
    if (end > from) found.push({ kind: 'name', label: '姓名', start: from, end });
    label.lastIndex = Math.max(label.lastIndex, end);
  }
  return found;
}

/**
 * Mask the personal identifiers a pasted itinerary may carry. Offsets are
 * preserved: the masked text has exactly the length of the input, so a span
 * read from the masked text points at the same place in what was pasted.
 */
export function redactText(raw, options = {}) {
  const text = String(raw ?? '').replace(/\r\n?/g, '\n');
  const found = [...nameSpans(text, options.places)];
  for (const rule of REDACTION_RULES) {
    const pattern = new RegExp(rule.pattern.source, rule.pattern.flags);
    let match;
    while ((match = pattern.exec(text))) {
      const value = match[1];
      if (!value) continue;
      const trimmed = value.replace(/\s+$/, '');
      if (!trimmed) continue;
      const end = match.index + match[0].length;
      found.push({ kind: rule.kind, label: rule.label, start: end - trimmed.length, end });
      if (match[0].length === 0) pattern.lastIndex += 1;
    }
  }
  found.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged = [];
  for (const span of found) {
    const last = merged[merged.length - 1];
    if (last && span.start < last.end) {
      last.end = Math.max(last.end, span.end);
      continue;
    }
    merged.push({ ...span });
  }
  let masked = text;
  for (const span of merged) {
    masked = masked.slice(0, span.start) + MASK.repeat(span.end - span.start) + masked.slice(span.end);
  }
  return { text: masked, redactions: merged, changed: merged.length > 0 };
}

// --- Format detection -------------------------------------------------------
const HEADER_WORDS = new Set([
  'date', 'day', 'flightdate', '日期', 'from', 'origin', 'departure', '出发', 'to', 'destination', 'arrival', '到达',
  'airline', 'carrier', '航司', 'flight', 'flightno', 'flightnumber', '航班', '航班号', 'status', '状态',
]);

/** What a pasted block is: free itinerary text, a CSV export, a JSON document or nothing. */
export function detectFormat(text) {
  const value = String(text ?? '').trim();
  if (!value) return 'empty';
  if (value.startsWith('{') || value.startsWith('[')) {
    try {
      JSON.parse(value);
      return 'json';
    } catch {
      // Not JSON after all; fall through to the text rules.
    }
  }
  const first = value.split('\n').find(line => line.trim()) || '';
  const cells = first.split(/[,\t]/).map(cell => cell.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
  const known = cells.filter(cell => HEADER_WORDS.has(cell.toLowerCase().replace(/[\s_.-]+/g, ''))).length;
  if (cells.length >= 3 && known >= 2) return 'csv';
  return 'text';
}

// --- Dates ------------------------------------------------------------------
const MONTHS = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6,
  jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};

function realDate(year, month, day) {
  if (!(month >= 1 && month <= 12) || !(day >= 1 && day <= 31)) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** Every date in a segment with its offsets. A numeric 01/05/2025 keeps both readings. */
export function findDates(text) {
  const found = [];
  const take = (start, end, value, ambiguous) => {
    if (!value && !ambiguous) return;
    if (found.some(row => start < row.end && end > row.start)) return;
    found.push({ start, end, value: value || null, ...(ambiguous ? { ambiguous } : {}) });
  };
  for (const m of text.matchAll(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/g)) take(m.index, m.index + m[0].length, realDate(+m[1], +m[2], +m[3]));
  for (const m of text.matchAll(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/g)) take(m.index, m.index + m[0].length, realDate(+m[1], +m[2], +m[3]));
  for (const m of text.matchAll(/(\d{4})(\d{2})(\d{2})/g)) {
    const before = text[m.index - 1] || '';
    const after = text[m.index + m[0].length] || '';
    if (/[\d-]/.test(before) || /[\d-]/.test(after)) continue;
    take(m.index, m.index + m[0].length, realDate(+m[1], +m[2], +m[3]));
  }
  for (const m of text.matchAll(/(\d{1,2})\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})/g)) {
    const month = MONTHS[m[2].toLowerCase()];
    if (month) take(m.index, m.index + m[0].length, realDate(+m[3], month, +m[1]));
  }
  for (const m of text.matchAll(/([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})/g)) {
    const month = MONTHS[m[1].toLowerCase()];
    if (month) take(m.index, m.index + m[0].length, realDate(+m[3], month, +m[2]));
  }
  for (const m of text.matchAll(/(\d{1,2})[/.](\d{1,2})[/.](\d{4})/g)) {
    const monthFirst = realDate(+m[3], +m[1], +m[2]);
    const dayFirst = realDate(+m[3], +m[2], +m[1]);
    if (monthFirst && dayFirst && monthFirst !== dayFirst) take(m.index, m.index + m[0].length, null, [monthFirst, dayFirst]);
    else take(m.index, m.index + m[0].length, monthFirst || dayFirst);
  }
  return found.sort((a, b) => a.start - b.start);
}

// --- Times ------------------------------------------------------------------
// A clock time is read only where a time can be written: never glued to a word
// or a number, and never with seconds. The one exception is an ISO instant,
// where a date is followed by T and the clock.
const TIME_TOKEN = /(?<![0-9:.])([0-9]{1,2}):([0-9]{2})(?![0-9:])/g;
// A reading that carries seconds states a clock this archive cannot hold. It
// is reported rather than silently rounded to the minute.
const TIME_SECONDS_TOKEN = /(?<![0-9:.])([0-9]{1,2}):([0-9]{2}):([0-9]{2})(?![0-9:])/g;
const TIME_DEPARTURE_LABEL = /(?:出发|始发|起飞|离港|(?:^|[^A-Za-z])dep(?:arture)?(?:\s*time)?)\s*(?:时间)?\s*[:#：]?\s*$/i;
const TIME_ARRIVAL_LABEL = /(?:到达|抵达|降落|落地|(?:^|[^A-Za-z])arr(?:ival)?(?:\s*time)?)\s*(?:时间)?\s*[:#：]?\s*$/i;
// A clock reading behind one of these labels is a duration or a boarding time,
// never the time the leg departed or landed.
const TIME_OTHER_LABEL = /(?:飞行时间|航程时间|航程|时长|历时|登机时间|登机|(?:^|[^A-Za-z])(?:duration|flight\s*time|elapsed|boarding(?:\s*time)?))\s*(?:时间)?\s*[:#：]?\s*$/i;

/**
 * Every clock time in a segment with its offsets. A time is a local clock
 * reading: `8:30 AM` is 08:30 and `8:30 PM` is 20:30, while a reading that
 * carries a zone offset or an impossible hour is reported as unreadable rather
 * than silently turned into something the traveller never wrote.
 */
export function findTimes(text) {
  const rows = [];
  const skipped = [];
  for (const m of text.matchAll(TIME_SECONDS_TOKEN)) {
    const start = m.index;
    let end = start + m[0].length;
    // A zone offset behind the seconds holds a clock of its own; it belongs to
    // this reading and is never a second time.
    const offset = /^(?:Z|[+-][0-9]{2}:?[0-9]{2})(?![0-9])/.exec(text.slice(end));
    if (offset) end += offset[0].length;
    skipped.push({ start, end, value: null, token: text.slice(start, end), why: 'seconds' });
  }
  for (const m of text.matchAll(TIME_TOKEN)) {
    const start = m.index;
    let end = start + m[0].length;
    const before = text[start - 1] || '';
    if (/[0-9A-Za-z_]/.test(before)) {
      const iso = /^[Tt]$/.test(before) && /[0-9]{4}[-/.][0-9]{1,2}[-/.][0-9]{1,2}$/.test(text.slice(Math.max(0, start - 12), start - 1));
      if (!iso) continue;
    }
    let hour = Number(m[1]);
    if (hour > 23 || Number(m[2]) > 59) continue;
    const offset = /^(?:Z|[+-][0-9]{2}:?[0-9]{2})(?![0-9])/.exec(text.slice(end));
    if (offset) {
      rows.push({ start, end: end + offset[0].length, value: null, token: text.slice(start, end + offset[0].length), why: 'offset' });
      continue;
    }
    const marker = /^[ \t]*(am|pm|a\.m\.|p\.m\.)(?![A-Za-z])/i.exec(text.slice(end));
    if (marker) {
      end += marker[0].length;
      const pm = /^p/i.test(marker[1]);
      if (hour > 12) {
        rows.push({ start, end, value: null, token: text.slice(start, end), why: 'meridiem' });
        continue;
      }
      if (pm && hour < 12) hour += 12;
      if (!pm && hour === 12) hour = 0;
    }
    rows.push({ start, end, value: `${String(hour).padStart(2, '0')}:${m[2]}`, token: text.slice(start, end) });
  }
  // A reading that carries a zone offset holds a clock time of its own
  // ("+08:00"); that clock belongs to the offset and is never a second time.
  const found = [];
  for (const row of rows) {
    if (skipped.some(other => row.start < other.end && row.end > other.start)) continue;
    if (row.value) found.push(row);
    else skipped.push(row);
  }
  return { found, skipped };
}

/**
 * Which role each time plays. A time written right after a date belongs to
 * that date, a time behind a departure or arrival label belongs to that label,
 * and anything else is read in the order it was written — with a warning, so
 * the traveller sees that the parser chose rather than read. Nothing here
 * invents an arrival date: one is proposed only when the text states a second
 * date after the departure date.
 */
function assignTimes(text, dates, rows, options = {}) {
  const warnings = [];
  const slots = { departure: null, arrival: null };
  let arrivalAnchor = null;
  const bare = [];
  const fill = (role, row) => {
    if (slots[role]) {
      warnings.push(`这一段有多个${role === 'departure' ? '出发' : '到达'}时间，只保留第一个（${slots[role].value}）。`);
      return;
    }
    slots[role] = row;
  };
  for (const row of rows) {
    const before = text.slice(Math.max(0, row.start - 16), row.start);
    if (TIME_OTHER_LABEL.test(before)) {
      warnings.push(`时间 ${row.token} 前面写的是时长或登机时间，未提议。`);
      continue;
    }
    if (TIME_DEPARTURE_LABEL.test(before)) {
      fill('departure', row);
      continue;
    }
    if (TIME_ARRIVAL_LABEL.test(before)) {
      fill('arrival', row);
      continue;
    }
    let anchor = null;
    for (const date of dates) {
      if (date.end <= row.start && /^\s*[Tt]?\s*$/.test(text.slice(date.end, row.start))) anchor = date;
    }
    if (!anchor) {
      bare.push(row);
      continue;
    }
    if (dates.indexOf(anchor) === 0) {
      fill('departure', row);
    } else {
      fill('arrival', row);
      if (!arrivalAnchor) arrivalAnchor = anchor;
    }
  }
  for (const row of bare) {
    const role = !slots.departure ? 'departure' : !slots.arrival ? 'arrival' : null;
    if (!role) {
      warnings.push(`这一段还有时间 ${row.token}，只保留前两个。`);
      continue;
    }
    fill(role, row);
    warnings.push(`时间 ${row.token} 旁边没有日期或标签，按${role === 'departure' ? '出发' : '到达'}时间填写：请确认它是时刻而不是时长。`);
  }
  let arrivalDate = null;
  if (arrivalAnchor) {
    const value = arrivalAnchor.value;
    if (!value) {
      warnings.push('第二个日期有多种读法，未提议到达日期。');
    } else if (!options.date || value > options.date) {
      arrivalDate = { value, start: arrivalAnchor.start, end: arrivalAnchor.end, token: text.slice(arrivalAnchor.start, arrivalAnchor.end) };
    } else {
      warnings.push('第二个日期不是出发日之后的日期，未提议到达日期。');
    }
  }
  if (slots.departure && slots.arrival && !arrivalDate && slots.arrival.value < slots.departure.value) {
    warnings.push(`到达时间 ${slots.arrival.value} 早于出发时间 ${slots.departure.value}：如果跨日，请在表单里补充到达日期。`);
  }
  return { departureTime: slots.departure, arrivalTime: slots.arrival, arrivalDate, warnings };
}

// --- Flight numbers and equipment -------------------------------------------
const FLIGHT_TOKEN = /\b([A-Z][A-Z0-9]|[A-Z0-9][A-Z]|[A-Z]{3})\s?-?\s?(\d{1,4}[A-Z]?)(?![-–—]\d)\b/g;
// A single letter followed by three or four digits is an equipment designator
// (A320, B738, C919), never a flight number: no airline code is one letter.
const DESIGNATOR = /^[A-Z]\d{3,4}$/;
const AIRCRAFT_LABEL = /(计划机型|执飞机型|实际机型|机型|飞机型号|planned\s+equipment|actual\s+equipment|equipment|aircraft(?:\s*type)?)\s*[:#：]?\s*([A-Z0-9]{2,4})(?![A-Z0-9-])/gi;

// Exported for the file-import front ends: a flight token scanner that needs
// the same carrier, aircraft and place tables the text pipeline uses.
export function findFlights(text, ctx) {
  const found = [];
  for (const m of text.matchAll(FLIGHT_TOKEN)) {
    const start = m.index;
    const end = m.index + m[0].length;
    const token = (m[1] + m[2]).toUpperCase();
    const carrier = m[1].toUpperCase();
    const shaped = DESIGNATOR.test(token);
    if (ctx.aircraft.has(token) || (shaped && !ctx.carriers.has(carrier))) {
      found.push({ kind: 'aircraft', token, start, end });
      continue;
    }
    // An airport code next to a number is a place, not a carrier.
    if (ctx.places.byIata.has(m[1]) || ctx.places.byIcao.has(m[1])) continue;
    // A designator shape under a real airline code is genuinely ambiguous, so
    // the flight reading is kept and the traveller is told.
    found.push({ kind: 'flight', carrier, number: m[2].toUpperCase(), token, start, end, ambiguous: shaped });
  }
  return found;
}

function findLabelledAircraft(text) {
  const found = [];
  for (const m of text.matchAll(AIRCRAFT_LABEL)) {
    const label = m[1];
    const planned = /计划|planned/i.test(label);
    const actual = /实际|执飞|actual/i.test(label);
    const start = m.index + m[0].length - m[2].length;
    found.push({ code: m[2].toUpperCase(), planned, actual, start, end: start + m[2].length, matchStart: m.index, matchEnd: m.index + m[0].length });
  }
  return found;
}

// --- Cabin, booking class, seat, registration, status -----------------------
const CABIN_WORDS = {
  '头等': 'F', '头等舱': 'F', 'first class': 'F', first: 'F',
  '公务': 'J', '公务舱': 'J', '商务': 'J', '商务舱': 'J', 'business class': 'J', business: 'J',
  '超级经济': 'W', '超级经济舱': 'W', '超经': 'W', 'premium economy': 'W',
  '经济': 'Y', '经济舱': 'Y', 'economy class': 'Y', economy: 'Y',
};
// A cabin is read from a label or from a phrase that can only be a cabin. A
// bare English word is not read on its own: "First" also begins an airport
// name, and a word that belongs to a place must never be taken as a fact.
const CABIN_LABEL = /(?:舱位|舱等|客舱|cabin(?:\s*class)?|class)\s*[:#：]?\s*(?:([FJWY])(?![A-Z0-9])|(头等舱?|公务舱|商务舱|超级经济舱?|超经|经济舱)|(first\s+class|business\s+class|premium\s+economy|economy\s+class|first|business|economy)(?![A-Za-z]))/gi;
const CABIN_BARE = /(头等舱|公务舱|商务舱|超级经济舱|超经|经济舱|first\s+class|business\s+class|premium\s+economy|economy\s+class)/gi;
const BOOKING_CLASS = /(?:订座舱位|子舱位|舱位代码|booking\s*class|fare\s*class)\s*[:#：]?\s*([A-Z0-9]{1,2})(?![A-Z0-9])/gi;
const SEAT = /(?:座位号?|seat(?:\s*no)?)\s*[:#：]?\s*(\d{1,2}[A-K])(?![A-Z0-9])/gi;
const REGISTRATION = /(?:注册号|机号|机身号|registration|reg(?:istration)?|tail(?:\s*no)?)\s*[:#：]?\s*([A-Z0-9][A-Z0-9-]{3,9})(?![A-Z0-9-])/gi;
const STATUS_MAP = {
  '已飞': 'flown', '已执飞': 'flown', flown: 'flown',
  '已取消': 'cancelled', '取消': 'cancelled', cancelled: 'cancelled', canceled: 'cancelled',
  '备降': 'diverted', '已备降': 'diverted', diverted: 'diverted',
  '计划': 'scheduled', '已计划': 'scheduled', scheduled: 'scheduled',
  '待确认': 'unknown', '未知': 'unknown', unknown: 'unknown',
};
// A bare word is read only when it cannot mean anything else: "取消" also
// appears in a cancellation policy and "计划" in a plan, so those two need the
// status label in front of them.
// A label may introduce additional words, but never overrides contradictory
// evidence. Keep the original match offsets for the preview and audit trail.
const STATUS_TOKEN = /(?:(?:状态|\bstatus)\s*[:#：]?\s*(取消|已计划|计划)|(已飞|已执飞|已取消|已备降|备降|待确认|未知|\b(?:flown|cancelled|canceled|diverted|scheduled|unknown)\b))/gi;
// Only inspect nearby text in the same clause. Never infer the opposite
// status from a denial (e.g. "not cancelled" does not prove boarding).
const STATUS_DOUBT = /(?:\b(?:not|never|if|whether|possibly|maybe|unsure|unconfirmed|might|could|would|cannot)\b|n['\u2019]t\b|\bno\s*$|未|不|没有|并非|是否|有无|可能|假如|如果|若|疑似|无法确认)/i;

// A flight can operate without the traveller. A no-show in this same leg
// rules out using the operation as an affirmative passenger status.
const MISSED_FLIGHT = /(?:\bno[- ]show\b|(?:\bnot|\bnever|n['\u2019]t)\s+(?:board(?:ed)?|travel(?:l?ed)?|fly)\b|(?:未能?|没有|没|不曾)(?:登机|乘坐|搭乘|乘机)|误机)/gi;

function statusEvidence(text) {
  const matches = [];
  let uncertain = false;
  for (const match of text.matchAll(STATUS_TOKEN)) {
    const word = match[1] || match[2];
    const end = match.index + match[0].length;
    const start = end - word.length;
    const before = text.slice(Math.max(0, start - 64), start).split(/[,，。;；!\uff01?？\n]/).pop();
    const after = text.slice(end, end + 32);
    if (STATUS_DOUBT.test(before) || /^\s*(?:[?？]|吗|么|与否|不确定|待核实|or\b|uncertain\b|待确认|[:：=]\s*(?:no\b|false\b|否))/i.test(after)) {
      uncertain = true;
    }
    matches.push({ start, end, value: STATUS_MAP[word.toLowerCase()] });
  }
  if (!matches.length) return null;
  // A trailing passenger qualifier may have been removed by name redaction.
  // Keep it masked. Do not try to recover its meaning from the original text.
  const maskedQualifier = text.slice(matches[0].end).match(/^\s*[,，]?\s*passenger\s*[:：]?\s*(\S)/i)?.[1] === MASK;
  const missed = [...text.matchAll(MISSED_FLIGHT)];
  const conflict = matches.some(row => row.value !== matches[0].value);
  return { matches, missed, ambiguous: uncertain || conflict || missed.length > 0 || maskedQualifier };
}

const first = (text, pattern) => {
  const m = pattern.exec(text);
  pattern.lastIndex = 0;
  return m;
};

// --- Places inside a segment ------------------------------------------------
const ROUTE_CONNECTOR = /(?:[-–—→~＞>]+|至|到|飞往|前往|飞|\bto\b)/i;
// Two places are one route when a connector sits between them. The gap may
// also hold what was not read as a place — the tail of a long Chinese name, a
// cabin, a seat — but never a line break, so two lines stay two lines.
const connectorGap = gap => !/\n/.test(gap) && ROUTE_CONNECTOR.test(gap);
const EDGE_WORD = /^(?:to|from|via)$/i;
const FROM_LABEL = /(?:出发|始发|从|depart(?:ure)?|origin|from)\s*[:#：]?\s*$/i;
const TO_LABEL = /(?:到达|抵达|降落|到|arriv(?:al|e)?|destination|to)\s*[:#：]?\s*$/i;
const OPEN_BRACKET = /^\s*[（(\[【]?\s*$/;
const ZH_RUN = /[\u3400-\u9fff·・]{2,64}/g;

function findPlaces(text, ctx, blocked) {
  const found = [];
  const cap = INGEST_LIMITS.candidates;
  const overlaps = (start, end) => blocked.some(row => start < row.end && end > row.start) || found.some(row => start < row.end && end > row.start);
  const push = hit => {
    if (overlaps(hit.start, hit.end)) return false;
    found.push(hit);
    return true;
  };

  for (const m of text.matchAll(/\b[A-Z]{3}\b/g)) {
    const match = placeMatch(ctx.places, m[0]);
    if (match.codes.length) push({ token: m[0], start: m.index, end: m.index + 3, ...match, kind: 'code' });
  }
  for (const m of text.matchAll(/\b[A-Z]{4}\b/g)) {
    const match = placeMatch(ctx.places, m[0]);
    if (match.codes.length) push({ token: m[0], start: m.index, end: m.index + 4, ...match, kind: 'code' });
  }

  // Chinese names have no word boundary, so every substring of a run is tried,
  // longest first. An exact name wins, then the longest token whose matches a
  // draft can hold — so "北京首都国际机场" offers the airports that share
  // "北京首都". What is left of a name after such a token is a fragment
  // ("国际机场") that matches hundreds of airports: it is not a second place,
  // so it is dropped, and only reported when a run holds nothing else.
  for (const m of text.matchAll(ZH_RUN)) {
    const run = m[0];
    let overflow = null;
    let recorded = false;
    for (let at = 0; at + 2 <= run.length; at++) {
      let best = null;
      for (let len = Math.min(ctx.places.maxZh, run.length - at); len >= 2; len--) {
        const token = run.slice(at, at + len);
        const match = placeMatch(ctx.places, token, { loose: false });
        if (!match.codes.length) continue;
        const hit = { token, len, at, ...match };
        if (match.exact || match.count <= cap) {
          best = hit;
          break;
        }
        if (!overflow) overflow = hit;
      }
      if (!best) continue;
      if (push({ token: best.token, start: m.index + at, end: m.index + at + best.len, codes: best.codes, exact: best.exact, count: best.count, how: best.how, kind: 'name' })) {
        recorded = true;
        at += best.len - 1;
      }
    }
    if (!recorded && overflow) {
      push({ token: overflow.token, start: m.index + overflow.at, end: m.index + overflow.at + overflow.len, codes: overflow.codes, exact: false, count: overflow.count, how: overflow.how, kind: 'name' });
    }
  }

  // English names are matched chunk by chunk: a connector word ends a chunk, so
  // a phrase never spans two places. Within a chunk an exact name is tried
  // first, then the longest phrase whose words name one airport.
  for (const line of text.matchAll(/[^\n]+/g)) {
    const words = [];
    const wordRe = /[A-Za-z][A-Za-z'.-]*/g;
    let word;
    while ((word = wordRe.exec(line[0]))) words.push({ text: word[0], start: line.index + word.index, end: line.index + word.index + word[0].length });
    const chunks = [];
    let chunk = [];
    for (const row of words) {
      if (EDGE_WORD.test(row.text)) {
        if (chunk.length) chunks.push(chunk);
        chunk = [];
        continue;
      }
      chunk.push(row);
    }
    if (chunk.length) chunks.push(chunk);
    for (const group of chunks) {
      const covered = new Array(group.length).fill(false);
      const take = (from, to, match) => {
        const hit = { token: group.slice(from, to + 1).map(row => row.text).join(' '), start: group[from].start, end: group[to].end, codes: match.codes, exact: match.exact, count: match.count, how: match.how, kind: 'name' };
        if (!push(hit)) return false;
        for (let k = from; k <= to; k++) covered[k] = true;
        return true;
      };
      const scan = (from, max, resolve) => {
        let fallback = null;
        for (let size = max; size >= 1; size--) {
          const phrase = group.slice(from, from + size).map(row => row.text).join(' ');
          if (phrase.length < 3) continue;
          const match = resolve(phrase);
          if (!match || !match.codes.length) continue;
          const span = { from, to: from + size - 1, match };
          if (match.exact || match.count <= cap) {
            if (take(span.from, span.to, match)) return true;
            continue;
          }
          if (!fallback) fallback = span;
        }
        return fallback ? take(fallback.from, fallback.to, fallback.match) : false;
      };
      for (let i = 0; i < group.length; i++) {
        if (covered[i]) continue;
        const max = Math.min(ctx.places.maxEnWords, group.length - i);
        const exact = phrase => {
          const codes = ctx.places.byName.get(phrase.toLowerCase());
          return codes ? { codes: codes.slice(0, cap), exact: true, count: codes.length, how: 'name' } : null;
        };
        if (scan(i, max, exact)) continue;
        scan(i, max, phrase => placeMatch(ctx.places, phrase));
      }
    }
  }

  found.sort((a, b) => a.start - b.start);
  // "Shanghai (PVG)" is one place, and the code the traveller wrote settles it.
  const merged = [];
  for (const hit of found) {
    const last = merged[merged.length - 1];
    if (last && last.kind === 'name' && hit.kind === 'code' && hit.codes.length === 1 && OPEN_BRACKET.test(text.slice(last.end, hit.start))) {
      merged[merged.length - 1] = { ...last, end: hit.end, token: `${last.token} ${hit.token}`, codes: hit.codes, exact: true, count: hit.codes.length, how: 'code' };
      continue;
    }
    merged.push(hit);
  }
  return merged;
}

// --- Segments ---------------------------------------------------------------
function splitSegments(text) {
  const out = [];
  const push = (from, to) => {
    let a = from;
    let b = to;
    while (a < b && /\s/.test(text[a])) a++;
    while (b > a && /\s/.test(text[b - 1])) b--;
    if (b > a) out.push({ start: a, end: b });
  };
  const boundary = /\n+|[;；]|\s\/\s|\s\|\s/g;
  let at = 0;
  let match;
  while ((match = boundary.exec(text))) {
    push(at, match.index);
    at = match.index + match[0].length;
  }
  push(at, text.length);
  return out;
}

// Recompute a segment's problems after its fields change. Exported for the
// file-import front ends, which build segments in this same shape.
export function recompute(segment) {
  const problems = [...segment.blockers];
  const fields = segment.fields;
  const choices = segment.choices;
  if (!fields.date) problems.push(choices.date?.length ? '日期有多种读法，请在预览里选择。' : '没有识别到日期。');
  // When the route itself could not be read, saying which end is missing would
  // only repeat the blocker.
  if (!segment.routeBlocked) {
    if (!fields.from) problems.push(choices.from?.length ? '出发地有多个候选，请在预览里选择。' : '没有识别到出发机场。');
    if (!fields.to) problems.push(choices.to?.length ? '到达地有多个候选，请在预览里选择。' : '没有识别到到达机场。');
  }
  if (fields.from && fields.to && fields.from === fields.to) problems.push('出发与到达是同一个机场。');
  segment.problems = problems;
  segment.status = problems.length ? 'needs_input' : 'ready';
  return segment;
}

// Exported for the file-import front ends, which build their own logical text
// view (calendar lines, pass fields) and reuse the same field extraction.
export function parseSegment(range, ctx) {
  const local = ctx.redacted.slice(range.start, range.end);
  const base = range.start;
  const spans = [];
  const warnings = [];
  const blockers = [];
  const fields = {};
  const hints = {};
  const choices = {};
  const claimed = [];
  const claim = (start, end) => claimed.push({ start, end });
  const addSpan = (field, value, start, end) => {
    const from = base + start;
    const to = base + end;
    spans.push({ field, value: String(value), start: from, end: to, quote: ctx.redacted.slice(from, to).slice(0, 200) });
  };

  // Dates.
  const dates = findDates(local);
  for (const row of dates) claim(row.start, row.end);
  if (dates.length) {
    const date = dates[0];
    if (date.ambiguous) {
      choices.date = date.ambiguous.slice();
      hints.dateHint = date.ambiguous.join(' 或 ');
      addSpan('date', date.ambiguous.join('|'), date.start, date.end);
    } else {
      fields.date = date.value;
      hints.dateHint = date.value;
      addSpan('date', date.value, date.start, date.end);
    }
  }

  // Times. A time is a fact about the leg, like a seat: each one is proposed
  // with the words it was read from, and nothing is written until the traveller
  // approves the proposal.
  const { found: times, skipped: unreadableTimes } = findTimes(local);
  for (const row of [...times, ...unreadableTimes]) claim(row.start, row.end);
  for (const row of unreadableTimes) {
    warnings.push(row.why === 'offset'
      ? `时间 ${row.token} 带着时区偏移，未提议：档案只记录机场当地时间。`
      : row.why === 'seconds'
        ? `时间 ${row.token} 带秒，档案只记录到分钟，未提议。`
        : `时间 ${row.token} 的读法不明，未提议。`);
  }
  const clock = assignTimes(local, dates, times, { date: fields.date });
  for (const warning of clock.warnings) warnings.push(warning);
  for (const [field, row] of [['departureTime', clock.departureTime], ['arrivalTime', clock.arrivalTime], ['arrivalDate', clock.arrivalDate]]) {
    if (!row) continue;
    fields[field] = row.value;
    addSpan(field, row.value, row.start, row.end);
  }
  if (dates.length > 1) {
    warnings.push(fields.arrivalDate
      ? `这一段有多个日期：出发日取第一个，${fields.arrivalDate} 作为到达日期提议。`
      : '这一段有多个日期，提案使用第一个（出发日）。');
  }

  // Flight numbers and equipment. A token that overlaps a time is part of that
  // time, never a flight number read out of it.
  const clocks = [...times, ...unreadableTimes];
  const flights = findFlights(local, ctx).filter(row => !clocks.some(time => row.start < time.end && row.end > time.start));
  const labelled = findLabelledAircraft(local);
  for (const row of labelled) claim(row.matchStart, row.matchEnd);
  for (const row of flights) claim(row.start, row.end);
  const numbers = flights.filter(row => row.kind === 'flight');
  for (const row of numbers) {
    if (row.ambiguous) warnings.push(`${row.token} 既像航班号也像机型：已按航班号解析，请在预览里确认。`);
  }
  if (numbers.length > 1) warnings.push('这一段有多个航班号，提案使用第一个；其余只作为线索保留。');
  if (numbers.length) {
    const marketing = numbers[0];
    const operating = numbers.slice(1).find(row => /实际承运|承运人|执飞|operated\s+by|operating/i.test(local.slice(Math.max(0, row.start - 16), row.start)));
    fields.marketingCarrier = marketing.carrier;
    fields.flightNumber = marketing.number;
    hints.flightNumberHint = marketing.number;
    hints.carrierHints = [marketing.carrier];
    addSpan('marketingCarrier', marketing.carrier, marketing.start, marketing.start + marketing.carrier.length);
    addSpan('flightNumber', marketing.number, marketing.end - marketing.number.length, marketing.end);
    if (!ctx.carriers.has(marketing.carrier)) warnings.push(`航司 ${marketing.carrier} 不在当前目录中：批准后可在图鉴里核对。`);
    if (operating) {
      fields.operatingCarrier = operating.carrier;
      hints.operatingCarrierHints = [operating.carrier];
      addSpan('operatingCarrier', operating.carrier, operating.start, operating.start + operating.carrier.length);
      if (operating.number !== marketing.number) warnings.push(`实际承运的航班号 ${operating.number} 只作为线索保留：档案只记录一个航班号。`);
    } else if (numbers.length > 1) {
      hints.carrierHints = [...new Set([marketing.carrier, ...numbers.slice(1).map(row => row.carrier)])].slice(0, INGEST_LIMITS.candidates);
    }
  }

  // A carrier that ceased operating is a fact the traveller may not have in
  // front of them. A leg dated after the last day it operated under its own
  // name is flagged, never re-judged: the draft keeps every field it read and
  // the fact comes from the caller, so the parser reads no file for it.
  for (const code of new Set([fields.marketingCarrier, fields.operatingCarrier].filter(Boolean))) {
    const ceased = Object.hasOwn(ctx.ceased, code) ? ctx.ceased[code] : null;
    if (ceased?.status === 'ceased' && typeof ceased.date === 'string' && fields.date && fields.date > ceased.date) {
      const into = ceased.into ? `，已并入 ${ceased.intoName || ceased.into}（${ceased.into}）` : '';
      warnings.push(`航司 ${code} 在 ${ceased.date} 之后已停止以本名运营${into}；这一段的日期是 ${fields.date}，请确认日期或承运人。`);
    }
  }

  // Equipment: a labelled code states which of the two facts it is; a bare
  // token only says what the traveller saw, so it stays a hint. Nothing here
  // decides that an equipment code was the aircraft that actually flew.
  const equipment = labelled.filter(row => row.planned || row.actual).map(row => ({ code: row.code, field: row.planned ? 'aircraftPlanned' : 'aircraftActual', start: row.start, end: row.end }));
  for (const row of equipment) {
    if (!fields[row.field]) {
      fields[row.field] = row.code;
      addSpan(row.field, row.code, row.start, row.end);
      if (!ctx.aircraft.has(row.code)) warnings.push(`机型 ${row.code} 不在当前目录中：批准后可在图鉴里核对。`);
    }
    hints.typeHints = [...new Set([...(hints.typeHints || []), row.code])].slice(0, INGEST_LIMITS.candidates);
  }
  const hintsOnly = [...labelled.filter(row => !row.planned && !row.actual).map(row => row.code), ...flights.filter(row => row.kind === 'aircraft').map(row => row.token)];
  if (hintsOnly.length) {
    hints.typeHints = [...new Set([...(hints.typeHints || []), ...hintsOnly])].slice(0, INGEST_LIMITS.candidates);
    warnings.push(`机型 ${[...new Set(hintsOnly)].join('、')} 只作为线索保留：请在提案里确认后再写入。`);
  }

  // Cabin and booking class. The span quotes the word that was read, not the
  // label in front of it.
  const cabinMatch = first(local, CABIN_LABEL) || first(local, CABIN_BARE);
  if (cabinMatch) {
    const word = cabinMatch[1] || cabinMatch[2] || cabinMatch[3];
    const cabin = CABIN_WORDS[word.toLowerCase().replace(/\s+/g, ' ')] || (cabinMatch[1] ? cabinMatch[1].toUpperCase() : null);
    if (cabin) {
      const start = cabinMatch.index + cabinMatch[0].length - word.length;
      fields.cabin = cabin;
      addSpan('cabin', cabin, start, start + word.length);
      claim(cabinMatch.index, cabinMatch.index + cabinMatch[0].length);
    }
  }
  const booking = first(local, BOOKING_CLASS);
  if (booking) {
    fields.bookingClass = booking[1].toUpperCase();
    addSpan('bookingClass', fields.bookingClass, booking.index + booking[0].length - booking[1].length, booking.index + booking[0].length);
    claim(booking.index, booking.index + booking[0].length);
  }

  // Seat and registration are private fields: they stay in the archive.
  const seat = first(local, SEAT);
  if (seat) {
    fields.seat = seat[1].toUpperCase();
    addSpan('seat', fields.seat, seat.index + seat[0].length - seat[1].length, seat.index + seat[0].length);
    claim(seat.index, seat.index + seat[0].length);
  }
  const registration = first(local, REGISTRATION);
  if (registration) {
    fields.registration = registration[1].toUpperCase();
    addSpan('registration', fields.registration, registration.index + registration[0].length - registration[1].length, registration.index + registration[0].length);
    claim(registration.index, registration.index + registration[0].length);
  }

  // Status: an explicit word, or what the date implies. Never "flown" by
  // inference — an unconfirmed leg must not count.
  const evidence = statusEvidence(local);
  let derivedStatus = false;
  if (evidence) {
    for (const row of evidence.matches) claim(row.start, row.end);
    for (const match of evidence.missed) claim(match.index, match.index + match[0].length);
    if (evidence.ambiguous) {
      fields.proposedStatus = 'unknown';
      warnings.push('航段状态有否定、疑问或冲突，已保留为待确认。请核对实际乘坐情况。');
    } else {
      const { start, end, value } = evidence.matches[0];
      fields.proposedStatus = value;
      addSpan('status', value, start, end);
    }
  } else if (fields.date) {
    fields.proposedStatus = fields.date > ctx.today ? 'scheduled' : 'unknown';
    derivedStatus = true;
  } else {
    fields.proposedStatus = 'unknown';
    derivedStatus = true;
  }

  // Places, after everything that could be mistaken for one is claimed.
  const places = findPlaces(local, ctx, claimed);
  let from = null;
  let to = null;
  const pairs = [];
  for (let i = 0; i + 1 < places.length; i++) {
    if (connectorGap(local.slice(places[i].end, places[i + 1].start))) pairs.push([i, i + 1]);
  }
  let routeBlocked = false;
  if (pairs.length === 1) {
    from = places[pairs[0][0]];
    to = places[pairs[0][1]];
  } else if (pairs.length > 1) {
    blockers.push('识别到多段航线：请拆成一行一段。');
    routeBlocked = true;
  } else {
    for (const place of places) {
      const before = local.slice(Math.max(0, place.start - 12), place.start);
      if (!from && FROM_LABEL.test(before)) from = place;
      else if (!to && TO_LABEL.test(before)) to = place;
    }
    if (!from && !to && places.length === 2) {
      from = places[0];
      to = places[1];
      warnings.push('出发与到达的顺序按文字出现的顺序填写，请确认。');
    }
    if (!from && !to && places.length > 2) {
      blockers.push('识别到多个地点，无法判断出发与到达：请拆成一行一段。');
      routeBlocked = true;
    }
    if (!from && !to && places.length === 1) {
      blockers.push(`只识别到一个地点（${places[0].token}），无法确定航线。`);
      routeBlocked = true;
    }
  }
  const choiceWhy = {};
  for (const [field, place] of [['from', from], ['to', to]]) {
    if (!place) continue;
    if (place.exact && place.codes.length === 1) {
      fields[field] = place.codes[0];
      addSpan(field, place.codes[0], place.start, place.end);
    } else if (place.count > INGEST_LIMITS.candidates) {
      blockers.push(`地点 ${place.token} 匹配到 ${place.count} 个机场，超过草稿能列出的上限：请改用三字码。`);
      addSpan(field, place.token, place.start, place.end);
    } else if (place.codes.length) {
      choices[field] = place.codes.slice();
      hints[field === 'from' ? 'fromCandidates' : 'toCandidates'] = place.codes.slice();
      choiceWhy[field] = place.how;
      addSpan(field, place.token, place.start, place.end);
    } else {
      blockers.push(`地点 ${place.token} 不在机场目录中。`);
      addSpan(field, place.token, place.start, place.end);
    }
  }

  const hasDate = Boolean(fields.date || choices.date);
  const hasPlaces = places.length > 0;
  const detail = Boolean(fields.marketingCarrier || fields.flightNumber || fields.cabin || fields.bookingClass || fields.seat || fields.registration || fields.aircraftActual || fields.aircraftPlanned || fields.operatingCarrier || fields.departureTime || fields.arrivalTime || fields.arrivalDate);
  const facts = hasDate || hasPlaces || detail;
  const segment = {
    start: range.start,
    end: range.end,
    text: ctx.redacted.slice(range.start, range.end),
    fields,
    hints,
    choices,
    choiceWhy,
    spans: spans.slice(0, INGEST_LIMITS.spans),
    warnings,
    blockers,
    problems: [],
    derivedStatus,
    routeBlocked,
    hasDate,
    hasPlaces,
    facts,
    dateOnly: hasDate && !hasPlaces && !detail,
    status: 'needs_input',
  };
  if (spans.length > INGEST_LIMITS.spans) warnings.push(`这一段的出处超过 ${INGEST_LIMITS.spans} 处，只保留前 ${INGEST_LIMITS.spans} 处。`);
  return recompute(segment);
}

/**
 * Parse pasted itinerary text into structured drafts. No model, no network: a
 * segment becomes a draft with the fields that were read, the candidates that
 * were not resolved and the span every field came from.
 *
 * `options.ceased` is what the caller knows about carriers that stopped
 * operating under their own name, keyed by carrier code. It only ever adds a
 * warning to a leg dated after that day.
 */
export function parseItinerary(raw, options = {}) {
  const now = options.now || new Date().toISOString();
  const today = options.today || now.slice(0, 10);
  const places = buildPlaces(options.index, options.airports);
  const { text: redacted, redactions } = redactText(raw, { places });
  if (redacted.length > INGEST_LIMITS.text) {
    throw new IngestError('ingest_too_long', `粘贴的文本超过 ${INGEST_LIMITS.text} 字，请分段粘贴。`, { length: redacted.length });
  }
  const sha = sha256Hex(redacted);
  const artifact = {
    id: 'text-' + sha.slice(0, 32),
    kind: 'text',
    origin: '粘贴的行程文本',
    receivedAt: now,
    contentSha256: sha,
    bytes: new TextEncoder().encode(redacted).length,
    retention: 'device',
  };
  const format = detectFormat(redacted);
  if (format !== 'text') {
    const message = format === 'csv'
      ? '这段内容看起来是 CSV 导出：请用“导入 CSV / JSON”上传文件，粘贴解析只处理行程文字。'
      : format === 'json'
        ? '这段内容看起来是 JSON 文档：请用“导入 CSV / JSON”上传文件，粘贴解析只处理行程文字。'
        : '没有可解析的文字。';
    return { format, artifact, redactions, segments: [], warnings: [message], text: redacted };
  }
  const ctx = {
    redacted,
    today,
    places,
    carriers: codeSet(options.carriers),
    aircraft: codeSet(options.aircraft),
    ceased: options.ceased && typeof options.ceased === 'object' ? options.ceased : {},
  };
  const warnings = [];
  if (!places.rows.length) warnings.push('没有读到机场名称索引：只能按三字码识别机场。');

  // A pasted itinerary is usually one leg per line, but a leg is often spread
  // over several lines: a date on its own, the route below it, the cabin and
  // the seat below that. Lines that carry no date and no place continue the
  // line above; a line that supplies what the one above lacks joins it; and a
  // line of facts that follows no leg at all joins the leg below it. A line
  // with no flight fact in it — a greeting, a name — is never merged: it would
  // only carry its text into a draft.
  const groups = [];
  for (const segment of splitSegments(redacted).map(range => parseSegment(range, ctx))) {
    const prev = groups[groups.length - 1];
    const open = prev && prev.facts;
    const continuation = open && segment.facts && !segment.hasDate && !segment.hasPlaces;
    const complementary = open && segment.facts && ((!segment.hasDate && !prev.hasPlaces) || (!segment.hasPlaces && !prev.hasDate));
    const pending = open && !prev.hasDate && !prev.hasPlaces && segment.hasDate && segment.hasPlaces;
    if (continuation || complementary || pending) {
      prev.end = segment.end;
      prev.lines += 1;
      prev.hasDate = prev.hasDate || segment.hasDate;
      prev.hasPlaces = prev.hasPlaces || segment.hasPlaces;
      continue;
    }
    groups.push({ start: segment.start, end: segment.end, lines: 1, hasDate: segment.hasDate, hasPlaces: segment.hasPlaces, facts: segment.facts, segment });
  }

  const segments = [];
  groups.forEach((group, index) => {
    const segment = group.lines > 1 ? parseSegment({ start: group.start, end: group.end }, ctx) : group.segment;
    if (group.lines > 1) segment.warnings.unshift(`这一段由 ${group.lines} 行合并而成。`);
    if (!segment.facts) {
      warnings.push(`第 ${index + 1} 段没有识别到航班信息，未生成草稿。`);
      return;
    }
    if (segment.dateOnly) {
      warnings.push(`第 ${index + 1} 段只有日期，没有航班信息，未生成草稿。`);
      return;
    }
    if (segment.text.length > INGEST_LIMITS.segment) {
      segment.text = segment.text.slice(0, INGEST_LIMITS.segment);
      segment.warnings.push(`这一段文字超过 ${INGEST_LIMITS.segment} 字，草稿只保留前 ${INGEST_LIMITS.segment} 字。`);
    }
    segment.index = segments.length + 1;
    segments.push(segment);
  });
  return { format, artifact, redactions, segments, warnings, text: redacted };
}

function codeSet(rows) {
  const set = new Set();
  for (const row of rows || []) {
    if (typeof row === 'string') {
      set.add(row.toUpperCase());
      continue;
    }
    for (const value of [row?.code, row?.iata, row?.icao]) if (value) set.add(String(value).toUpperCase());
  }
  return set;
}

/**
 * The traveller picks one candidate for a field the parser would not guess.
 * The span keeps pointing at the words that were written; only the value
 * becomes the chosen code.
 */
export function chooseCandidate(parsed, index, field, value) {
  const segment = parsed?.segments?.[index];
  if (!segment || !Array.isArray(segment.choices[field])) return null;
  const picked = field === 'date' ? String(value || '') : String(value || '').toUpperCase();
  if (!segment.choices[field].includes(picked)) return null;
  segment.fields[field] = picked;
  segment.choices[field] = [picked];
  segment.spans = segment.spans.map(span => (span.field === field ? { ...span, value: picked } : span));
  // An arrival date was proposed against the date as it was read then. A date
  // the traveller now picks can put the arrival before the departure, and a
  // fact that would be refused is withdrawn rather than proposed.
  if (field === 'date' && segment.fields.arrivalDate && !(segment.fields.arrivalDate > picked)) {
    delete segment.fields.arrivalDate;
    segment.spans = segment.spans.filter(span => span.field !== 'arrivalDate');
    segment.warnings.push('到达日期不在出发日之后，已撤回。');
  }
  return recompute(segment);
}

// --- Planning and filing ----------------------------------------------------
const ROW_FIELDS = ['date', 'from', 'to', 'marketingCarrier', 'operatingCarrier', 'flightNumber', 'aircraftPlanned', 'aircraftActual', 'cabin', 'seat', 'registration', 'departureTime', 'arrivalTime', 'arrivalDate'];

/**
 * Plan the drafts against the archive: what would be proposed, what would
 * become a duplicate, a conflict or an invalid row, and the draft records that
 * carry the provenance. Nothing is written.
 */
export function planIngest(state, parsed, options = {}) {
  const now = options.now || new Date().toISOString();
  const airports = options.airports;
  const artifactId = parsed.artifact.id;
  const prefix = parsed.artifact.contentSha256.slice(0, 12);
  const segments = parsed.segments || [];
  const warnings = [...(parsed.warnings || [])];

  // Two rows that describe the same day and the same route, one of them
  // without a flight number, are one leg described twice: the weaker row stays
  // a draft instead of proposing a second leg.
  const groups = new Map();
  segments.forEach((segment, index) => {
    if (segment.status !== 'ready') return;
    const key = [segment.fields.date, segment.fields.from, segment.fields.to].join('|');
    const list = groups.get(key) || [];
    list.push(index);
    groups.set(key, list);
  });
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    const strong = list.filter(index => segments[index].fields.marketingCarrier && segments[index].fields.flightNumber);
    const weak = list.filter(index => !(segments[index].fields.marketingCarrier && segments[index].fields.flightNumber));
    if (!strong.length || !weak.length) continue;
    for (const index of weak) {
      const message = `与第 ${strong[0] + 1} 段是同一天的同一航线，但这行没有航班号：没有提议，请确认后再手动处理。`;
      // Planning twice — after the traveller picks a candidate — must not
      // repeat the blocker.
      if (!segments[index].blockers.includes(message)) segments[index].blockers.push(message);
      recompute(segments[index]);
    }
  }

  const rows = [];
  const rowDraft = new Map();
  const drafts = [];
  segments.forEach((segment, index) => {
    const id = `ingest-${prefix}-${index + 1}`;
    drafts.push(
      normalizeDraft(
        {
          id,
          status: segment.status,
          dateHint: segment.hints.dateHint,
          fromCandidates: segment.hints.fromCandidates,
          toCandidates: segment.hints.toCandidates,
          carrierHints: segment.hints.carrierHints,
          operatingCarrierHints: segment.hints.operatingCarrierHints,
          typeHints: segment.hints.typeHints,
          flightNumberHint: segment.hints.flightNumberHint,
          cabin: segment.fields.cabin,
          bookingClass: segment.fields.bookingClass,
          seat: segment.fields.seat,
          registration: segment.fields.registration,
          proposedStatus: segment.fields.proposedStatus,
          text: segment.text,
          artifactIds: [artifactId],
          provenance: segment.spans.map(span => ({ ...span, artifactId })),
          createdAt: now,
          updatedAt: now,
        },
        { now },
      ),
    );
    for (const warning of segment.warnings) warnings.push(`第 ${index + 1} 段：${warning}`);
    if (segment.status !== 'ready') return;
    const row = {};
    for (const field of ROW_FIELDS) if (segment.fields[field]) row[field] = segment.fields[field];
    if (segment.fields.proposedStatus) row.status = segment.fields.proposedStatus;
    rows.push(row);
    rowDraft.set(rows.length, id);
  });

  const plan = planChanges(state.flights || [], rows, airports, {
    author: 'import',
    source: { kind: 'import', ref: artifactId },
    now,
  });
  const items = plan.items.map(item => ({ ...item, draftId: rowDraft.get(item.row), evidenceIds: [artifactId] }));
  const byId = new Map(plan.flights.map(flight => [flight.id, flight]));
  const pendingUnknown = plan.results
    .filter(entry => entry.outcome === 'added' || entry.outcome === 'updated')
    .map(entry => byId.get(entry.id))
    .filter(flight => flight && flight.status === 'unknown' && !isConfirmed(flight)).length;
  if (pendingUnknown) {
    warnings.push(`有 ${pendingUnknown} 条记录状态为待确认：批准后会写入档案，但不会计入收藏、统计与护照，直到你在飞行档案中确认。`);
  }
  const needsInput = drafts.filter(draft => draft.status === 'needs_input').length;
  if (needsInput) warnings.push(`有 ${needsInput} 条草稿还缺少信息：它们会保存为草稿，不会进入提案。`);
  return {
    artifact: parsed.artifact,
    artifactId,
    format: parsed.format,
    redactions: parsed.redactions || [],
    segments,
    drafts,
    rows,
    items,
    warnings,
    added: plan.added,
    updated: plan.updated,
    duplicates: plan.duplicates,
    conflicts: plan.conflicts,
    invalid: plan.errors,
    results: plan.results,
    pendingUnknown,
    needsInput,
    flights: plan.flights,
  };
}

/**
 * Record the artefact and the drafts, and file the proposal. The same text
 * filed twice files nothing the second time, and text whose legs are already
 * in the archive proposes nothing at all.
 */
export function fileIngest(state, preview, options = {}) {
  const now = options.now || new Date().toISOString();
  const artifacts = state.artifacts || [];
  const known = artifacts.some(artifact => artifact.id === preview.artifactId);
  const withArtifact = known ? artifacts : [...artifacts, { ...preview.artifact, receivedAt: preview.artifact.receivedAt || now }];
  if (withArtifact.length > LIMITS.artifacts) throw new IngestError('archive_limit', '证据记录已达上限，无法再保存新的粘贴文本。');
  const existing = new Map((state.drafts || []).map(draft => [draft.id, draft]));
  const ids = new Set();
  const incoming = preview.drafts.map(draft => {
    ids.add(draft.id);
    const current = existing.get(draft.id);
    // A draft whose leg was already written stays written: re-pasting the
    // same text must not turn a promoted memory back into an open one.
    return current && current.status === 'promoted' ? current : draft;
  });
  const merged = [...(state.drafts || []).filter(draft => !ids.has(draft.id)), ...incoming];
  if (merged.length > LIMITS.drafts) throw new IngestError('archive_limit', '草稿已达上限，请先清理草稿。');
  const base = { ...state, artifacts: withArtifact, drafts: merged };
  const items = preview.items || [];
  if (!items.length) {
    return { state: base, changeSet: null, artifactId: preview.artifactId, outcome: 'nothing_to_propose', duplicate: false, drafts: incoming };
  }
  const filed = proposeChangeSet(
    base,
    {
      author: 'import',
      source: { kind: 'import', ref: preview.artifactId },
      idempotencyKey: changeSetKey('import', { kind: 'import', ref: preview.artifactId }, items),
      items,
      createdAt: now,
      updatedAt: now,
    },
    { now },
  );
  const sets = new Map((filed.state.changeSets || []).map(set => [set.id, set]));
  const drafts = filed.state.drafts.map(draft => {
    if (!ids.has(draft.id)) return draft;
    const current = sets.get(draft.changeSetId);
    if (current && current.status !== 'rejected') return draft;
    return { ...draft, changeSetId: filed.changeSet.id, updatedAt: now };
  });
  return {
    state: { ...filed.state, drafts },
    changeSet: filed.changeSet,
    artifactId: preview.artifactId,
    outcome: filed.duplicate ? 'duplicate' : 'proposed',
    duplicate: filed.duplicate,
    drafts: drafts.filter(draft => ids.has(draft.id)),
  };
}

/**
 * After a proposal is written, mark the drafts it came from and name the leg
 * each one became. A draft that was excluded from the proposal stays as it is.
 */
export function markPromoted(state, changeSetId, options = {}) {
  const set = (state.changeSets || []).find(row => row.id === changeSetId);
  if (!set || set.status !== 'applied') return { state, outcome: 'noop', count: 0 };
  const now = options.now || new Date().toISOString();
  const promoted = new Map();
  for (const item of set.items) {
    if (!item.draftId || (item.status || 'proposed') !== 'proposed') continue;
    const leg = item.legId
      ? (state.flights || []).find(row => row.id === item.legId)
      : (state.flights || []).find(row => flightKey(row) === flightKey(Object.fromEntries(item.changes.map(change => [change.field, change.to]))));
    if (leg) promoted.set(item.draftId, leg.id);
  }
  if (!promoted.size) return { state, outcome: 'noop', count: 0 };
  const drafts = (state.drafts || []).map(draft =>
    promoted.has(draft.id) ? { ...draft, status: 'promoted', promotedFlightId: promoted.get(draft.id), updatedAt: now } : draft,
  );
  return { state: { ...state, drafts }, outcome: 'promoted', count: promoted.size };
}

/** A report of what the parse found. It never carries the pasted text. */
export function ingestReport(preview, meta = {}) {
  const kinds = {};
  for (const row of preview.redactions || []) kinds[row.kind] = (kinds[row.kind] || 0) + 1;
  return {
    kind: 'aerion-ingest-report',
    version: 1,
    at: meta.at || new Date().toISOString(),
    artifactId: preview.artifactId,
    sha256: preview.artifact?.contentSha256 || null,
    redactions: { total: (preview.redactions || []).length, kinds },
    counts: {
      segments: (preview.segments || []).length,
      ready: (preview.drafts || []).filter(draft => draft.status === 'ready').length,
      needsInput: preview.needsInput || 0,
      proposed: (preview.items || []).length,
      added: preview.added,
      updated: preview.updated,
      duplicates: preview.duplicates,
      conflicts: (preview.conflicts || []).length,
      invalid: (preview.invalid || []).length,
    },
    warnings: preview.warnings || [],
    invalid: (preview.invalid || []).slice(0, 200),
    conflicts: (preview.conflicts || []).slice(0, 200),
    conflictsTruncated: (preview.conflicts || []).length > 200,
    sample: (preview.segments || []).slice(0, 5).map(segment => ({
      status: segment.status,
      date: segment.fields.date || null,
      from: segment.fields.from || null,
      to: segment.fields.to || null,
      marketingCarrier: segment.fields.marketingCarrier || null,
      flightNumber: segment.fields.flightNumber || null,
      cabin: segment.fields.cabin || null,
      problems: segment.problems,
    })),
  };
}
