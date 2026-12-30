import { buildSnapshot } from '../profile.mjs';
import { validateSnapshot, serializeSnapshot, snapshotView } from '../profile-schema.mjs';
import { loadRegistries } from '../domain/registry.mjs';
import { isConfirmed } from '../core.mjs';
import { stats } from '../domain/collection.mjs';

// This renderer and the download only receive the validated public projection.
function preview(dto, { el, append, say, number, button }) {
  validateSnapshot(dto);
  const publicView = snapshotView(dto);
  const box = append(el('details', undefined, 'passport-preview'),
    el('summary', say('预览公开快照', 'Preview public snapshot')),
    el('p', say('仅预览，未发布。文件包含下列统计和代码列表，不含个人航段。', 'Preview only. The file contains these totals and code lists, without individual journeys.')));
  const labels = { flights: say('已确认航段', 'Confirmed legs'), airports: say('机场', 'Airports'),
    airlines: say('承运航司', 'Operators'), aircraft: say('机型', 'Aircraft types'),
    families: say('机型家族', 'Aircraft families'), km: say('估算公里', 'Estimated km') };
  const pair = (name, value) => append(el('div', undefined, 'row'), el('span', name), el('strong', value));
  for (const { key, value } of publicView.summary) {
    const row = pair(labels[key], number(value));
    row.dataset.aggregate = key;
    box.append(row);
  }
  box.append(el('h3', say('目录覆盖', 'Catalogue coverage')));
  for (const [key, item] of Object.entries(dto.coverage)) {
    box.append(pair(labels[key], number(item.seen) + ' / ' + number(item.total)));
  }
  for (const group of publicView.collections) {
    box.append(el('h3', labels[group.key]), el('p', group.rows.map(({ code, count }) => code + ' × ' + number(count)).join(' · ') || '—'));
  }
  box.append(el('small', [dto.kind, 'v' + dto.snapshotVersion, dto.taxonomyVersion, dto.generatedAt].join(' · ')),
    el('p', say('内容一致性哈希（不验证身份）', 'Content consistency hash (no identity verification)')),
    el('p', say('行程由用户记录，公开快照不能作为乘机证明。', 'This snapshot contains personal records and cannot prove travel.')),
    el('code', dto.signature),
    button(say('下载公开快照', 'Download public snapshot'), () => {
      const a = el('a');
      a.href = URL.createObjectURL(new Blob([serializeSnapshot(dto)], { type: 'application/json' }));
      a.download = 'aerion.public.json';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    }));
  return box;
}

export async function passport(root, flights, airports, ctx) {
  const { el, append, say, number, link, glyph } = ctx;
  const data = stats(flights, airports);
  const missing = flights.filter(f => isConfirmed(f) && !f.aircraftActual).length;
  const card = el('section', undefined, 'passport-card');
  card.append(append(el('div', undefined, 'passport-seal'), glyph('passport'), el('span', say('私人档案', 'Private archive'))),
    el('strong', data.flights && data.unlocated === data.flights ? '—' : number(data.km)),
    el('span', say('公里 · 已确认航段估算距离', 'km · estimated across confirmed legs')));
  const grid = el('div', undefined, 'passport-grid');
  for (const [key, label] of [
    ['flights', say('已确认航段', 'Confirmed legs')], ['airports', say('机场', 'Airports')],
    ['countries', say('已知国家与地区', 'Known countries and regions')], ['airlines', say('承运航司（含推定）', 'Operators incl. inferred')],
    ['marketingAirlines', say('营销航司', 'Marketing airlines')], ['aircraft', say('实际机型', 'Actual aircraft types')],
  ]) grid.append(append(el('div'), el('strong', number(data[key])), el('span', label)));
  root.replaceChildren(card, grid);
  if (!data.flights) root.append(el('p', say('确认乘坐后，航段才会计入护照。', 'Confirm your first journey to start collecting.')),
    link(say('查看飞行档案', 'Review flights'), '#/flights'));
  root.append(el('p', [
    say('记录总数 ', 'Records ') + number(data.records), say('未确认 ', 'Unconfirmed ') + number(data.pending),
    say('实际机型未知 ', 'Unknown type ') + number(missing),
    say('未计入距离 ', 'Excluded from distance ') + number(data.unlocated),
  ].join('  ·  '), 'muted'));
  await loadRegistries();
  if (!root.isConnected) return;
  root.append(preview(buildSnapshot(flights, airports), ctx));
}
