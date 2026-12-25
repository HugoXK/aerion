import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseCalendar,
  parsePass,
  parseCaptureFile,
  FILE_LIMITS,
  CaptureFileError,
} from '../src/capture-file.mjs';
import { readZipAuto, writeZip, crc32 } from '../src/zip.mjs';
import { planIngest, fileIngest } from '../src/ingest.mjs';
import { sha256Hex } from '../src/profile-schema.mjs';

const AIRPORTS = { PVG: 1, LHR: 1, HGH: 1 };
const INDEX = [
  ['PVG', 'ZSPD', '上海浦东', 'shanghai pudong'],
  ['LHR', 'EGLL', '伦敦希思罗', 'london heathrow'],
  ['HGH', 'ZSHC', '杭州萧山', 'hangzhou xiaoshan'],
];
const OPTIONS = {
  airports: AIRPORTS,
  index: INDEX,
  carriers: [{ code: 'AA' }],
  aircraft: [{ code: '77W' }],
  now: '2026-12-25T00:00:00.000Z',
  today: '2026-12-25',
};

const encoder = new TextEncoder();

const icsFixture = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//Test//EN',
  'BEGIN:VEVENT',
  'SUMMARY:Flight AA 100',
  'DTSTART;TZID=Asia/Shanghai:20260301T0930',
  'DTEND;TZID=Europe/London:20260301T1630',
  'LOCATION:PVG to LHR',
  'DESCRIPTION:AA 100 Seat 12A Cabin Business',
  'STATUS:CONFIRMED',
  'END:VEVENT',
  'END:VCALENDAR',
  '',
].join('\r\n');

test('an .ics fixture with a full leg parses to a ready segment with spans', () => {
  const out = parseCalendar('trip.ics', encoder.encode(icsFixture), OPTIONS);
  assert.equal(out.format, 'ics');
  assert.equal(out.segments.length, 1);
  const segment = out.segments[0];
  assert.equal(segment.status, 'ready');
  assert.equal(segment.fields.from, 'PVG');
  assert.equal(segment.fields.to, 'LHR');
  assert.equal(segment.fields.marketingCarrier, 'AA');
  assert.equal(segment.fields.flightNumber, '100');
  assert.equal(segment.fields.date, '2026-03-01');
  assert.equal(segment.fields.departureTime, '09:30');
  assert.equal(segment.fields.arrivalTime, '16:30');
  assert.equal(segment.fields.cabin, 'J');
  assert.equal(segment.fields.seat, '12A');
  assert.equal(segment.fields.proposedStatus, 'scheduled');
  // Every extracted field points back into the uploaded file.
  for (const field of ['from', 'to', 'date', 'cabin', 'seat', 'marketingCarrier', 'flightNumber']) {
    const span = segment.spans.find(row => row.field === field);
    assert.ok(span, field + ' has a span');
    assert.ok(span.start < span.end, field + ' span is ordered');
    assert.ok(span.quote.length > 0, field + ' span quotes the file');
  }
  // The artifact is the redacted file: identified, hashed, retained on device.
  assert.match(out.artifact.id, /^file-[0-9a-f]{32}$/);
  assert.equal(out.artifact.bytes, encoder.encode(out.text).length);
  assert.equal(out.artifact.retention, 'device');
});

test('a future .ics event without STATUS maps to scheduled, a past one to unknown', () => {
  const noStatus = icsFixture.replace('STATUS:CONFIRMED\r\n', '');
  const future = noStatus.replaceAll('20260301', '20270301');
  const past = noStatus.replaceAll('20260301', '20250301');
  const a = parseCalendar('a.ics', encoder.encode(future), OPTIONS);
  const b = parseCalendar('b.ics', encoder.encode(past), OPTIONS);
  assert.equal(a.segments[0].fields.proposedStatus, 'scheduled');
  assert.equal(b.segments[0].fields.proposedStatus, 'unknown');
  // Never "flown" by inference: no passenger experience was recorded.
  assert.notEqual(b.segments[0].fields.proposedStatus, 'flown');
});

