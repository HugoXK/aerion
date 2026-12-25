// File capture front ends: a calendar `.ics` file and an Apple Wallet
// `.pkpass` file become flight drafts through the same pipeline a pasted
// itinerary uses (src/ingest.mjs plan → file). No account, no network, no
// dependency: the ZIP reader is the product's own and DEFLATE uses the
// platform stream. Every extracted field carries a span that points into the
// file the traveller uploaded, so a proposal never rests on nothing.
//
// A field the file does not contain stays absent, never guessed: the segment
// keeps only what the file states, and what it cannot state is a blocker the
// traveller resolves in the preview. Personal fields (passenger name) are
// masked before any text is kept and are never quoted.
import { buildPlaces, redactText, parseSegment, recompute, placeMatch, findFlights, INGEST_LIMITS, NAME_LABEL, NAME_LABEL_TOKEN } from './ingest.mjs';
import { sha256Hex } from './profile-schema.mjs';
import { readZipAuto } from './zip.mjs';

export const FILE_LIMITS = Object.freeze({
  // Same ceiling as the existing file import: a calendar or a pass is a few
  // kilobytes, and a larger upload is refused instead of scanned.
  bytes: 5 * 1024 * 1024,
  text: INGEST_LIMITS.text,
  events: 200,
  zipEntries: 64,
  entryBytes: 2 * 1024 * 1024,
  totalBytes: 5 * 1024 * 1024,
  passJsonBytes: 2 * 1024 * 1024,
});

export class CaptureFileError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'CaptureFileError';
    this.code = code;
    this.details = details;
  }
}

const decoder = new TextDecoder();
const textEncoder = new TextEncoder();

// Static origins, the same contract the pasted-text pipeline uses: the
// uploaded file name is personal data (it can carry the traveller's name) and
// never enters the archive. The digest below covers the redacted text.
const ICS_ORIGIN = '日历文件（.ics，本机解析）';
const PKPASS_ORIGIN = '登机牌 pass 文件（.pkpass，本机解析）';

function bytesOf(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  throw new CaptureFileError('capture_input', 'expected file bytes');
}

function artifactFor(origin, redactedText, now) {
  const sha = sha256Hex(redactedText);
  return {
    id: 'file-' + sha.slice(0, 32),
    kind: 'file',
    origin,
    receivedAt: now,
    contentSha256: sha,
    bytes: textEncoder.encode(redactedText).length,
    retention: 'device',
  };
}

function makeCtx(derived, options) {
  return {
    redacted: derived.text,
    today: options.today,
    places: buildPlaces(options.index, options.airports),
    carriers: codeSet(options.carriers),
    aircraft: codeSet(options.aircraft),
    ceased: options.ceased && typeof options.ceased === 'object' ? options.ceased : {},
  };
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

// ---------------------------------------------------------------------------
// Calendar (.ics)
// ---------------------------------------------------------------------------

// Fold a calendar into logical lines. Each line carries the original offset
// of every character it holds, so a span over the logical view maps back to
// the exact bytes the file contains — folded continuation lines included.
function logicalLines(text) {
  const lines = [];
  let current = null;
  let at = 0;
  const push = index => {
    if (current) lines.push(current);
    current = { text: '', offsets: [], start: index };
  };
  for (let i = 0; i < text.length;) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === '\r' && next === '\n') {
      push(i);
      i += 2;
      // A continuation line starts with a space or a tab.
      if (text[i] === ' ' || text[i] === '\t') i += 1;
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      push(i);
      i += 1;
      if (text[i] === ' ' || text[i] === '\t') i += 1;
      continue;
    }
    if (!current) current = { text: '', offsets: [], start: i };
    current.text += ch;
    current.offsets.push(i);
    i += 1;
  }
  if (current) lines.push(current);
  for (const line of lines) line.end = line.start + line.text.length;
  return lines;
}

// A content line: NAME;PARAM=VALUE:value. The value keeps its escaped text
// (\\n is two characters in the file); callers split it into chunks.
function contentLine(line) {
  const match = /^([A-Za-z0-9-]+)((?:;[^:]*)?):(.*)$/.exec(line.text);
  if (!match) return null;
  return { name: match[1].toUpperCase(), params: match[2] || '', value: match[3], valueAt: match[1].length + match[2].length + 1 };
}

