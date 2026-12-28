import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { LIMITS, normalizeArchive } from '../src/schema.mjs';
import { isConfirmed } from '../src/domain/semantics.mjs';
import { blank } from '../src/core.mjs';
import { approveAndCommit, setItemStatus } from '../src/changes.mjs';
import {
  INGEST_LIMITS,
  IngestError,
  buildPlaces,
  chooseCandidate,
  detectFormat,
  fileIngest,
  ingestReport,
  markPromoted,
  parseItinerary,
  placeMatch,
  planIngest,
  redactText,
} from '../src/ingest.mjs';

const airports = new Map(JSON.parse(readFileSync('data/airports.json')).map(row => [row[0], row]));
const index = JSON.parse(readFileSync('data/search-index.json', 'utf8')).airports;
const aircraft = JSON.parse(readFileSync('data/registry/aircraft.json', 'utf8')).types;
const carriers = JSON.parse(readFileSync('data/catalogue/airlines.json', 'utf8')).rows;
const places = buildPlaces(index, airports);
const NOW = '2026-12-16T00:00:00.000Z';
const parse = (text, extra = {}) => parseItinerary(text, { index, airports, carriers, aircraft, now: NOW, ...extra });
const plan = (state, parsed) => planIngest(state, parsed, { airports, now: NOW });
const LEG = '2025-03-01 MU5101 PVG → PEK';

test('redaction masks what it is told to look for and never moves an offset', () => {
  const raw = '乘客 张三 预订号 ABC123 票号 999-1234567890 常旅客号 CA123456789\n2025-03-01 CA1831 PVG → PEK';
  const { text, redactions, changed } = redactText(raw, { places });
  assert.equal(text.length, raw.length, 'masking preserves every offset');
  assert.equal(changed, true);
  for (const secret of ['张三', 'ABC123', '999-1234567890', 'CA123456789']) assert.ok(!text.includes(secret), `${secret} must not survive`);
  assert.ok(text.includes('2025-03-01 CA1831 PVG → PEK'), 'the facts around them are untouched');
  assert.deepEqual(redactions.map(row => row.kind).sort(), ['ffp', 'name', 'pnr', 'ticket']);
  for (const row of redactions) assert.equal(text.slice(row.start, row.end), '•'.repeat(row.end - row.start));
});

test('a name never swallows a place, a cabin or a flight number', () => {
  const chinese = redactText('乘客 张三 上海 → 北京 经济舱 CA1831', { places }).text;
  assert.ok(!chinese.includes('张三'));
  for (const fact of ['上海', '北京', '经济舱', 'CA1831']) assert.ok(chinese.includes(fact), `${fact} must survive`);
  // A flight number written straight after the name keeps its carrier letters.
  const glued = redactText('乘客 张三 CA1831 上海 → 北京', { places }).text;
  assert.ok(!glued.includes('张三') && glued.includes('CA1831'), 'the flight number is not a name');
  // A name and a fact written as one Chinese run: the name is what precedes
  // the first fact.
  const run = redactText('乘客张三上海虹桥国际机场飞北京首都国际机场', { places }).text;
  assert.ok(!run.includes('张三') && run.includes('上海虹桥国际机场') && run.includes('北京首都国际机场'));
  // An English word that happens to appear in airport names is a name.
  const english = redactText('Passenger: John Smith to Shanghai Pudong International Airport', { places }).text;
  assert.ok(!english.includes('John') && !english.includes('Smith'));
  assert.ok(english.includes('Shanghai Pudong International Airport'));
  const three = redactText('Passenger: John A. Smith', { places }).text;
  assert.ok(!three.includes('John') && !three.includes('Smith') && !three.includes('A.'));
  // A label the parser needs is not a name either.
  const label = redactText('乘客 姓名 张三 座位 12A', { places }).text;
  assert.ok(!label.includes('张三') && label.includes('座位') && label.includes('12A'));
  const long = redactText('乘客 欧阳娜娜 经济舱', { places }).text;
  assert.ok(!long.includes('欧阳娜娜') && long.includes('经济舱'));
});