test('a cancelled .ics event maps to the cancelled status', () => {
  const cancelled = icsFixture.replace('STATUS:CONFIRMED', 'STATUS:CANCELLED');
  const out = parseCalendar('c.ics', encoder.encode(cancelled), OPTIONS);
  assert.equal(out.segments[0].fields.proposedStatus, 'cancelled');
});

test('an .ics without VEVENT stays inspectable and proposes nothing', () => {
  const empty = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'END:VCALENDAR', ''].join('\r\n');
  const out = parseCalendar('empty.ics', encoder.encode(empty), OPTIONS);
  assert.equal(out.segments.length, 0);
  assert.ok(out.warnings.some(w => w.includes('VEVENT')));
});

test('an .ics artifact keeps a static origin and hashes only the redacted text', () => {
  // A file name is personal data (it can carry the traveller's name): it must
  // not enter the archive, and the digest must cover the redacted text, the
  // same contract the pasted-text pipeline uses (src/ingest.mjs).
  const name = 'Zhang-San-trip.ics';
  const out = parseCalendar(name, encoder.encode(icsFixture), OPTIONS);
  const artifact = out.artifact;
  assert.ok(!artifact.origin.includes('Zhang'), 'the file name never reaches the artifact origin');
  assert.ok(!artifact.origin.includes(name), 'no trace of the file name in the origin');
  assert.ok(artifact.origin.length > 0, 'the origin still names the source kind');
  assert.equal(artifact.contentSha256, sha256Hex(out.text), 'the digest covers the redacted text');
  assert.equal(artifact.bytes, encoder.encode(out.text).length, 'bytes counts the redacted text');
  assert.equal(artifact.id, 'file-' + artifact.contentSha256.slice(0, 32), 'the artifact id derives from the redacted digest');
  assert.notEqual(artifact.contentSha256, sha256Hex(icsFixture), 'the digest is not the hash of the raw file');
});

test('a .pkpass artifact keeps a static origin and hashes only the redacted text', async () => {
  const raw = JSON.stringify(buildPass(), null, 2);
  const zip = writeZip([{ name: 'pass.json', data: encoder.encode(raw) }]);
  const out = await parsePass('Zhang-San-boarding.pkpass', zip, OPTIONS);
  const artifact = out.artifact;
  assert.ok(!artifact.origin.includes('Zhang'), 'the file name never reaches the artifact origin');
  assert.ok(!artifact.origin.includes('boarding'), 'no trace of the file name in the origin');
  assert.equal(artifact.contentSha256, sha256Hex(out.text), 'the digest covers the fully redacted text');
  assert.equal(artifact.bytes, encoder.encode(out.text).length, 'bytes counts the redacted text');
  assert.notEqual(artifact.contentSha256, sha256Hex(raw), 'the digest is not the hash of the raw pass.json');
  assert.notEqual(artifact.contentSha256, sha256Hex(zip), 'the digest is not the hash of the raw archive bytes');
  assert.ok(!out.text.includes('ZHANG SAN'), 'the hashed text carries no passenger name');
});