function splitChunks(value) {
  // An escaped newline in a value separates itinerary lines the producer
  // folded into one property. Each chunk keeps its offset in the value.
  const chunks = [];
  let start = 0;
  for (let i = 0; i < value.length; i += 1) {
    if (value[i] === '\\' && value[i + 1] === 'n') {
      if (i > start) chunks.push({ text: value.slice(start, i), at: start });
      i += 1;
      start = i + 1;
    }
  }
  if (start < value.length) chunks.push({ text: value.slice(start), at: start });
  return chunks;
}

function parseIcsDate(value) {
  const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?)?(Z)?$/.exec(value.trim());
  if (!match) return null;
  const date = `${match[1]}-${match[2]}-${match[3]}`;
  return { date, time: match[4] ? `${match[4]}:${match[5]}` : null, seconds: Boolean(match[6]), utc: Boolean(match[7]) };
}

const ICS_STATUS = { CONFIRMED: 'scheduled', CANCELLED: 'cancelled', CANCELED: 'cancelled' };

// Map a span in the derived view back to a span in the uploaded file.
function fileSpan(span, offsets, masked) {
  const at = offsets[span.start];
  const end = offsets[span.end - 1];
  if (!Number.isInteger(at) || !Number.isInteger(end) || at < 0 || end < at) return null;
  return { field: span.field, value: String(span.value).slice(0, 500), start: at, end: end + 1, quote: masked.slice(at, end + 1).slice(0, 200) };
}

