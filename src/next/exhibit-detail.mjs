import { activeAircraftRegistry, activeAirlineRegistry, loadRegistries } from '../domain/registry.mjs';
import { libraryEntity, libraryAddresses, libraryLabel, loadLibrary } from '../domain/library.mjs';
import { assetFor } from '../domain/assets.mjs';
import { isConfirmed } from '../domain/semantics.mjs';
import { ensureAssets } from './airframe.mjs';

// A marketing code is not proof of who flew the aircraft. Keep both roles
// visible, count each leg once and never unlock a planned type.
export function exhibitHistory(kind, codes, flights) {
  const aircraft = activeAircraftRegistry();
  const operator = activeAirlineRegistry();
  const marketing = activeAirlineRegistry('marketing');
  const matches = (reg, code) => code && codes.some(c => reg.resolve(c) === reg.resolve(code));
  const rows = [];
  for (const f of flights) {
    const confirmed = isConfirmed(f);
    let role = '';
    if (kind === 'aircraft') {
      if (!matches(aircraft, f.aircraftActual || (!confirmed && f.aircraftPlanned))) continue;
    } else if (kind === 'airport') {
      if (!codes.includes(f.from) && !codes.includes(f.to)) continue;
    } else if (operator.pick(f).some(c => matches(operator, c))) {
      role = operator.assumed(f) ? 'assumed' : 'operator';
    } else if (marketing.pick(f).some(c => matches(marketing, c))) role = 'marketing';
    else continue;
    rows.push({ f, confirmed, role });
  }
  return rows.sort((a, b) => b.f.date.localeCompare(a.f.date));
}

export async function showExhibit(ctx) {
  const { detail: { kind, id }, body, active, say, el, append, button, link, locale, flightRow,
    flights, airports, request, advanced } = ctx;
  const byId = kind !== 'airport' && /^Q[0-9]+$/.test(id);
  await Promise.allSettled([loadRegistries(), ensureAssets(), byId && loadLibrary()]);
  if (!active()) return;
  const entity = byId && libraryEntity(kind, id);
  const codes = byId ? libraryAddresses(kind, entity) : [id.toUpperCase()];
  const type = kind === 'aircraft' && activeAircraftRegistry().type(codes[0]);
  const carrier = kind === 'airline' && activeAirlineRegistry().airline(codes[0]);
  const airport = kind === 'airport' && airports.get(codes[0]);
  const code = type?.code || carrier?.code || codes[0];
  const name = entity?.names?.[locale] || libraryLabel(entity) || type?.name || carrier?.name || airport?.[1];
  const label = { aircraft: say('机型', 'Aircraft'), airline: say('航空公司', 'Airline'), airport: say('机场', 'Airport') };
  body.replaceChildren(el('small', [label[kind], type?.manufacturer, type?.family, carrier?.country,
    byId && codes.join(' / ')].filter(Boolean).join('  ·  ')), el('h2', name || say('名称未知', 'Name unavailable')));
  if (code && kind !== 'airport') {
    const art = assetFor(kind, code);
    if (art.state === 'ready' && art.src?.startsWith('assets/')) {
      const img = el('img');
      img.alt = name || code;
      const figure = append(el('figure'), append(el('div', undefined,
        'plate' + (art.mirror ? ' mirror' : '') + (art.tone === 'light' ? ' inverse' : '')), img));
      img.onerror = () => figure.remove();
      img.src = art.src;
      if (art.attribution) figure.append(el('figcaption', art.attribution));
      body.append(figure);
    }
  }
  const history = exhibitHistory(kind, codes, flights);
  const roles = { assumed: say('推定承运', 'Assumed operator'), operator: say('承运', 'Operator'),
    marketing: say('仅营销', 'Marketing only') };
  if (!codes.length) body.append(el('p', say('缺少唯一对应代码，未关联个人记录。', 'No unique code to match personal records.')));
  else {
    for (const confirmed of [true, false]) {
      const rows = history.filter(row => row.confirmed === confirmed);
      if (!confirmed && !rows.length) continue;
      body.append(el('h3', (confirmed ? say('已确认航段', 'Confirmed legs') : say('未确认 · 不计入体验', 'Unconfirmed · not counted')) + ' · ' + rows.length));
      if (!rows.length) body.append(el('p', say('还没有确认乘坐的记录。', 'No confirmed journeys yet.')));
      const list = el('div');
      let offset = 0;
      const more = button(say('显示更多', 'Show more'), draw);
      function draw() {
        for (const { f, role } of rows.slice(offset, offset + 10)) {
          const row = flightRow(f);
          if (role) row.firstChild.append(el('small', roles[role]));
          list.append(row);
        }
        offset += 10;
        more.hidden = offset >= rows.length;
      }
      draw();
      body.append(list, more);
    }
  }
  const observation = el('p', undefined, 'muted');
  observation.setAttribute('aria-live', 'polite');
  body.append(observation, link(say('高级报告（经典版）', 'Advanced report (Classic)'), advanced));
  if (!request || !code || !/^[A-Z0-9]{2,5}$/.test(code) || (!type && !carrier && !airport)) return;
  try {
    const data = await request('intelligence/' + kind + '?code=' + encodeURIComponent(code));
    if (!active()) return;
    const count = data.summary?.observations;
    if (data.month && Number.isSafeInteger(count) && count > 0) {
      observation.textContent = data.month + ' · ' + say('历史观测行数 ', 'Historical observations ') +
        count.toLocaleString(locale) + say('（非实时班表）', ' (not a live schedule)');
    } else observation.textContent = say('暂无匹配的历史观测。', 'No matching historical observations.');
  } catch {
    if (active()) observation.textContent = say('历史观测暂不可用。', 'Historical observations unavailable.');
  }
}