test('the artefact is the digest of the redacted text and the drafts follow it', () => {
  const parsed = parse(LEG);
  const sha = parsed.artifact.contentSha256;
  assert.match(sha, /^[0-9a-f]{64}$/);
  assert.equal(parsed.artifact.id, `text-${sha.slice(0, 32)}`);
  assert.equal(parsed.artifact.kind, 'text');
  const preview = plan(blank(), parsed);
  assert.equal(preview.drafts.length, 1);
  assert.equal(preview.drafts[0].id, `ingest-${sha.slice(0, 12)}-1`);
  assert.deepEqual(preview.drafts[0].artifactIds, [parsed.artifact.id]);
  // The same text is the same artefact; different text is a different one.
  assert.equal(parse(LEG).artifact.id, parsed.artifact.id);
  assert.notEqual(parse(`${LEG} 座位 12A`).artifact.id, parsed.artifact.id);
});

test('a pasted block is text, a CSV export, a JSON document or nothing', () => {
  assert.equal(detectFormat(''), 'empty');
  assert.equal(detectFormat('{"flights":[]}'), 'json');
  assert.equal(detectFormat('date,from,to,airline\n2025-01-01,PVG,PEK,MU'), 'csv');
  assert.equal(detectFormat(LEG), 'text');
  for (const [text, word] of [['date,from,to,airline\n2025-01-01,PVG,PEK,MU', 'CSV'], ['{"flights":[]}', 'JSON']]) {
    const parsed = parse(text);
    assert.equal(parsed.segments.length, 0);
    assert.ok(parsed.warnings.some(warning => warning.includes(word)), `${word} is refused with a route to the file import`);
  }
});

test('every field a draft carries points at the words it was read from', () => {
  const parsed = parse(`${LEG} 经济舱 座位 12A`);
  const segment = parsed.segments[0];
  assert.equal(segment.status, 'ready');
  assert.equal(segment.fields.cabin, 'Y');
  assert.equal(segment.fields.seat, '12A');
  const fields = new Set(segment.spans.map(span => span.field));
  for (const field of ['date', 'from', 'to', 'marketingCarrier', 'flightNumber', 'cabin', 'seat']) assert.ok(fields.has(field), `${field} has a span`);
  for (const span of segment.spans) {
    assert.equal(parsed.text.slice(span.start, span.end), span.quote, 'the quote is the text at the offsets');
    assert.ok(span.start >= 0 && span.end > span.start && span.end <= parsed.text.length);
  }
  const preview = plan(blank(), parsed);
  for (const span of preview.drafts[0].provenance) assert.equal(span.artifactId, parsed.artifact.id);
});

test('a name the index does not carry exactly stays a candidate, never a guess', () => {
  const parsed = parse('2025-03-01 MU5101 上海 → 北京');
  const segment = parsed.segments[0];
  assert.equal(segment.status, 'needs_input');
  assert.equal(segment.fields.from, undefined);
  assert.equal(segment.fields.to, undefined);
  assert.deepEqual([...segment.choices.from].sort(), ['PVG', 'SHA']);
  assert.deepEqual([...segment.choices.to].sort(), ['NAY', 'PEK', 'PKX']);
  assert.equal(chooseCandidate(parsed, 0, 'from', 'XXX'), null, 'a value outside the candidates is refused');
  chooseCandidate(parsed, 0, 'from', 'PVG');
  chooseCandidate(parsed, 0, 'to', 'PEK');
  assert.equal(parsed.segments[0].status, 'ready');
  assert.equal(parsed.segments[0].fields.from, 'PVG');
  // The span still points at the words that were written.
  const from = parsed.segments[0].spans.find(span => span.field === 'from');
  assert.equal(from.quote, '上海');
  assert.equal(from.value, 'PVG');
});

