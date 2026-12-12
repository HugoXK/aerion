// Locale-safe formatting for user-facing values.
//
// The interface copy is currently zh-CN, but every number, percentage and
// timestamp must render the same on any host. Passing the locale explicitly
// avoids `toLocaleString()` picking up the browser or CI environment, which is
// how a value can silently change between "1,234" and "1.234". A future locale
// switch changes this constant and the copy catalogue, not the render sites.

export const APP_LOCALE = 'zh-CN';

export function formatNumber(value, locale = APP_LOCALE) {
  if (value == null || value === '') return '—';
  const number = Number(value);
  if (!Number.isFinite(number)) return '—';
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(number);
}

export function formatPercent(ratio, locale = APP_LOCALE, digits = 1) {
  if (ratio == null || ratio === '') return '未知';
  const number = Number(ratio);
  if (!Number.isFinite(number)) return '未知';
  return new Intl.NumberFormat(locale, {
    style: 'percent',
    minimumFractionDigits: digits,
    maximumFractionDigits: digits
  }).format(number);
}

export function formatDateTime(value, locale = APP_LOCALE) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '未知';
  return new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(date);
}

export function formatClock(value, locale = APP_LOCALE) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '未知';
  return new Intl.DateTimeFormat(locale, {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(date);
}

export function textDirection(locale = APP_LOCALE) {
  return /^(ar|he|fa|ur)(-|$)/i.test(locale) ? 'rtl' : 'ltr';
}
