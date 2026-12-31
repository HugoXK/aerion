import test from 'node:test';
import assert from 'node:assert/strict';
import { calendarFile, calendarEntry } from '../src/next/flight-calendar.mjs';

const leg = {
  id: 'private-id', status: 'unknown', flightNumber: 'CX367', from: 'PVG', to: 'HKG',
  date: '2025-05-01', departureTime: '07:30', departureZone: 'Asia/Shanghai',
  arrivalDate: '2025-05-01', arrivalTime: '10:00', arrivalZone: 'Asia/Hong_Kong',
  note: 'private-note', seat: '14C', revision: 4,
};
const before = Date.UTC(2025, 0, 1);

test('UTC crosses the date boundary, only future triggers survive and private data stays local', () => {
  const file = calendarFile([leg, leg], 90, before);
  assert.match(file, /DTSTART:20250430T233000Z\r\nDTEND:20250501T020000Z/);
  assert.match(file, /STATUS:TENTATIVE/);
  assert.match(file, /SEQUENCE:3/);
  assert.match(file, /TRIGGER:-PT90M/);
  assert.doesNotMatch(file, /private-id|private-note|14C/);
  assert.equal(file.match(/BEGIN:VEVENT/g).length, 1);
  assert.doesNotMatch(calendarFile([leg], 90, Date.UTC(2025, 3, 30, 23)), /VALARM/);
  assert.ok(file.endsWith('END:VCALENDAR\r\n'));
});

test('ambiguous, nonexistent or missing local clocks export as transparent dates without alerts', () => {
  for (const [date, departureTime] of [['2025-11-02', '01:30'], ['2025-03-09', '02:30'], ['2025-02-02', '']]) {
    const file = calendarFile([{ ...leg, date, departureTime, departureZone: 'America/New_York' }], 60, before);
    assert.match(file, /DTSTART;VALUE=DATE:/);
    assert.match(file, /TRANSP:TRANSPARENT/);
    assert.doesNotMatch(file, /DTEND|VALARM/);
  }
});

test('invalid arrivals, disputed or cancelled records and invalid alarms cannot generate misleading events', () => {
  const backwards = { ...leg, arrivalTime: '06:00' };
  assert.ok(calendarEntry(backwards).backwards);
  assert.doesNotMatch(calendarFile([backwards]), /DTEND/);
  assert.equal(calendarEntry({ ...leg, experience: 'disputed' }), null);
  assert.throws(() => calendarFile([{ ...leg, status: 'cancelled' }]));
  for (const alarm of [-1, 1.5, 10081]) assert.throws(() => calendarFile([leg], alarm));
});

test('UID is stable across edits, lines are folded by byte and text cannot inject an alarm', () => {
  const file = calendarFile([{ ...leg, flightNumber: '上海'.repeat(32) + '\r\nBEGIN:VALARM' }]);
  for (const line of file.split('\r\n')) assert.ok(Buffer.byteLength(line) <= 75);
  assert.doesNotMatch(file, /\r\nBEGIN:VALARM/);
  assert.equal(file.match(/UID:.*/)[0], calendarFile([leg]).match(/UID:.*/)[0]);
});