test('an .ics with the route in one property keeps spans pointing at the file bytes', () => {
  const folded = [
    'BEGIN:VCALENDAR',
    'BEGIN:VEVENT',
    'SUMMARY:Flight AA 100',
    'LOCATION:PVG to LHR',
    'DESCRIPTION:Seat 12A Cabin Business',
    'DTSTART:20260301T0930',
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n');
  const out = parseCalendar('folded.ics', encoder.encode(folded), OPTIONS);
  const segment = out.segments[0];
  assert.equal(segment.status, 'ready');
  assert.equal(segment.fields.from, 'PVG');
  assert.equal(segment.fields.to, 'LHR');
  const span = segment.spans.find(row => row.field === 'flightNumber');
  assert.ok(span);
  // The quote is text from the uploaded file, not from the derived view.
  assert.ok(folded.includes(span.quote));
});

test('a PKPNR in an .ics description is redacted before any text is kept', () => {
  const withPnr = icsFixture.replace(
    'DESCRIPTION:AA 100 Seat 12A Cabin Business',
    'DESCRIPTION:AA 100 Seat 12A Cabin Business\\nPNR: ABC123',
  );
  const out = parseCalendar('pnr.ics', encoder.encode(withPnr), OPTIONS);
  assert.ok(out.redactions.some(row => row.kind === 'pnr'));
  assert.ok(!out.text.includes('ABC123'));
  for (const segment of out.segments) {
    for (const span of segment.spans || []) assert.ok(!span.quote.includes('ABC123'));
  }
});

test('.ics limits: a file above the byte ceiling is refused, not scanned', () => {
  const big = new Uint8Array(FILE_LIMITS.bytes + 1);
  assert.throws(() => parseCalendar('big.ics', big, OPTIONS), error => {
    assert.ok(error instanceof CaptureFileError);
    assert.equal(error.code, 'capture_too_large');
    return true;
  });
});

test('.ics with more events than the cap is refused', () => {
  const parts = ['BEGIN:VCALENDAR'];
  for (let i = 0; i < FILE_LIMITS.events + 1; i++) {
    parts.push('BEGIN:VEVENT', 'SUMMARY:Flight', 'DTSTART:20260301T0930', 'END:VEVENT');
  }
  parts.push('END:VCALENDAR', '');
  assert.throws(() => parseCalendar('many.ics', encoder.encode(parts.join('\r\n')), OPTIONS), error => {
    assert.equal(error.code, 'capture_too_many_events');
    return true;
  });
});

function buildPass(extra = {}) {
  return {
    formatVersion: 1,
    relevantDate: '2026-03-01T09:30:00+08:00',
    ...extra,
    boardingPass: {
      transitType: 'Air',
      headerFields: [{ key: 'flight', label: 'Flight', value: 'AA 100' }],
      primaryFields: [
        { key: 'origin', label: 'From', value: 'PVG' },
        { key: 'destination', label: 'To', value: 'LHR' },
      ],
      secondaryFields: [
        { key: 'date', label: 'Date', value: '2026-03-01' },
        { key: 'passenger-name', label: 'Passenger', value: 'ZHANG SAN' },
      ],
      auxiliaryFields: [
        { key: 'seat', label: 'Seat', value: '12A' },
        { key: 'cabin', label: 'Cabin', value: 'Business' },
      ],
    },
  };
}

test('a .pkpass fixture parses to a ready segment with file spans', async () => {
  const zip = writeZip([{ name: 'pass.json', data: encoder.encode(JSON.stringify(buildPass(), null, 2)) }]);
  const out = await parsePass('pass.pkpass', zip, OPTIONS);
  assert.equal(out.format, 'pkpass');
  assert.equal(out.segments.length, 1);
  const segment = out.segments[0];
  assert.equal(segment.status, 'ready');
  assert.equal(segment.fields.from, 'PVG');
  assert.equal(segment.fields.to, 'LHR');
  assert.equal(segment.fields.marketingCarrier, 'AA');
  assert.equal(segment.fields.flightNumber, '100');
  assert.equal(segment.fields.date, '2026-03-01');
  assert.equal(segment.fields.seat, '12A');
  assert.equal(segment.fields.cabin, 'J');
  for (const field of ['from', 'to', 'date', 'seat', 'cabin', 'flightNumber']) {
    const span = segment.spans.find(row => row.field === field);
    assert.ok(span, field + ' has a span');
    assert.ok(span.quote.length > 0, field + ' span quotes the file');
  }
});

test('a .pkpass passenger name never survives into text or spans', async () => {
  const zip = writeZip([{ name: 'pass.json', data: encoder.encode(JSON.stringify(buildPass(), null, 2)) }]);
  const out = await parsePass('pass.pkpass', zip, OPTIONS);
  assert.ok(!out.text.includes('ZHANG SAN'));
  for (const segment of out.segments) {
    for (const span of segment.spans || []) assert.ok(!span.quote.includes('ZHANG'));
    assert.ok(!segment.text.includes('ZHANG'));
    assert.ok(!segment.text.includes('ZHANG SAN'));
  }
});

test('a .pkpass passenger name behind a "pax" label is redacted, never rendered', async () => {
  // The text pipeline counts "pax" as a passenger-name label (NAME_LABEL /
  // NAME_LABEL_TOKEN in src/ingest.mjs); the pass parser must agree, or a
  // field like {key:'pax', label:'PAX', value:'JOHN DOE'} leaks the name.
  const pass = buildPass();
  pass.boardingPass.secondaryFields = [
    { key: 'date', label: 'Date', value: '2026-03-01' },
    { key: 'pax', label: 'PAX', value: 'JOHN DOE' },
  ];
  const zip = writeZip([{ name: 'pass.json', data: encoder.encode(JSON.stringify(pass, null, 2)) }]);
  const out = await parsePass('pass.pkpass', zip, OPTIONS);
  const names = out.redactions.filter(row => row.kind === 'name');
  assert.ok(names.length >= 1, 'the pax field is counted as a redaction, got ' + out.redactions.length);
  assert.ok(!out.text.includes('JOHN DOE'), 'the masked file text keeps no trace of the name');
  for (const segment of out.segments) {
    assert.ok(!segment.text.includes('JOHN DOE'), 'the readable excerpt keeps no trace of the name');
    assert.ok(!segment.text.includes('PAX'), 'the pax field itself is not part of the excerpt');
    for (const span of segment.spans || []) {
      assert.ok(!span.quote.includes('JOHN'), 'no span quotes the name');
      assert.ok(!String(span.value).includes('JOHN'), 'no span value carries the name');
    }
  }
});

test('a .pkpass passenger name repeated twice in the file is masked at both places', async () => {
  // A pass can repeat the traveller's name in several fields. Only the first
  // occurrence used to be masked; every occurrence must be.
  const pass = buildPass();
  pass.boardingPass.secondaryFields = [
    { key: 'date', label: 'Date', value: '2026-03-01' },
    { key: 'pax', label: 'PAX', value: 'JOHN DOE' },
    { key: 'note', label: 'Note', value: 'Guest JOHN DOE' },
  ];
  const zip = writeZip([{ name: 'pass.json', data: encoder.encode(JSON.stringify(pass, null, 2)) }]);
  const out = await parsePass('pass.pkpass', zip, OPTIONS);
  assert.ok(!out.text.includes('JOHN DOE'), 'both occurrences are masked in the file text');
  assert.ok(!out.text.includes('JOHN'), 'not even a fragment survives the file text');
  for (const segment of out.segments) {
    assert.ok(!segment.text.includes('JOHN DOE'), 'the readable excerpt keeps no trace of the name');
    for (const span of segment.spans || []) assert.ok(!span.quote.includes('JOHN'), 'no span quotes either occurrence');
  }
});

test('a .pkpass passenger name behind a "*name*" key or label is redacted, never rendered', async () => {
  // NAME_LABEL_TOKEN is anchored to whole tokens, so "firstName", "First
  // Name", "fullName", "givenName", "travelerName" and "nameEn" only carry
  // "name" as a substring. A pass parser that drops the substring rule leaks
  // the traveller's name through exactly the field names real passes use.
  const pass = buildPass();
  pass.boardingPass.secondaryFields = [
    { key: 'date', label: 'Date', value: '2026-03-01' },
    { key: 'firstName', label: 'First Name', value: 'JOHN DOE' },
    { key: 'lastName', label: 'Last Name', value: 'JANE ROE' },
    { key: 'fullName', label: 'Full Name', value: 'ALICE BLUE' },
    { key: 'givenName', label: 'Given Name', value: 'BOB GREEN' },
    { key: 'travelerName', label: 'Traveler', value: 'CAROL GREY' },
    { key: 'nameEn', label: 'Name (EN)', value: 'DAVE BLACK' },
    { key: 'flight', label: 'Flight', value: 'MU5101' },
  ];
  const zip = writeZip([{ name: 'pass.json', data: encoder.encode(JSON.stringify(pass, null, 2)) }]);
  const out = await parsePass('pass.pkpass', zip, OPTIONS);
  const names = out.redactions.filter(row => row.kind === 'name');
  assert.ok(names.length >= 6, 'every *name* field is counted as a redaction, got ' + names.length);
  const values = ['JOHN DOE', 'JANE ROE', 'ALICE BLUE', 'BOB GREEN', 'CAROL GREY', 'DAVE BLACK'];
  const fragments = ['JOHN', 'JANE', 'ALICE', 'BOB', 'CAROL', 'DAVE'];
  for (const value of values) {
    assert.ok(!out.text.includes(value), 'the masked file text keeps no trace of ' + value);
  }
  for (const fragment of fragments) {
    assert.ok(!out.text.includes(fragment), 'not even a fragment survives the file text: ' + fragment);
  }
  for (const segment of out.segments) {
    for (const value of values) {
      assert.ok(!segment.text.includes(value), 'the readable excerpt keeps no trace of ' + value);
    }
    for (const span of segment.spans || []) {
      for (const fragment of fragments) {
        assert.ok(!span.quote.includes(fragment), 'no span quotes a masked name: ' + fragment);
        assert.ok(!String(span.value).includes(fragment), 'no span value carries a masked name: ' + fragment);
      }
    }
  }
});

test('a .pkpass without pass.json is refused with a named error', async () => {
  const zip = writeZip([{ name: 'manifest.json', data: encoder.encode('{}') }]);
  await assert.rejects(() => parsePass('bad.pkpass', zip, OPTIONS), error => {
    assert.ok(error instanceof CaptureFileError);
    assert.equal(error.code, 'capture_pass_missing');
    return true;
  });
});

test('a .pkpass whose pass.json is not JSON is refused', async () => {
  const zip = writeZip([{ name: 'pass.json', data: encoder.encode('not json') }]);
  await assert.rejects(() => parsePass('bad.pkpass', zip, OPTIONS), error => {
    assert.equal(error.code, 'capture_pass_invalid');
    return true;
  });
});

test('a .pkpass with no boardingPass reports no segments, not an error', async () => {
  const zip = writeZip([{ name: 'pass.json', data: encoder.encode(JSON.stringify({ formatVersion: 1 })) }]);
  const out = await parsePass('coupon.pkpass', zip, OPTIONS);
  assert.equal(out.segments.length, 0);
  assert.ok(out.warnings.some(w => w.includes('boardingPass')));
});

test('a .pkpass above the file cap is refused before unzip', async () => {
  const big = new Uint8Array(FILE_LIMITS.bytes + 1);
  await assert.rejects(() => parsePass('big.pkpass', big, OPTIONS), error => {
    assert.equal(error.code, 'capture_too_large');
    return true;
  });
});

test('a DEFLATE .pkpass (a real Apple Wallet file is deflated) parses identically', async () => {
  // Built with Python's zipfile: the same tool that writes real pass archives.
  const dir = mkdtempSync(join(tmpdir(), 'pkpass-'));
  const path = join(dir, 'pass.pkpass');
  const passPath = join(dir, 'pass.json');
  writeFileSync(passPath, JSON.stringify(buildPass(), null, 2));
  execFileSync('python3', ['-c', `import zipfile
with zipfile.ZipFile(${JSON.stringify(path)}, 'w', zipfile.ZIP_DEFLATED) as z:
    z.write(${JSON.stringify(passPath)}, 'pass.json')
`]);
  const bytes = readFileSync(path);
  const out = await parsePass('real.pkpass', bytes, OPTIONS);
  assert.equal(out.segments[0].status, 'ready');
  assert.equal(out.segments[0].fields.from, 'PVG');
  assert.equal(out.segments[0].fields.to, 'LHR');
});

test('an unknown extension is refused by the entry point', async () => {
  await assert.rejects(() => parseCaptureFile('file.txt', encoder.encode('x'), OPTIONS), error => {
    assert.equal(error.code, 'capture_format_unknown');
    return true;
  });
});

test('the entry point routes by extension', async () => {
  const ics = await parseCaptureFile('a.ics', encoder.encode(icsFixture), OPTIONS);
  assert.equal(ics.format, 'ics');
  const zip = writeZip([{ name: 'pass.json', data: encoder.encode(JSON.stringify(buildPass())) }]);
  const pkpass = await parseCaptureFile('a.pkpass', zip, OPTIONS);
  assert.equal(pkpass.format, 'pkpass');
});

// --- ZIP reader hardening ---------------------------------------------------

test('readZipAuto inflates DEFLATE entries and checks sizes and CRC', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'zip-'));
  const path = join(dir, 'deflated.zip');
  writeFileSync(path, '');
  execFileSync('python3', [
    '-c',
    `import zipfile
with zipfile.ZipFile(${JSON.stringify(path)}, 'w', zipfile.ZIP_DEFLATED) as z:
    z.writestr('a.txt', 'hello deflate')
    z.writestr('b.bin', bytes(range(256)) * 8)
`,
  ]);
  const entries = await readZipAuto(readFileSync(path));
  assert.equal(entries.length, 2);
  const a = entries.find(entry => entry.name === 'a.txt');
  assert.equal(new TextDecoder().decode(a.data), 'hello deflate');
  const b = entries.find(entry => entry.name === 'b.bin');
  assert.equal(b.data.length, 256 * 8);
  assert.equal(b.data[255], 255);
});