export function parseCalendar(name, bytes, options = {}) {
  const now = options.now || new Date().toISOString();
  const data = bytesOf(bytes);
  if (data.length > FILE_LIMITS.bytes) {
    throw new CaptureFileError('capture_too_large', `文件超过 ${FILE_LIMITS.bytes / 1048576} MB 上限。`, { bytes: data.length });
  }
  const raw = decoder.decode(data).replace(/^\uFEFF/, '');
  const { text: masked, redactions } = redactText(raw, { places: buildPlaces(options.index, options.airports) });
  if (masked.length > FILE_LIMITS.text) {
    throw new CaptureFileError('capture_too_long', `日历文本超过 ${FILE_LIMITS.text} 字。`, { length: masked.length });
  }
  const lines = logicalLines(masked);
  const artifact = artifactFor(ICS_ORIGIN, masked, now);
  const warnings = [];
  const segments = [];

  // Group logical lines into VEVENT blocks. A calendar without VEVENT is a
  // calendar with no flight facts: it stays inspectable and proposes nothing.
  const events = [];
  let open = null;
  for (const line of lines) {
    const parsed = contentLine(line);
    if (!parsed) continue;
    if (parsed.name === 'BEGIN' && parsed.value.trim().toUpperCase() === 'VEVENT') open = { begin: line, lines: [] };
    else if (parsed.name === 'END' && parsed.value.trim().toUpperCase() === 'VEVENT') {
      if (open) {
        open.end = line;
        events.push(open);
      }
      open = null;
    } else if (open) open.lines.push({ ...parsed, line });
  }
  if (events.length > FILE_LIMITS.events) {
    throw new CaptureFileError('capture_too_many_events', `日历事件超过 ${FILE_LIMITS.events} 个。`, { events: events.length });
  }
  if (!events.length) warnings.push('日历里没有事件（VEVENT）：没有可提议的航段。');

  for (const event of events) {
    const props = {};
    for (const line of event.lines) props[line.name] = line;

    // Derived view: the exact property texts, in reading order, with one
    // offset per character back into the uploaded file. The pipeline reads
    // this; the traveller reads the same words in the preview.
    const derived = { text: '', offsets: [] };
    const append = (line, valueAt, chunk) => {
      if (derived.text) {
        derived.text += '\n';
        derived.offsets.push(-1);
      }
      for (let i = 0; i < chunk.text.length; i += 1) {
        const origin = line.offsets[valueAt + chunk.at + i];
        derived.text += chunk.text[i];
        derived.offsets.push(Number.isInteger(origin) ? origin : -1);
      }
    };
    const contentProps = ['SUMMARY', 'LOCATION', 'DESCRIPTION'];
    for (const key of contentProps) {
      const prop = props[key];
      if (!prop) continue;
      for (const chunk of splitChunks(prop.value)) append(prop.line, prop.valueAt, chunk);
    }
    const ctx = makeCtx(derived, { ...options, today: options.today || now.slice(0, 10) });
    const segment = parseSegment({ start: 0, end: derived.text.length }, ctx);

    // Spans read from the derived view point into the file: that is the
    // evidence a reviewer checks. A span that straddles an inserted separator
    // is dropped and reported rather than pointed at words that are not there.
    const spans = [];
    for (const span of segment.spans) {
      const mapped = fileSpan(span, derived.offsets, masked);
      if (mapped) spans.push(mapped);
      else warnings.push('一处出处无法定位到文件中的原文，已省略。');
    }
    const manual = [];

    // DTSTART/DTEND are the authoritative date and time. The body text may
    // repeat them; the property wins and the text is kept as a warning so
    // nothing is silently discarded.
    const dtstart = props.DTSTART ? { value: props.DTSTART.value, line: props.DTSTART, parsed: parseIcsDate(props.DTSTART.value) } : null;
    const dtend = props.DTEND ? { value: props.DTEND.value, line: props.DTEND, parsed: parseIcsDate(props.DTEND.value) } : null;
    const propSpan = (field, value, line, from, to) => {
      const at = line.line.offsets[line.valueAt + from];
      const end = line.line.offsets[line.valueAt + to];
      if (!Number.isInteger(at) || !Number.isInteger(end)) return null;
      return { field, value: String(value).slice(0, 500), start: at, end: end + 1, quote: masked.slice(at, end + 1).slice(0, 200) };
    };
    if (dtstart && dtstart.parsed) {
      if (segment.fields.date && segment.fields.date !== dtstart.parsed.date) {
        warnings.push(`正文中的日期 ${segment.fields.date} 与 DTSTART ${dtstart.parsed.date} 不一致：以 DTSTART 为准。`);
      }
      if (segment.choices?.date?.length) {
        warnings.push('正文中的日期有多种读法：以 DTSTART 为准。');
        delete segment.choices.date;
        delete segment.hints.dateHint;
      }
      segment.fields.date = dtstart.parsed.date;
      const width = 8;
      manual.push(propSpan('date', dtstart.parsed.date, dtstart.line, 0, width));
      if (dtstart.parsed.time) {
        if (dtstart.parsed.seconds) warnings.push('DTSTART 带秒：档案只记录到分钟，时间未提议。');
        else {
          if (dtstart.parsed.utc || /TZID=/i.test(dtstart.line.params)) {
            warnings.push('DTSTART 带时区标记：时间按文件字面值提议，请复核机场当地时间。');
          }
          segment.fields.departureTime = dtstart.parsed.time;
          const match = /T(\d{2})(\d{2})/.exec(dtstart.value);
          manual.push(propSpan('departureTime', dtstart.parsed.time, dtstart.line, match.index + 1, match.index + 5));
        }
      }
    }
    if (dtend && dtend.parsed) {
      if (dtend.parsed.date !== segment.fields.date) {
        segment.fields.arrivalDate = dtend.parsed.date;
        manual.push(propSpan('arrivalDate', dtend.parsed.date, dtend.line, 0, 8));
        warnings.push(`到达日期取 DTEND：${dtend.parsed.date}。`);
      }
      if (dtend.parsed.time && !dtend.parsed.seconds) {
        segment.fields.arrivalTime = dtend.parsed.time;
        const match = /T(\d{2})(\d{2})/.exec(dtend.value);
        manual.push(propSpan('arrivalTime', dtend.parsed.time, dtend.line, match.index + 1, match.index + 5));
        if (dtend.parsed.utc || /TZID=/i.test(dtend.line.params)) {
          warnings.push('DTEND 带时区标记：时间按文件字面值提议，请复核机场当地时间。');
        }
      }
    }
    const statusProp = props.STATUS;
    if (statusProp) {
      const key = statusProp.value.trim().toUpperCase();
      const mapped = ICS_STATUS[key];
      if (mapped) {
        segment.fields.proposedStatus = mapped;
        manual.push(propSpan('status', mapped, statusProp, 0, statusProp.value.trim().length));
      } else {
        warnings.push(`事件状态 ${statusProp.value.trim()} 不映射为任何档案状态：状态按日期推为待确认。`);
      }
    }
    if (!statusProp || !ICS_STATUS[statusProp.value.trim().toUpperCase()]) {
      // Same default the text pipeline uses: a future date is scheduled, a
      // past date is unknown — never "flown" by inference.
      segment.fields.proposedStatus = segment.fields.date && segment.fields.date > (options.today || now.slice(0, 10)) ? 'scheduled' : 'unknown';
    }

    segment.spans = [...spans, ...manual.filter(Boolean)].slice(0, INGEST_LIMITS.spans);
    if (spans.length + manual.filter(Boolean).length > INGEST_LIMITS.spans) {
      warnings.push(`这一段的出处超过 ${INGEST_LIMITS.spans} 处，只保留前 ${INGEST_LIMITS.spans} 处。`);
    }
    recompute(segment);
    segment.index = segments.length + 1;
    segments.push(segment);
  }

  return { format: 'ics', artifact, redactions, segments, warnings, text: masked };
}

