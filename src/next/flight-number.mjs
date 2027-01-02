// Keep the supplied zero padding for display. Compare only the numeric
// portion without padding, including for carriers such as 9C and B6.
const parts = /^([A-Z]{2,3}|[A-Z]\d|\d[A-Z])\s*[\u2010\u2011\u2013-]?\s*(\d{1,4})$/;

export function parseFlightNumber(value) {
  if (typeof value !== 'string') return;
  const match = parts.exec(value.normalize('NFKC').trim().toUpperCase());
  if (!match) return;
  const [, carrier, number] = match;
  return { code: carrier + number, identity: carrier + number.replace(/^0+(?=\d)/, '') };
}

export function numberIdentity(value = '') {
  return parseFlightNumber(value)?.identity ?? value.toUpperCase().replace(/\s/g, '');
}

// Strict, device-only shortcut. Do not reinterpret a research question,
// ambiguous numeric dates or multiple flight numbers as a booking.
export function quickFlight(text, now = new Date()) {
  const input = text.normalize('NFKC').trim().toUpperCase()
    .replace(/^(?:添加(?:航班)?|ADD(?: FLIGHT)?\s+)\s*/, '');
  const match = /(?:今天|明天|后天|昨天|TODAY|TOMORROW|YESTERDAY|\d{4}年\d{1,2}月\d{1,2}日|\d{4}-\d{1,2}-\d{1,2}|\d{4}\/\d{1,2}\/\d{1,2})/.exec(input);
  if (match && match.index && match.index + match[0].length !== input.length) return;
  const parsed = parseFlightNumber(match ? input.replace(match[0], '') : input);
  if (!parsed) return;
  const day = new Date(now);
  const token = match?.[0] || 'TODAY';
  if (/^\d/.test(token)) {
    const [year, month, date] = token.match(/\d+/g).map(Number);
    day.setFullYear(year,month-1,date);
    if (day.getFullYear() !== year || day.getMonth()+1 !== month || day.getDate() !== date) return;
  } else {
    const offsets = { '昨天':-1, YESTERDAY:-1, '今天':0, TODAY:0, '明天':1, TOMORROW:1, '后天':2 };
    day.setDate(day.getDate() + offsets[token]);
  }
  return {flightNumber:parsed.code, date:[day.getFullYear(),day.getMonth()+1,day.getDate()]
    .map(value => String(value).padStart(2,'0')).join('-')};
}