test('readZipAuto refuses an entry that expands beyond the ceiling', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bomb-'));
  const path = join(dir, 'bomb.zip');
  execFileSync('python3', [
    '-c',
    `import zipfile
with zipfile.ZipFile(${JSON.stringify(path)}, 'w', zipfile.ZIP_DEFLATED) as z:
    z.writestr('bomb.bin', b'0' * (4 * 1024 * 1024))
`,
  ]);
  await assert.rejects(
    () => readZipAuto(readFileSync(path), { maxEntryBytes: 1024 * 1024, maxTotalBytes: 1024 * 1024 }),
    // Either rejection is correct: the declared size is now checked before
    // the entry data is copied (S2), and the inflated size is still checked
    // after decompression for an entry that declares less than it expands to.
    /exceeds the size limit|beyond the (size|total) limit/,
  );
});

test('readZipAuto refuses a corrupt CRC', async () => {
  const name = 'a.txt';
  const zip = writeZip([{ name, data: encoder.encode('hello') }]);
  // The data starts after the local header (30) and the entry name.
  const dataAt = 30 + name.length;
  zip[dataAt] ^= 0xff; // flip a byte inside the stored entry's data
  await assert.rejects(() => readZipAuto(zip), /CRC/);
});

test('readZipAuto handles a Uint8Array view with a non-zero byteOffset', async () => {
  const zip = writeZip([{ name: 'a.txt', data: encoder.encode('hello') }]);
  // A File.arrayBuffer() slice can hand the reader a view, not a fresh buffer.
  const padded = new Uint8Array(zip.length + 64);
  padded.set(zip, 64);
  const view = padded.subarray(64);
  const entries = await readZipAuto(view);
  assert.equal(new TextDecoder().decode(entries[0].data), 'hello');
});

