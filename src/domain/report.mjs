// A data report: what a traveller says is stale or wrong about something the
// product shows. This module only builds the text, the link and the parts the
// text was written from. A report is something the traveller copies, opens as
// a pre-filled issue, or — on a node — hands to that node's operator; nothing
// here touches the network, the ledger or storage, and no flight record ever
// enters a report.

export const REPORT_ENDPOINT = 'https://github.com/HugoXK/aerion/issues/new';
// The lengths a node accepts (server/reports.py). The page clips to them, so
// what the preview shows is always what a node can store.
export const REPORT_SUBJECT_LIMIT = 160;
export const REPORT_NOTE_LIMIT = 500;
export const REPORT_TIER_LIMIT = 40;

export const REPORT_REASONS = Object.freeze([
  ['stale', '数据过时', '条目已退役、已更名或与现状不符'],
  ['wrong', '数据有误', '代码、名称、制造商、家族、座位数或归属有误'],
  ['missing', '应有而没有', '这个条目应该出现在库里'],
  ['artwork', '素材有误或缺失', '图片不是这个条目，或缺少图片'],
]);

const KIND_LABELS = Object.freeze({ aircraft: '机型', airline: '航司', airport: '机场' });
const GENERAL = '整体数据';
const DATE = /^\d{4}-\d{2}(-\d{2})?$/;

// A node counts characters the way Python does, one per code point. Clipping
// per code point keeps the two in agreement and never leaves half a pair.
const clipped = (value, limit) => Array.from(value).slice(0, limit).join('');

/**
 * The report for one subject. `asOf` is the cutoff of the data the traveller
 * was looking at and `tier` names the dataset; an `asOf` that is not a date is
 * dropped rather than printed, so a report never carries a date the product
 * cannot stand behind.
 *
 * `parts` is the same report as fields — the subject, the reason code, the
 * note, the cutoff and the dataset — so a node can store exactly the words the
 * traveller saw without parsing the body back apart.
 */
export function buildReport({ kind = '', code = '', name = '', reason = 'stale', note = '', asOf = '', tier = '' } = {}) {
  const chosen = REPORT_REASONS.find(([value]) => value === reason) || REPORT_REASONS[0];
  const label = KIND_LABELS[kind] || '条目';
  const subject = [String(code || '').trim(), name && name !== code ? String(name).trim() : ''].filter(Boolean).join(' · ');
  const text = clipped(String(note || '').trim(), REPORT_NOTE_LIMIT);
  const cutoff = DATE.test(String(asOf || '')) ? String(asOf) : '';
  const dataset = clipped(String(tier || '').trim(), REPORT_TIER_LIMIT);
  // A report about the data as a whole names the whole data, not a placeholder.
  const what = clipped(subject ? `${label} ${subject}` : GENERAL, REPORT_SUBJECT_LIMIT);
  const title = `[数据反馈] ${what}：${chosen[1]}`;
  const body = [
    `条目：${what}`,
    `问题：${chosen[1]}（${chosen[2]}）`,
    cutoff ? `数据截止：${cutoff}${dataset ? '（' + dataset + '）' : ''}` : '数据截止：未标注',
    '',
    '说明：',
    text || '（未填写）',
    '',
    '—— 由 Aerion 应用内「报告数据问题」生成；不包含任何飞行记录。',
  ].join('\n');
  return {
    title,
    body,
    url: `${REPORT_ENDPOINT}?title=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}`,
    parts: { subject: what, reason: chosen[0], note: text, asOf: cutoff, tier: dataset },
  };
}