// ---------------------------------------------------------------------------
// Apple Wallet pass (.pkpass)
// ---------------------------------------------------------------------------

const PASS_FIELD_ORDER = ['headerFields', 'primaryFields', 'secondaryFields', 'auxiliaryFields', 'backFields'];
const CABIN_TOKENS = [
  [/first|头等/i, 'F'],
  [/business|公务|商务/i, 'J'],
  [/premium|超级经济|超经/i, 'W'],
  [/economy|经济/i, 'Y'],
];

// Locate a JSON value in the file text it came from, so a span can quote the
// exact bytes. A value that cannot be located is not proposed: a proposal
// without a traceable origin is a guess.
function locateValue(text, value) {
  const needle = typeof value === 'string' ? JSON.stringify(value).slice(1, -1) : JSON.stringify(value);
  const at = needle ? text.indexOf(needle) : -1;
  if (at < 0) return null;
  return { start: at, end: at + needle.length };
}

// Every occurrence of a JSON value in the file text, not only the first: a
// personal value is masked wherever the file repeats it, under whichever
// label, and one pass can show the same name in several fields.
function locateValueAll(text, value) {
  const needle = typeof value === 'string' ? JSON.stringify(value).slice(1, -1) : JSON.stringify(value);
  const ranges = [];
  if (!needle) return ranges;
  let at = text.indexOf(needle);
  while (at >= 0 && ranges.length < 100) {
    ranges.push({ start: at, end: at + needle.length });
    at = text.indexOf(needle, at + needle.length);
  }
  return ranges;
}

function passSpan(field, value, range, masked) {
  if (!range) return null;
  return { field, value: String(value).slice(0, 500), start: range.start, end: range.end, quote: masked.slice(range.start, range.end).slice(0, 200) };
}