test('readZipAuto refuses too many entries', async () => {
  const entries = [];
  for (let i = 0; i < 70; i++) entries.push({ name: 'f' + i + '.txt', data: encoder.encode('x') });
  const zip = writeZip(entries);
  await assert.rejects(() => readZipAuto(zip, { maxEntries: 64 }), /too many entries/);
});

test('readZipAuto rejects a huge declared entry count before copying entry data', async () => {
  // Adversarial archive: 1500 central-directory records all pointing at the
  // same 1 MiB stored entry. Reading it entry by entry would copy the 1 MiB
  // 1500 times (~1.5 GB) before noticing the entry-count ceiling; the
  // ceiling is checked up front, before any entry data is copied, so the
  // rejection must happen with a bounded heap footprint.
  const data = new Uint8Array(1024 * 1024).fill(0x41);
  const base = writeZip([{ name: 'a.bin', data }]);
  const bdv = new DataView(base.buffer, base.byteOffset, base.byteLength);
  let baseEocd = -1;
  for (let at = base.length - 22; at >= 0; at -= 1) {
    if (bdv.getUint32(at, true) === 0x06054b50) { baseEocd = at; break; }
  }
  const centralAt = bdv.getUint32(baseEocd + 16, true);
  const record = base.subarray(centralAt, base.length - 22); // one central record
  const count = 1500;
  const hostile = new Uint8Array(centralAt + record.length * count + 22);
  hostile.set(base.subarray(0, centralAt), 0); // the local header plus the 1 MiB entry
  for (let i = 0; i < count; i += 1) hostile.set(record, centralAt + record.length * i);
  const hdv = new DataView(hostile.buffer);
  const eocdAt = hostile.length - 22;
  hdv.setUint32(eocdAt, 0x06054b50, true); // end-of-central-directory signature
  hdv.setUint16(eocdAt + 4, 0, true); // disk number
  hdv.setUint16(eocdAt + 6, 0, true); // central directory start disk
  hdv.setUint16(eocdAt + 8, count, true); // entries on this disk
  hdv.setUint16(eocdAt + 10, count, true); // total entries
  hdv.setUint32(eocdAt + 12, record.length * count, true); // central directory size
  hdv.setUint32(eocdAt + 16, centralAt, true); // central directory offset
  const heapBefore = process.memoryUsage().heapUsed;
  await assert.rejects(() => readZipAuto(hostile), /too many entries/);
  // Generous bound: nowhere near the 1500 x 1 MiB the old code copied first.
  const growth = process.memoryUsage().heapUsed - heapBefore;
  assert.ok(growth < 32 * 1024 * 1024, 'heap grew ' + growth + ' bytes; entry data was copied before rejection');
});