test('a code resolves and an exact name resolves; a partial name never does', () => {
  assert.deepEqual(placeMatch(places, 'PVG'), { codes: ['PVG'], exact: true, count: 1, how: 'code' });
  assert.deepEqual(placeMatch(places, 'ZSPD'), { codes: ['PVG'], exact: true, count: 1, how: 'code' });
  assert.deepEqual(placeMatch(places, 'Shanghai Pudong International Airport'), { codes: ['PVG'], exact: true, count: 1, how: 'name' });
  const partial = placeMatch(places, 'Shanghai');
  assert.equal(partial.exact, false);
  assert.deepEqual([...partial.codes].sort(), ['PVG', 'SHA']);
  // More airports than a draft may hold is reported as too many, not as a list.
  const many = placeMatch(places, 'International Airport');
  assert.equal(many.exact, false);
  assert.ok(many.count > INGEST_LIMITS.candidates);
  assert.deepEqual(placeMatch(places, 'ZZZ'), { codes: [], exact: false, count: 0, how: 'none' });
  // One unknown word still leaves a phrase that names airports — as a choice.
  const loose = placeMatch(places, 'Beijing Capital Intl Airport');
  assert.deepEqual(loose.codes, ['PEK']);
  assert.equal(loose.exact, false);
  assert.equal(loose.how, 'words-minus-one');
  assert.deepEqual(placeMatch(places, 'Beijing Capital Intl Airport', { loose: false }), { codes: [], exact: false, count: 0, how: 'none' });
});

test('a name in the other script offers the airports that share its city', () => {
  // The index carries the traditional name; a simplified paste is not the
  // index's own name, so it is a choice and never a resolution.
  const parsed = parse('2025年3月1日 MU5101 北京首都国际机场 → 上海虹桥国际机场');
  const segment = parsed.segments[0];
  assert.equal(segment.status, 'needs_input');
  assert.deepEqual(segment.choices.from, ['PEK']);
  assert.equal(segment.choiceWhy.from, 'substring');
  assert.equal(segment.fields.to, 'SHA', 'the airport the index names exactly resolves');
  assert.ok(!segment.problems.some(problem => problem.includes('国际机场')), 'the tail of a name is not a second place');
  chooseCandidate(parsed, 0, 'from', 'PEK');
  assert.equal(parsed.segments[0].status, 'ready');
  assert.equal(parsed.segments[0].fields.from, 'PEK');
});

test('an English route is read from both ends of the line', () => {
  const parsed = parse('1 Mar 2025 Shanghai Pudong International Airport to Beijing Capital International Airport MU 5101 Cabin: Economy');
  const segment = parsed.segments[0];
  assert.equal(segment.status, 'ready');
  assert.equal(segment.fields.from, 'PVG');
  assert.equal(segment.fields.to, 'PEK');
  assert.equal(segment.fields.marketingCarrier, 'MU');
  assert.equal(segment.fields.flightNumber, '5101');
  assert.equal(segment.fields.cabin, 'Y');
  // A bare English word is not read: "First" also begins an airport name.
  assert.equal(parse('1 Mar 2025 PVG to PEK MU 5101 Economy').segments[0].fields.cabin, undefined);
  // "Shanghai (PVG)" is one place and the code settles it.
  const bracketed = parse('2025-03-01 MU5101 Shanghai (PVG) to Beijing (PEK)').segments[0];
  assert.equal(bracketed.status, 'ready');
  assert.equal(bracketed.fields.from, 'PVG');
  assert.equal(bracketed.fields.to, 'PEK');
});

test('several routes in one line are a blocker, not a silent pick', () => {
  const segment = parse('2025-03-01 MU5101 PVG → PEK → SHA').segments[0];
  assert.equal(segment.status, 'needs_input');
  assert.ok(segment.blockers.some(blocker => blocker.includes('多段航线')));
  assert.equal(segment.fields.from, undefined);
  assert.equal(segment.fields.to, undefined);
});

