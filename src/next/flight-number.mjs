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