test('readZipAuto rejects entry sizes above the ceiling before copying entry data', async () => {
  // Adversarial archive: 64 central-directory records (at the entry ceiling)
  // all pointing at the same 5,141,603-byte stored entry, so the archive
  // itself stays under the 5 MB file cap. Copying each record's data before
  // checking the size ceilings would allocate ~64 x 5 MiB (~312 MB RSS,
  // measured) before the rejection; the declared-size ceilings run before
  // any slice, so the rejection must happen with a bounded heap footprint.
  // The limits are the capture path's own FILE_LIMITS, unchanged.
  const data = new Uint8Array(5141603).fill(0x41);
  const base = writeZip([{ name: 'a.bin', data }]);
  const bdv = new DataView(base.buffer, base.byteOffset, base.byteLength);
  let baseEocd = -1;
  for (let at = base.length - 22; at >= 0; at -= 1) {
    if (bdv.getUint32(at, true) === 0x06054b50) { baseEocd = at; break; }
  }
  const centralAt = bdv.getUint32(baseEocd + 16, true);
  const record = base.subarray(centralAt, base.length - 22); // one central record
  const count = 64;
  const hostile = new Uint8Array(centralAt + record.length * count + 22);
  hostile.set(base.subarray(0, centralAt), 0); // the local header plus the stored entry
  for (let i = 0; i < count; i += 1) hostile.set(record, centralAt + record.length * i);
  const hdv = new DataView(hostile.buffer);
  const eocdAt = hostile.length - 22;
  hdv.setUint32(eocdAt, 0x06054b50, true); // end-of-central-directory signature
  hdv.setUint16(eocdAt + 4, 0, true); // disk number
  hdv.setUint16(eocdAt + 6, 0, true); // central directory start disk
  hdv.setUint16(eocdAt + 8, count, true); // entries on this disk
  hdv.setUint16(eocdAt + 10, count, true); // total entries
  hdv.setUint32(eocdAt + 12, record.length * count, true); // central directory size
  hdv.setUint32(eocdAt + 16, centralAt, true); // central directory offset
  assert.ok(hostile.length <= 5 * 1024 * 1024, 'the archive stays under the 5 MB file cap');
  const heapBefore = process.memoryUsage().heapUsed;
  await assert.rejects(
    () => readZipAuto(hostile, { maxEntries: FILE_LIMITS.zipEntries, maxEntryBytes: FILE_LIMITS.entryBytes, maxTotalBytes: FILE_LIMITS.totalBytes }),
    /exceeds the size limit/,
  );
  // Generous bound: nowhere near the ~312 MB the old code copied first.
  const growth = process.memoryUsage().heapUsed - heapBefore;
  assert.ok(growth < 32 * 1024 * 1024, 'heap grew ' + growth + ' bytes; entry data was copied before rejection');
});

