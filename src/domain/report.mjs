// A data report: what a traveller says is stale or wrong about something the
// product shows. This module only builds the text and the link. The product
// has no feedback endpoint, so a report is something the traveller copies or
// opens as a pre-filled issue, and the text says which data it was written
// against. Nothing here touches the network, the ledger or storage, and no
// flight record ever enters a report.

export const REPORT_ENDPOINT = 'https://github.com/HugoXK/aerion/issues/new';
export const REPORT_NOTE_LIMIT = 500;

export const REPORT_REASONS = Object.freeze([
  ['stale', '数据过时', '条目已退役、已更名或与现状不符'],
  ['wrong', '数据有误', '代码、名称、制造商、家族、座位数或归属有误'],
  ['missing', '应有而没有', '这个条目应该出现在库里'],
  ['artwork', '素材有误或缺失', '图片不是这个条目，或缺少图片'],
]);

const KIND_LABELS = Object.freeze({ aircraft: '机型', airline: '航司', airport: '机场' });
const GENERAL = '整体数据';
const DATE = /^\d{4}-\d{2}(-\d{2})?$/;

/**
 * The report for one subject. `asOf` is the cutoff of the data the traveller
 * was looking at and `tier` names the dataset; an `asOf` that is not a date is
 * dropped rather than printed, so a report never carries a date the product
 * cannot stand behind.
 */
export function buildReport({ kind = '', code = '', name = '', reason = 'stale', note = '', asOf = '', tier = '' } = {}) {
  const chosen = REPORT_REASONS.find(([value]) => value === reason) || REPORT_REASONS[0];
  const label = KIND_LABELS[kind] || '条目';
  const subject = [String(code || '').trim(), name && name !== code ? String(name).trim() : ''].filter(Boolean).join(' · ');
  const text = String(note || '').trim().slice(0, REPORT_NOTE_LIMIT);
  const cutoff = DATE.test(String(asOf || '')) ? String(asOf) : '';
  // A report about the data as a whole names the whole data, not a placeholder.
  const what = subject ? `${label} ${subject}` : GENERAL;
  const title = `[数据反馈] ${what}：${chosen[1]}`;
  const body = [
    `条目：${what}`,
    `问题：${chosen[1]}（${chosen[2]}）`,
    cutoff ? `数据截止：${cutoff}${tier ? '（' + tier + '）' : ''}` : '数据截止：未标注',
    '',
    '说明：',
    text || '（未填写）',
    '',
    '—— 由 Aerion 应用内「报告数据问题」生成；不包含任何飞行记录。',
  ].join('\n');
  return { title, body, url: `${REPORT_ENDPOINT}?title=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}` };
}