test('a bare equipment token is a hint; only a labelled one is a fact', () => {
  const bare = parse(`${LEG} A359`).segments[0];
  assert.equal(bare.fields.aircraftActual, undefined);
  assert.equal(bare.fields.aircraftPlanned, undefined);
  assert.deepEqual(bare.hints.typeHints, ['A359']);
  assert.ok(bare.warnings.some(warning => warning.includes('只作为线索保留')));
  const labelled = parse(`${LEG} 机型 A359`).segments[0];
  assert.equal(labelled.fields.aircraftActual, undefined, 'a bare label says nothing about which fact it is');
  assert.deepEqual(labelled.hints.typeHints, ['A359']);
  assert.equal(parse(`${LEG} 实际机型 A359`).segments[0].fields.aircraftActual, 'A359');
  assert.equal(parse(`${LEG} 计划机型 A359`).segments[0].fields.aircraftPlanned, 'A359');
  // A designator shape under no airline code is equipment, not a flight.
  const designator = parse('2025-03-01 PVG → PEK C919').segments[0];
  assert.equal(designator.fields.marketingCarrier, undefined);
  assert.deepEqual(designator.hints.typeHints, ['C919']);
});

test('the status is only what the text says, and a past date is never "flown"', () => {
  assert.equal(parse(LEG).segments[0].fields.proposedStatus, 'unknown');
  assert.equal(parse('2030-01-01 MU5101 PVG → PEK').segments[0].fields.proposedStatus, 'scheduled');
  assert.equal(parse(`${LEG} 已取消`).segments[0].fields.proposedStatus, 'cancelled');
  assert.equal(parse(`${LEG} 已飞`).segments[0].fields.proposedStatus, 'flown');
  assert.equal(parse(`${LEG} 状态：备降`).segments[0].fields.proposedStatus, 'diverted');
  // "取消" alone also appears in a cancellation policy, so it needs the label.
  assert.equal(parse(`${LEG} 取消政策见附件`).segments[0].fields.proposedStatus, 'unknown');
});

test('a line that only continues the one above becomes one draft', () => {
  const parsed = parse('2025年3月1日\nMU5101 PVG → PEK\n经济舱 座位 12A');
  assert.equal(parsed.segments.length, 1);
  const segment = parsed.segments[0];
  assert.equal(segment.fields.date, '2025-03-01');
  assert.equal(segment.fields.from, 'PVG');
  assert.equal(segment.fields.cabin, 'Y');
  assert.equal(segment.fields.seat, '12A');
  // A line that carries its own date and route is its own leg.
  const two = parse('2025-03-01 MU5101 PVG → PEK\n2025-04-02 CA1831 PEK → PVG');
  assert.equal(two.segments.length, 2);
  // A line with no flight fact in it never joins a draft.
  const personal = parse('乘客 张三\n2025-03-01 MU5101 PVG → PEK');
  assert.equal(personal.segments.length, 1);
  assert.ok(!personal.segments[0].text.includes('乘客'));
});

test('a numeric date keeps both readings until the traveller picks one', () => {
  const parsed = parse('01/05/2025 MU5101 PVG → PEK');
  assert.deepEqual(parsed.segments[0].choices.date, ['2025-01-05', '2025-05-01']);
  assert.equal(parsed.segments[0].status, 'needs_input');
  chooseCandidate(parsed, 0, 'date', '2025-05-01');
  assert.equal(parsed.segments[0].fields.date, '2025-05-01');
  assert.equal(parsed.segments[0].status, 'ready');
});

test('a leg already in the archive becomes a change, never a second leg', () => {
  const state = normalizeArchive({
    version: 6,
    flights: [{ id: 'f1', date: '2025-05-01', from: 'PVG', to: 'HKG', marketingCarrier: 'CX', flightNumber: '367', status: 'flown', revision: 1 }],
    missions: [],
  }, airports);
  const preview = plan(state, parse('2025-05-01 CX367 PVG → HKG 座位 14C'));
  assert.equal(preview.added, 0);
  assert.equal(preview.updated, 1);
  assert.equal(preview.items.length, 1);
  assert.equal(preview.items[0].legId, 'f1');
  assert.deepEqual(preview.items[0].changes, [{ field: 'seat', to: '14C' }]);
  assert.equal(preview.items[0].draftId, preview.drafts[0].id, 'the change names the draft it came from');
  assert.deepEqual(preview.items[0].evidenceIds, [preview.artifactId]);
  // The same leg without a new fact is a duplicate, and a duplicate proposes nothing.
  const duplicate = plan(state, parse('2025-05-01 CX367 PVG → HKG'));
  assert.equal(duplicate.items.length, 0);
  assert.equal(duplicate.duplicates, 1);
});