test('readZipAuto refuses path-traversal entry names', async () => {
  // writeZip writes what it is given; a hostile archive is built by hand here
  // by renaming an entry in a valid archive the writer produced.
  const build = names => {
    const entries = names.map(name => ({ name, data: encoder.encode('x') }));
    return writeZip(entries);
  };
  const cases = [
    ['../evil.txt'],
    ['pass/../pass.json'],
    ['/absolute/pass.json'],
    ['C:\\\\windows\\\\evil'],
    ['..'],
    ['a/../../b.txt'],
  ];
  for (const names of cases) {
    await assert.rejects(() => readZipAuto(build(names)), /not a safe archive path/, JSON.stringify(names));
  }
});

test('readZipAuto accepts well-formed subdirectory names', async () => {
  const zip = writeZip([
    { name: 'pass.json', data: encoder.encode('{}') },
    { name: 'icons/icon.png', data: encoder.encode('png') },
  ]);
  const entries = await readZipAuto(zip);
  assert.deepEqual(entries.map(entry => entry.name), ['pass.json', 'icons/icon.png']);
});

// --- End-to-end through the #65 pipeline -------------------------------------

function blankState() {
  return { flights: [], drafts: [], artifacts: [], changeSets: [], audit: [] };
}

test('an .ics leg flows through plan and file as a proposal with evidence', async () => {
  const parsed = parseCalendar('trip.ics', encoder.encode(icsFixture), OPTIONS);
  const state = blankState();
  const plan = planIngest(state, parsed, { airports: AIRPORTS });
  assert.equal(plan.items.length, 1);
  assert.equal(plan.added, 1);
  const filed = fileIngest(state, plan);
  assert.equal(filed.outcome, 'proposed');
  assert.equal(filed.changeSet.items.length, 1);
  assert.equal(filed.changeSet.items[0].evidenceIds.length, 1);
  assert.ok(state.artifacts.length === 0);
  assert.equal(filed.state.artifacts.length, 1);
  assert.equal(filed.state.drafts.length, 1);
  // Drafts carry the file-span provenance.
  assert.ok(filed.state.drafts[0].provenance.length > 0);
  assert.equal(filed.state.drafts[0].artifactIds[0], parsed.artifact.id);
});

