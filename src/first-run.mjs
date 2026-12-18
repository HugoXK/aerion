// The path from an empty archive to the first lit collection.
//
// This module holds rules and sentences only. The three cards describe doors
// that already exist — paste, import, add — and carry no sample flight, no
// placeholder number and no invented date, so an empty archive can never be
// read as one that already holds a leg. Nothing here writes to the archive,
// changes a state, lights a collection or touches a denominator: the first
// collection still unlocks only from a leg the traveller confirmed.
import { experiencedCarrier, isConfirmed } from './domain/semantics.mjs';

const TITLE = '从空档案到第一件收藏';
const LEAD = '这几条路都通向同一件事：先有一段你确认飞过的航程，收藏才会亮起。';

/** The three doors, in the order a traveller usually needs them. */
export const FIRST_RUN_CARDS = Object.freeze([
  Object.freeze({
    id: 'paste',
    door: 'ingest',
    title: '粘贴行程文字',
    body: '把行程单、确认短信或邮件里的文字贴进来。解析在本机完成，姓名、预订号、票号与常旅客号会先被遮蔽；结果先成为草稿和提案，你批准之后才写入航段。',
    action: '粘贴文字',
  }),
  Object.freeze({
    id: 'file',
    door: 'import',
    title: '导入已有记录',
    body: '选择 CSV 表格或 JSON 备份，先预览、再确认；没有映射的列会列出来提醒你。',
    action: '选择文件',
  }),
  Object.freeze({
    id: 'form',
    door: 'add',
    title: '逐段记录',
    body: '填写日期、出发与到达机场、航司和实际机型。保存为已飞之后，飞过的航司、机型和机场就会点亮。',
    action: '填写表单',
  }),
]);

// A proposal that still waits for a decision. An applied or rejected one is
// decided: the first has written a leg, the second has left the archive as
// empty as it was.
const OPEN_PROPOSAL = new Set(['proposed', 'approved', 'conflicted']);

/** Where the archive lives, in the traveller's own words. */
export function storageSentence(mode) {
  if (mode === 'workspace') return '记录保存在你登录的工作区里，工作区成员都能看到；浏览器里不保存档案副本。';
  if (mode === 'node') return '记录保存在你连接的节点上，浏览器里另有一份离线只读缓存。';
  return '记录只保存在这台设备的浏览器里，不会自动上传。';
}

/**
 * Whether the first-run cards belong on the overview page, and what they say.
 * The cards are guidance for an archive that holds nothing yet, so anything
 * that means the traveller has already started — a leg, a draft, a proposal
 * waiting for a decision — hides them, and so does a dismissal, a read-only
 * member and an archive that is being shown offline without write access.
 */
export function firstRunView(archive, { mode = 'browser', readOnly = false } = {}) {
  const flights = archive?.flights?.length || 0;
  const drafts = archive?.drafts?.length || 0;
  const open = (archive?.changeSets || []).some(set => OPEN_PROPOSAL.has(set?.status));
  const dismissed = Boolean(archive?.settings?.firstRunDismissedAt);
  if (readOnly || flights || drafts || open || dismissed) return { visible: false };
  return { visible: true, title: TITLE, lead: LEAD, storage: storageSentence(mode), cards: FIRST_RUN_CARDS };
}

/**
 * The leg that turned an archive with no confirmed flight into one that has
 * one, or null when this change did not do that. When several legs are
 * confirmed at once the earliest dated one is named, and the archive's own
 * order breaks a tie.
 */
export function firstConfirmedLeg(before, after) {
  if ((before || []).some(isConfirmed)) return null;
  const confirmed = (after || []).filter(isConfirmed);
  if (!confirmed.length) return null;
  return confirmed.reduce((earliest, leg) => (!earliest || (leg.date || '') < (earliest.date || '') ? leg : earliest), null);
}

/**
 * What the first confirmed leg says, from the leg's own data only. An airport
 * name comes from the registry through `airportName`; every other value is
 * read off the leg, and a field the leg does not carry is reported as missing
 * rather than guessed. When the operating carrier was never recorded the
 * sentence says that the marketing carrier is shown, and why.
 */
export function firstLegSummary(leg, { airportName = () => '' } = {}) {
  const from = leg?.from || '';
  const to = leg?.to || '';
  const fromName = from ? airportName(from) || '' : '';
  const toName = to ? airportName(to) || '' : '';
  const carrier = experiencedCarrier(leg || {});
  const aircraft = leg?.aircraftActual || '';
  const date = leg?.date || '';
  const route = from && to ? from + '–' + to : '';
  const head = '第一段已确认航程：' + (route ? from + ' → ' + to : '机场未记录') + (fromName && toName ? '（' + fromName + ' → ' + toName + '）' : '');
  const carrierText = carrier.code
    ? (carrier.assumed ? '实际承运未记录，按票面航司 ' + carrier.code + ' 显示' : '承运航司 ' + carrier.code)
    : '承运航司未记录';
  const parts = [head, date || '日期未记录', carrierText, aircraft ? '机型 ' + aircraft : '机型未记录'];
  return {
    from,
    to,
    fromName,
    toName,
    date,
    carrier: carrier.code,
    carrierAssumed: carrier.assumed,
    aircraft,
    route,
    text: parts.join(' · ') + (route ? '。第一条航线 ' + route + ' 已画在地图上。' : '。'),
  };
}