test('two rows for one leg propose one leg', () => {
  const parsed = parse('2025-06-01 MU5101 PVG → PEK\n2025-06-01 PVG → PEK');
  const preview = plan(blank(), parsed);
  assert.equal(preview.items.length, 1);
  assert.equal(preview.needsInput, 1);
  assert.equal(preview.segments[1].status, 'needs_input');
  assert.ok(preview.segments[1].blockers.some(blocker => blocker.includes('没有航班号')));
});

test('filing writes no leg, the approval writes it, and the draft names the leg it became', () => {
  const parsed = parse(`${LEG} 经济舱`);
  const preview = plan(blank(), parsed);
  const filed = fileIngest(blank(), preview, { now: NOW });
  assert.equal(filed.outcome, 'proposed');
  assert.equal(filed.state.flights.length, 0, 'a proposal is not a leg');
  assert.equal(filed.state.artifacts.length, 1);
  assert.equal(filed.state.drafts.length, 1);
  assert.equal(filed.state.drafts[0].changeSetId, filed.changeSet.id);
  assert.equal(filed.changeSet.items[0].draftId, filed.state.drafts[0].id);
  assert.deepEqual(filed.changeSet.items[0].evidenceIds, [filed.artifactId]);
  assert.doesNotThrow(() => normalizeArchive(filed.state, airports));

  const committed = approveAndCommit(filed.state, filed.changeSet.id, { airports, now: NOW });
  assert.equal(committed.outcome, 'applied');
  assert.equal(committed.state.flights.length, 1);
  const leg = committed.state.flights[0];
  assert.equal(leg.cabin, 'Y');
  assert.equal(leg.status, 'unknown', 'a past date with no status word stays unknown');
  assert.equal(leg.experience, 'unconfirmed', 'an unconfirmed leg counts for nothing');

  const promoted = markPromoted(committed.state, filed.changeSet.id, { now: NOW });
  assert.equal(promoted.count, 1);
  assert.equal(promoted.state.drafts[0].status, 'promoted');
  assert.equal(promoted.state.drafts[0].promotedFlightId, leg.id);
  assert.doesNotThrow(() => normalizeArchive(promoted.state, airports));
});

test('the same text filed twice files nothing the second time', () => {
  const parsed = parse(LEG);
  const first = fileIngest(blank(), plan(blank(), parsed), { now: NOW });
  assert.equal(first.outcome, 'proposed');
  // The proposal is still pending, so the same text is the same proposal.
  const second = fileIngest(first.state, plan(first.state, parsed), { now: NOW });
  assert.equal(second.outcome, 'duplicate');
  assert.equal(second.state.changeSets.length, 1);
  assert.equal(second.state.artifacts.length, 1);
  assert.equal(second.state.drafts.length, 1);
  // Once the leg is written the same text proposes nothing at all.
  const committed = approveAndCommit(first.state, first.changeSet.id, { airports, now: NOW });
  const promoted = markPromoted(committed.state, first.changeSet.id, { now: NOW });
  const third = fileIngest(promoted.state, plan(promoted.state, parsed), { now: NOW });
  assert.equal(third.outcome, 'nothing_to_propose');
  assert.equal(third.state.changeSets.length, 1);
  assert.equal(third.state.artifacts.length, 1);
  // A draft whose leg was written stays written.
  assert.equal(third.state.drafts[0].status, 'promoted');
});