test('filing the same .ics twice files nothing the second time', async () => {
  const parsed = parseCalendar('trip.ics', encoder.encode(icsFixture), OPTIONS);
  const state = blankState();
  const first = fileIngest(state, planIngest(state, parsed, { airports: AIRPORTS }));
  const second = fileIngest(first.state, planIngest(first.state, parsed, { airports: AIRPORTS }));
  assert.equal(first.outcome, 'proposed');
  assert.equal(second.outcome, 'duplicate');
  assert.equal(second.state.changeSets.length, first.state.changeSets.length);
});

test('a .pkpass with no route stays a needs-input draft, never a guess', async () => {
  const pass = { boardingPass: { transitType: 'Air', headerFields: [{ key: 'flight', label: 'Flight', value: 'AA 100' }] } };
  const zip = writeZip([{ name: 'pass.json', data: encoder.encode(JSON.stringify(pass)) }]);
  const out = await parsePass('noroute.pkpass', zip, OPTIONS);
  const segment = out.segments[0];
  assert.equal(segment.status, 'needs_input');
  assert.ok(!segment.fields.from);
  assert.ok(!segment.fields.to);
  const state = blankState();
  const plan = planIngest(state, out, { airports: AIRPORTS });
  assert.equal(plan.items.length, 0);
  assert.equal(plan.drafts.length, 1);
  assert.equal(plan.needsInput, 1);
});