export async function parsePass(name, bytes, options = {}) {
  const now = options.now || new Date().toISOString();
  const data = bytesOf(bytes);
  if (data.length > FILE_LIMITS.bytes) {
    throw new CaptureFileError('capture_too_large', `文件超过 ${FILE_LIMITS.bytes / 1048576} MB 上限。`, { bytes: data.length });
  }
  const entries = await readZipAuto(data, {
    maxEntries: FILE_LIMITS.zipEntries,
    maxEntryBytes: FILE_LIMITS.entryBytes,
    maxTotalBytes: FILE_LIMITS.totalBytes,
  });
  const passEntry = entries.find(entry => entry.name === 'pass.json');
  if (!passEntry) throw new CaptureFileError('capture_pass_missing', 'pass 文件中没有 pass.json。');
  if (passEntry.data.length > FILE_LIMITS.passJsonBytes) {
    throw new CaptureFileError('capture_pass_too_large', 'pass.json 超过大小上限。', { bytes: passEntry.data.length });
  }
  const raw = decoder.decode(passEntry.data).replace(/^\uFEFF/, '');
  if (raw.length > FILE_LIMITS.text) {
    throw new CaptureFileError('capture_too_long', `pass.json 文本超过 ${FILE_LIMITS.text} 字。`, { length: raw.length });
  }
  let pass;
  try {
    pass = JSON.parse(raw);
  } catch {
    throw new CaptureFileError('capture_pass_invalid', 'pass.json 不是有效的 JSON。');
  }
  // The passenger field is masked before anything is kept: a name is personal
  // data, the archive never needs it, and no span ever quotes it. The
  // redaction runs before the boardingPass check so a non-boarding pass is
  // also recorded with the digest of its redacted text.
  const { text: masked, redactions } = redactText(raw, { places: buildPlaces(options.index, options.airports) });
  const warnings = [];
  const segments = [];

  const boarding = pass?.boardingPass;
  if (!boarding || typeof boarding !== 'object') {
    warnings.push('这不是登机牌 pass（没有 boardingPass）：没有可提议的航段。');
    return { format: 'pkpass', artifact: artifactFor(PKPASS_ORIGIN, masked, now), redactions: [], segments, warnings, text: '' };
  }
  if (boarding.transitType && boarding.transitType !== 'Air') {
    warnings.push(`pass 的交通类型是 ${boarding.transitType}，不是 Air：字段按原样读取，请核对。`);
  }

  const fields = [];
  for (const group of PASS_FIELD_ORDER) {
    const rows = Array.isArray(boarding[group]) ? boarding[group] : [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const key = String(row.key ?? '');
      const label = String(row.label ?? '');
      const value = row.value;
      if (value === undefined || value === null) continue;
      fields.push({ key, label, value, range: locateValue(masked, value) });
    }
  }
  // The same personal-name label set the pasted-text pipeline uses
  // (NAME_LABEL / NAME_LABEL_TOKEN, "pax" included), so a passenger name
  // cannot slip through a label the text pipeline would have redacted. The
  // NAME_LABEL copy drops the global flag: a stateless test is safe per field.
  // NAME_LABEL_TOKEN is anchored to whole tokens, so a key or label that only
  // contains "name" as a substring ("firstName", "First Name", "fullName",
  // "travelerName") needs the explicit substring rule as well; without it the
  // name leaks through every *name* field a pass.json may use.
  const nameLabel = new RegExp(NAME_LABEL.source, 'i');
  const isPersonal = field => NAME_LABEL_TOKEN.test(field.key) || NAME_LABEL_TOKEN.test(field.label)
    || nameLabel.test(field.key) || nameLabel.test(field.label)
    || /name/i.test(field.key) || /name/i.test(field.label);
  const personalValues = new Set();
  const privateRedactions = [];
  for (const field of fields) {
    if (!isPersonal(field)) continue;
    // The value of a personal field is masked at every occurrence in the
    // file, not only the first: a pass can repeat a name in several fields.
    for (const range of locateValueAll(masked, field.value)) {
      privateRedactions.push({ kind: 'name', label: '姓名', start: range.start, end: range.end });
    }
    if (typeof field.value === 'string' && field.value.trim()) personalValues.add(field.value);
  }
  // Merge the new mask ranges so the count the traveller sees covers every
  // distinct span, and one mask per region of the file.
  privateRedactions.sort((a, b) => a.start - b.start || b.end - a.end);
  const privateMask = [];
  for (const span of privateRedactions) {
    const last = privateMask[privateMask.length - 1];
    if (last && span.start < last.end) { last.end = Math.max(last.end, span.end); continue; }
    privateMask.push({ start: span.start, end: span.end });
  }
  // A value that equals a personal value is that value wherever the file
  // repeats it, under whichever label: it is still the traveller's name.
  const isKept = field => !isPersonal(field) && !personalValues.has(field.value);
  // Masking replaces characters one-for-one, so every other offset survives.
  const text = privateMask.length ? maskSpans(masked, privateMask) : masked;
  // The redaction count the traveller sees covers the text pipeline's
  // redactions and the pass-field personal masks together.
  const allRedactions = [...redactions, ...privateMask.map(span => ({ kind: 'name', label: '姓名', start: span.start, end: span.end }))]
    .sort((a, b) => a.start - b.start || b.end - a.end);
  const mergedRedactions = [];
  for (const span of allRedactions) {
    const last = mergedRedactions[mergedRedactions.length - 1];
    if (last && span.start < last.end) { last.end = Math.max(last.end, span.end); continue; }
    mergedRedactions.push({ ...span });
  }
  for (const field of fields) {
    if (!field.range) warnings.push(`字段 ${field.key || '(无键)'} 的值无法在 pass.json 中定位：未提议。`);
    else if (!isKept(field)) field.range = null;
  }

  const ctx = makeCtx({ text }, { ...options, today: options.today || now.slice(0, 10) });
  // The review excerpt shows the pass fields as the traveller reads them on
  // the card, not the raw JSON: the file itself stays on the device. A
  // personal field (passenger name) is never part of the excerpt, and a
  // personal value is masked inside any other field that repeats it.
  const maskPersonalValue = value => {
    let out = String(value);
    for (const personal of personalValues) {
      let at = out.indexOf(personal);
      while (at >= 0) {
        out = out.slice(0, at) + '\u2022'.repeat(personal.length) + out.slice(at + personal.length);
        at = out.indexOf(personal, at + personal.length);
      }
    }
    return out;
  };
  const readable = fields
    .filter(field => typeof field.value === 'string' && field.value.trim() && isKept(field))
    .map(field => `${field.label || field.key}: ${maskPersonalValue(field.value)}`)
    .join('\n');
  const segment = {
    start: 0,
    end: text.length,
    text: readable.slice(0, INGEST_LIMITS.segment),
    fields: {},
    hints: {},
    choices: {},
    spans: [],
    warnings: [],
    blockers: [],
    problems: [],
    routeBlocked: false,
    status: 'needs_input',
  };
  const spans = [];
  const add = (field, value, range) => {
    const span = passSpan(field, value, range, text);
    if (!span) return false;
    spans.push(span);
    segment.fields[field] = value;
    return true;
  };

  // Route: an origin and a destination, in the order the pass shows them.
  // A label that names the end is trusted first; otherwise two airport codes
  // in reading order become from/to with a warning, never silently.
  let from = null;
  let to = null;
  const routeWarnings = [];
  for (const field of fields) {
    if (!field.range) continue;
    const token = typeof field.value === 'string' ? field.value.trim() : '';
    if (!token) continue;
    const keyLabel = (field.key + ' ' + field.label).toLowerCase();
    if (/origin|departure|from|出发|始发/.test(keyLabel) || /destination|arrival|to\b|到达|抵达/.test(keyLabel)) {
      const match = placeLookup(ctx, token);
      if (!match) continue;
      const target = /destination|arrival|到达|抵达/.test(keyLabel) ? 'to' : 'from';
      const hit = { ...match, range: field.range };
      if (target === 'from') from = from ?? hit;
      else to = to ?? hit;
    }
  }
  if (!from || !to) {
    const codes = [];
    for (const field of fields) {
      if (!field.range || typeof field.value !== 'string') continue;
      const match = placeLookup(ctx, field.value.trim());
      if (match?.codes.length === 1) codes.push({ ...match, range: field.range });
    }
    if (!from) from = codes.find(code => !to || code.token !== to.token) ?? codes[0] ?? null;
    if (from && !to) to = codes.find(code => code !== from && code.token !== from.token) ?? null;
    if (from && to) routeWarnings.push('出发与到达按 pass 字段顺序读取，请确认。');
  }
  if (from) {
    if (from.codes.length === 1) add('from', from.codes[0], from.range);
    else {
      segment.choices.from = from.codes.slice(0, INGEST_LIMITS.candidates);
      segment.hints.fromCandidates = segment.choices.from.slice();
      spans.push(passSpan('from', from.token, from.range, text));
    }
  }
  if (to) {
    if (to.codes.length === 1) add('to', to.codes[0], to.range);
    else {
      segment.choices.to = to.codes.slice(0, INGEST_LIMITS.candidates);
      segment.hints.toCandidates = segment.choices.to.slice();
      spans.push(passSpan('to', to.token, to.range, text));
    }
  }
  warnings.push(...routeWarnings);

  // Flight number: the header usually holds it; the text scanner is the
  // authority for what a token is.
  let flightDone = false;
  for (const field of fields) {
    if (flightDone || !field.range || typeof field.value !== 'string') continue;
    const keyLabel = (field.key + ' ' + field.label).toLowerCase();
    if (!/flight|航班|航段/.test(keyLabel)) continue;
    const found = findFlightToken(ctx, field.value.trim());
    if (!found) continue;
    flightDone = spanFlight(segment, spans, found, field.range, text, warnings);
  }
  if (!flightDone) {
    for (const field of fields) {
      if (flightDone || !field.range || typeof field.value !== 'string') continue;
      const found = findFlightToken(ctx, field.value.trim());
      if (found) flightDone = spanFlight(segment, spans, found, field.range, text, warnings);
    }
  }

  // Cabin, seat and date from labelled fields; relevantDate backs the date.
  for (const field of fields) {
    if (!field.range || typeof field.value !== 'string') continue;
    const keyLabel = (field.key + ' ' + field.label).toLowerCase();
    const token = field.value.trim();
    if (/cabin|class|舱/.test(keyLabel) && !segment.fields.cabin) {
      for (const [pattern, cabin] of CABIN_TOKENS) {
        if (pattern.test(token)) {
          add('cabin', cabin, field.range);
          break;
        }
      }
    }
    if (/seat|座位/.test(keyLabel) && !segment.fields.seat && /^[0-9]{1,3}[A-Z]$/i.test(token)) {
      add('seat', token.toUpperCase(), field.range);
    }
  }
  let dateField = fields.find(field => field.range && typeof field.value === 'string' && /date|日期/.test((field.key + ' ' + field.label).toLowerCase()));
  let dateRange = dateField?.range;
  let dateValue = dateField ? findDateToken(dateField.value) : null;
  if (!dateValue && typeof pass.relevantDate === 'string') {
    dateValue = parseIsoDate(pass.relevantDate);
    dateRange = locateValue(text, pass.relevantDate);
    if (dateRange && pass.relevantDate.length > 10) {
      warnings.push('relevantDate 带时刻与时区：日期按字面值读取，请核对当地时间。');
    }
  }
  if (dateValue) {
    add('date', dateValue, dateRange);
  } else {
    warnings.push('pass 里没有可读取的日期字段：请补全日期。');
  }

  // A pass has no status concept: the same default as the text pipeline.
  segment.fields.proposedStatus = segment.fields.date && segment.fields.date > (options.today || now.slice(0, 10)) ? 'scheduled' : 'unknown';

  segment.spans = spans.slice(0, INGEST_LIMITS.spans);
  if (spans.length > INGEST_LIMITS.spans) {
    warnings.push(`这一段的出处超过 ${INGEST_LIMITS.spans} 处，只保留前 ${INGEST_LIMITS.spans} 处。`);
  }
  recompute(segment);
  segment.index = segments.length + 1;
  segments.push(segment);
  // The artifact digest covers the fully redacted text: the raw file's hash
  // would fingerprint the unredacted pass, so it is never computed here.
  const artifact = artifactFor(PKPASS_ORIGIN, text, now);
  return { format: 'pkpass', artifact, redactions: mergedRedactions, segments, warnings, text };
}