test('an excluded item never promotes its draft', () => {
  const parsed = parse('2025-03-01 MU5101 PVG → PEK\n2025-04-02 CA1831 PEK → PVG');
  const filed = fileIngest(blank(), plan(blank(), parsed), { now: NOW });
  const excluded = setItemStatus(filed.state, filed.changeSet.id, 1, 'rejected', { now: NOW });
  const committed = approveAndCommit(excluded.state, filed.changeSet.id, { airports, now: NOW });
  assert.equal(committed.outcome, 'applied');
  assert.equal(committed.state.flights.length, 1);
  const promoted = markPromoted(committed.state, filed.changeSet.id, { now: NOW });
  assert.equal(promoted.count, 1);
  assert.equal(promoted.state.drafts[0].status, 'promoted');
  assert.equal(promoted.state.drafts[1].status, 'ready');
  // A proposal that was never applied promotes nothing.
  assert.deepEqual(markPromoted(filed.state, filed.changeSet.id, { now: NOW }), { state: filed.state, outcome: 'noop', count: 0 });
});

test('a span into an artefact the archive does not hold, and an item from an unknown draft, are both refused', () => {
  const filed = fileIngest(blank(), plan(blank(), parse(LEG)), { now: NOW });
  const broken = structuredClone(filed.state);
  broken.drafts[0].provenance[0].artifactId = 'text-00000000000000000000000000000000';
  assert.throws(() => normalizeArchive(broken, airports), error => error.code === 'draft_span_unknown_artifact');
  const orphan = structuredClone(filed.state);
  orphan.drafts = [];
  assert.throws(() => normalizeArchive(orphan, airports), error => error.code === 'change_draft_unknown');
});

test('nothing a draft, a span or a report carries is the identifier that was pasted', () => {
  const parsed = parse('乘客 张三 预订号 ABC123\n2025-03-01 MU5101 PVG → PEK');
  const preview = plan(blank(), parsed);
  const stored = JSON.stringify({ drafts: preview.drafts, artifact: preview.artifact, items: preview.items });
  const report = JSON.stringify(ingestReport(preview, { at: NOW }));
  for (const secret of ['张三', 'ABC123']) {
    assert.ok(!stored.includes(secret), `${secret} must not reach the archive`);
    assert.ok(!report.includes(secret), `${secret} must not reach the report`);
  }
  assert.ok(!report.includes(parsed.text), 'the report carries no pasted text');
  assert.equal(JSON.parse(report).counts.proposed, 1);
  assert.equal(JSON.parse(report).redactions.total, 2);
  // The line that carried only identifiers joins no draft, so no draft text
  // holds a mask; a line that mixes both keeps its facts and loses the name.
  const mixed = parse('乘客 张三 2025-03-01 MU5101 PVG → PEK');
  assert.equal(mixed.segments.length, 1);
  assert.ok(mixed.segments[0].text.includes('••'));
  assert.ok(mixed.segments[0].text.includes('MU5101 PVG → PEK'));
  assert.ok(!JSON.stringify(plan(blank(), mixed).drafts).includes('张三'));
});

test('an unknown carrier is reported, never dropped', () => {
  const segment = parse('2025-03-01 ZZ123 PVG → PEK').segments[0];
  assert.equal(segment.fields.marketingCarrier, 'ZZ');
  assert.equal(segment.fields.flightNumber, '123');
  assert.ok(segment.warnings.some(warning => warning.includes('不在当前目录中')));
});

test('a paste that is too long is refused before anything is parsed', () => {
  assert.throws(
    () => parse('x'.repeat(INGEST_LIMITS.text + 1)),
    error => error instanceof IngestError && error.code === 'ingest_too_long',
  );
});

test('the archive limits are enforced before anything is filed', () => {
  const parsed = parse(LEG);
  const preview = plan(blank(), parsed);
  const fullArtifacts = { ...blank(), artifacts: Array.from({ length: LIMITS.artifacts }, (_, i) => ({ id: `text-${String(i).padStart(32, '0')}`, kind: 'text' })) };
  assert.throws(() => fileIngest(fullArtifacts, preview, { now: NOW }), error => error instanceof IngestError && error.code === 'archive_limit');
  const fullDrafts = { ...blank(), drafts: Array.from({ length: LIMITS.drafts }, (_, i) => ({ id: `ingest-other-${i}`, status: 'ready' })) };
  assert.throws(() => fileIngest(fullDrafts, preview, { now: NOW }), error => error instanceof IngestError && error.code === 'archive_limit');
});

test('a paste with no flight in it proposes nothing and writes nothing', () => {
  const parsed = parse('谢谢你的预订\n行程单见附件');
  assert.equal(parsed.segments.length, 0);
  const preview = plan(blank(), parsed);
  assert.equal(preview.items.length, 0);
  assert.equal(preview.drafts.length, 0);
  const filed = fileIngest(blank(), preview, { now: NOW });
  assert.equal(filed.outcome, 'nothing_to_propose');
  assert.equal(filed.state.changeSets.length, 0);
  assert.equal(filed.state.artifacts.length, 1, 'the artefact is still recorded, so the paste is traceable');
});

// ------------------------------------------- carriers that ceased operating
const CEASED = { OZ: { status: 'ceased', date: '2026-12-16', into: 'KE', intoName: 'Korean Air' } };
const ceasedWarnings = segment => segment.warnings.filter(warning => warning.includes('停止以本名运营'));

test('a leg dated after a carrier ceased operating is flagged and left exactly as it was read', () => {
  const parsed = parse('2026-12-20 OZ1073 NRT → ICN', { ceased: CEASED });
  const segment = parsed.segments[0];
  assert.equal(segment.status, 'ready');
  assert.deepEqual(segment.blockers, []);
  assert.equal(segment.fields.date, '2026-12-20');
  assert.equal(segment.fields.marketingCarrier, 'OZ');
  assert.equal(segment.fields.flightNumber, '1073');
  assert.equal(segment.fields.from, 'NRT');
  assert.equal(segment.fields.to, 'ICN');
  const warnings = ceasedWarnings(segment);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /2026-12-16/);
  assert.match(warnings[0], /Korean Air（KE）/);
  assert.match(warnings[0], /2026-12-20/);
  // The warning reaches the preview and the report; nothing about the draft moves.
  const preview = plan(blank(), parsed);
  assert.ok(preview.warnings.some(warning => warning.includes('第 1 段：') && warning.includes('停止以本名运营')));
  assert.equal(ingestReport(preview, { now: NOW }).warnings.some(warning => warning.includes('停止以本名运营')), true);
  const filed = fileIngest(blank(), preview, { now: NOW });
  assert.equal(filed.state.flights.length, 0, 'a warning never writes a leg');
  const proposed = Object.fromEntries(filed.changeSet.items[0].changes.map(change => [change.field, change.to]));
  assert.equal(proposed.date, '2026-12-20');
  assert.equal(proposed.marketingCarrier, 'OZ');
  assert.equal(filed.state.drafts[0].dateHint, '2026-12-20');
});

test('the last day under its own name and every day before it are not flagged', () => {
  for (const date of ['2026-12-16', '2026-12-15', '2019-05-05']) {
    const segment = parse(`${date} OZ1073 NRT → ICN`, { ceased: CEASED }).segments[0];
    assert.deepEqual(ceasedWarnings(segment), [], date);
  }
});