function maskSpans(text, spans) {
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  let masked = text;
  for (const span of sorted) {
    masked = masked.slice(0, span.start) + '\u2022'.repeat(span.end - span.start) + masked.slice(span.end);
  }
  return masked;
}

function placeLookup(ctx, token) {
  if (!token) return null;
  const match = placeMatch(ctx.places, token);
  if (!match.codes.length) return null;
  return { token, ...match };
}

function findFlightToken(ctx, value) {
  const found = findFlights(value, ctx);
  return found.find(row => row.kind === 'flight') || null;
}

function spanFlight(segment, spans, found, range, text, warnings) {
  segment.fields.marketingCarrier = found.carrier;
  segment.fields.flightNumber = found.number;
  segment.hints.flightNumberHint = found.number;
  segment.hints.carrierHints = [found.carrier];
  spans.push({ field: 'flightNumber', value: String(found.token).slice(0, 500), start: range.start, end: range.end, quote: text.slice(range.start, range.end).slice(0, 200) });
  spans.push({ field: 'marketingCarrier', value: String(found.carrier).slice(0, 500), start: range.start, end: Math.min(range.start + found.carrier.length, range.end), quote: text.slice(range.start, Math.min(range.start + found.carrier.length, range.end)).slice(0, 200) });
  if (found.ambiguous) warnings.push(`${found.token} 既像航班号也像机型：已按航班号解析，请在预览里确认。`);
  return true;
}

function findDateToken(value) {
  const match = /(\d{4})-(\d{2})-(\d{2})/.exec(value) || /^(\d{4})(\d{2})(\d{2})$/.exec(value.trim());
  if (!match) return null;
  return `${match[1]}-${match[2]}-${match[3]}`;
}

function parseIsoDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value || '').trim());
  return match ? `${match[1]}-${match[2]}-${match[3]}` : null;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export async function parseCaptureFile(name, bytes, options = {}) {
  const lower = String(name || '').toLowerCase();
  if (lower.endsWith('.ics')) return parseCalendar(name, bytes, options);
  if (lower.endsWith('.pkpass')) return parsePass(name, bytes, options);
  throw new CaptureFileError('capture_format_unknown', '只支持 .ics 与 .pkpass 文件。', { name });
}