test('without the fact the parser says nothing, and a leg with two carriers is flagged once', () => {
  assert.deepEqual(ceasedWarnings(parse('2026-12-20 OZ1073 NRT → ICN').segments[0]), []);
  const operated = parse('2026-12-20 OZ1073 实际承运 KE123 NRT → ICN', { ceased: CEASED }).segments[0];
  assert.equal(operated.fields.marketingCarrier, 'OZ');
  assert.equal(operated.fields.operatingCarrier, 'KE');
  assert.equal(ceasedWarnings(operated).length, 1);
  // A carrier that did not cease, a fact the parser cannot read and a carrier
  // with no successor are each handled without a guess.
  assert.deepEqual(ceasedWarnings(parse('2026-12-20 KE123 NRT → ICN', { ceased: CEASED }).segments[0]), []);
  assert.deepEqual(ceasedWarnings(parse('2026-12-20 OZ1073 NRT → ICN', { ceased: { OZ: { status: 'merged', date: '2026-12-16' } } }).segments[0]), []);
  assert.deepEqual(ceasedWarnings(parse('2026-12-20 OZ1073 NRT → ICN', { ceased: null }).segments[0]), []);
  const alone = parse('2026-12-20 OZ1073 NRT → ICN', { ceased: { OZ: { status: 'ceased', date: '2026-12-16' } } }).segments[0];
  assert.equal(ceasedWarnings(alone).length, 1);
  assert.doesNotMatch(ceasedWarnings(alone)[0], /并入/);
  // A prototype key is not a carrier.
  assert.deepEqual(ceasedWarnings(parse('2026-12-20 ABC123 NRT → ICN', { ceased: {} }).segments[0]), []);
});

test('ambiguous status text stays unconfirmed through approval and grants no passenger experience', () => {
  for (const phrase of [
    'not flown', 'NOT YET FLOWN', "wasn’t diverted", 'status: not cancelled',
    '未备降', '是否已飞', '状态：已飞吗？', 'flown?', 'flown cancelled',
    'status: flown, status: cancelled', '状态：取消，已飞', 'never flown', '已执飞但本人未登机', 'flown: no',
    'flown, no-show', 'flown, passenger no-show', "flown but I didn't board",
  ]) {
    const parsed = parse(LEG + ' ' + phrase);
    const segment = parsed.segments[0];
    assert.equal(segment.fields.proposedStatus, 'unknown', phrase);
    assert.ok(segment.warnings.some(w => w.includes('待确认')), phrase);
    assert.ok(!segment.spans.some(span => span.field === 'status'), phrase);
    const preview = plan(blank(), parsed);
    assert.equal(preview.pendingUnknown, 1, phrase);
    const filed = fileIngest(blank(), preview, { now: NOW });
    const { state } = approveAndCommit(filed.state, filed.changeSet.id, { airports, now: NOW });
    assert.equal(state.flights.length, 1);
    assert.equal(state.flights[0].status, 'unknown', phrase);
    assert.equal(isConfirmed(state.flights[0]), false, phrase);
  }
});

test('status tokens respect boundaries, independent legs and affirmative source spans', () => {
  for (const word of ['unflown', 'overflown', 'rescheduled', 'flown123']) {
    assert.equal(parse(LEG + ' ' + word).segments[0].fields.proposedStatus, 'unknown', word);
  }
  const parsed = parse(LEG + ' not flown\n2025-03-02 PEK → PVG Status: FLOWN');
  assert.deepEqual(parsed.segments.map(s => s.fields.proposedStatus), ['unknown', 'flown']);
  const span = parsed.segments[1].spans.find(row => row.field === 'status');
  assert.equal(parsed.text.slice(span.start, span.end), 'FLOWN');
  assert.equal(parse(LEG + ' 状态：已计划').segments[0].fields.proposedStatus, 'scheduled');
  assert.equal(parse(LEG + ' 已飞 flown').segments[0].fields.proposedStatus, 'flown');
  assert.equal(parse('2030-01-01 MU5101 PVG → PEK not diverted').segments[0].fields.proposedStatus, 'unknown');
});

test('ambiguous re-import can add a seat without rewriting an existing confirmed experience', () => {
  const first = fileIngest(blank(), plan(blank(), parse(LEG + ' 已飞')), { now: NOW });
  const { state } = approveAndCommit(first.state, first.changeSet.id, { airports, now: NOW });
  assert.ok(isConfirmed(state.flights[0]));
  const preview = plan(state, parse(LEG + ' 是否已飞 座位 14C'));
  assert.equal(preview.added, 0);
  assert.deepEqual(preview.items[0].changes, [{ field: 'seat', to: '14C' }]);
});
