import { numberIdentity as identity } from './flight-number.mjs';
import { flight } from '../core.mjs';
import { bookingStatus, localDayOf, zoneValid } from './next-flight.mjs';

// Dated operator data can corroborate a flight, never its passengers.
const fillable = ['from', 'to', 'marketingCarrier', 'operatingCarrier', 'departureTime', 'arrivalTime', 'arrivalDate', 'departureZone', 'arrivalZone',
  'aircraftPlanned', 'aircraftActual', 'registration'];
const normalize = value => value.trim().toUpperCase().replace(/ +/g, '');

// Only offer a zone the traveller has already recorded consistently for
// the same airport. A choice is never inferred from country or device time.
const zoneFields = [['from', 'departureZone'], ['to', 'arrivalZone']];
export function previousZones(flights) {
  const zones = new Map();
  for (const f of flights) {
    if (f.status === 'cancelled' || f.experience === 'disputed') continue;
    for (const [airport, key] of zoneFields) {
      const code = f[airport], zone = f[key];
      if (!code || !zone) continue;
      if (zones.has(code) && zones.get(code) !== zone) zones.set(code, null);
      else zones.set(code, zone);
    }
  }
  for (const [code, zone] of zones) {
    if (!zoneValid(zone)) zones.delete(code);
  }
  return zones;
}

export function previousRoutes(flights, number) {
  const routes = new Map();
  for (const f of flights) {
    if (!f.flightNumber || identity(f.flightNumber) !== identity(number) || f.status === 'cancelled') continue;
    const key = f.from + f.to;
    if (!routes.has(key) || routes.get(key).date < f.date)
      routes.set(key, { date: f.date, from: f.from, to: f.to });
  }
  return [...routes.values()].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 3);
}

export function addOccurrences(state, items, airports) {
  if (!Array.isArray(items) || items.length < 2 || items.length > 16) throw Error('Select segments');
  const keys = new Set(state.flights.map(f => [f.date, identity(f.flightNumber || ''), f.from, f.to].join('|')));
  const legs = items.map(item => {
    if (item.date !== items[0].date || item.flightNumber !== items[0].flightNumber || !item.flightNumber ||
        !item.source || item.operation === 'cancelled') throw Error('Different itinerary');
    const values = { date: item.date, flightNumber: item.flightNumber, status: bookingStatus(item.date, localDayOf()) };
    for (const key of fillable) if (item[key]) values[key] = item[key];
    const leg = flight(values, airports);
    const key = [leg.date, identity(leg.flightNumber), leg.from, leg.to].join('|');
    if (keys.has(key)) throw Error('Duplicate segment');
    keys.add(key);
    return leg;
  });
  return { state: { ...state, flights: state.flights.concat(legs) }, count: legs.length };
}

export function connectLookup({ controls, leg, request, flights, say, dialog, editable, add, status }) {
  const input = key => controls.get(key);
  const date = input('date'), number = input('flightNumber');
  const panel = document.createElement('div');
  panel.className = 'dated-flight';
  panel.setAttribute('aria-live', 'polite');
  (dialog.querySelector(".entry-days") || date.closest("label")).after(panel);
  const line = text => {
    const p = document.createElement('p');
    p.textContent = text;
    panel.append(p);
  };
  function action(text, run) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = text;
    button.onclick = run;
    panel.append(button);
  }
  const names = {
    from: say('始发', 'Origin'), to: say('目的地', 'Destination'),
    departureTime: say('计划出发', 'Scheduled departure'), arrivalTime: say('计划到达', 'Scheduled arrival'),
    marketingCarrier: say('销售航司', 'Marketing carrier'), operatingCarrier: say('承运航司', 'Operator'), arrivalDate: say('到达日期', 'Arrival date'),
    departureZone: say('出发时区', 'Departure zone'), arrivalZone: say('到达时区', 'Arrival zone'),
    aircraftPlanned: say('计划机型', 'Planned aircraft'), aircraftActual: say('实际机型', 'Actual aircraft'),
    registration: say('注册号', 'Registration'), status: say('航班状态', 'Flight status'),
  };
  const applied = new Map();
  let timer, generation = 0;
  const feedback = document.createElement('div');
  const automatic = key => applied.has(key) && input(key).value === applied.get(key);
  const hasRoute = () => ['from', 'to'].every(k => /^[A-Z]{3}$/.test(normalize(input(k).value))) &&
    normalize(input('from').value) !== normalize(input('to').value);
  let zones;
  const chosenZones = new Map();
  const reuse = document.createElement('div');
  reuse.className = 'dated-flight action-row';
  panel.after(reuse);
  function offerZones() {
    reuse.replaceChildren();
    reuse.hidden = true;
    if (!editable) return;
    for (const [airport, key] of zoneFields) {
      const code = normalize(input(airport).value);
      const chosen = chosenZones.get(key);
      if (chosen && chosen.code !== code) {
        if (input(key).value === chosen.zone) input(key).value = '';
        chosenZones.delete(key);
      }
      if (input(key).value || !/^[A-Z]{3}$/.test(code)) continue;
      zones ??= previousZones(flights);
      const zone = zones.get(code);
      if (!zone) continue;
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = say('沿用个人记录的时区', 'Reuse saved time zone') + ' · ' + code + ' · ' + zone;
      button.onclick = () => {
        if (!dialog.open || input(key).value || normalize(input(airport).value) !== code) return;
        input(key).value = zone;
        chosenZones.set(key, { code, zone });
        offerZones();
      };
      reuse.hidden = false;
      reuse.append(button);
    }
  }
  function clearApplied() {
    for (const [key, value] of applied) if (input(key).value === value) input(key).value = '';
    applied.clear();
  }
  const valid = id => dialog.open && dialog.isConnected && id === generation;
  function fill(match) {
    if (!editable || match.operation === 'cancelled') return;
    if (['from', 'to'].some(k => !automatic(k) && input(k).value && normalize(input(k).value) !== match[k])) {
      line(say('机场与记录不符，请先核对航段。', 'Check the route before applying these details.'));
      return;
    }
    // Replace the previous candidate as a unit. Keep every traveller edit.
    clearApplied();
    for (const [airport, key] of zoneFields) {
      const chosen = chosenZones.get(key);
      if (chosen && chosen.code !== match[airport]) {
        if (input(key).value === chosen.zone) input(key).value = '';
        chosenZones.delete(key);
      }
    }
    let count = 0;
    for (const key of fillable) {
      if (input(key).value || !match[key]) continue;
      input(key).value = match[key];
      applied.set(key, input(key).value);
      count++;
    }
    offerZones();
    feedback.replaceChildren();
    const message = document.createElement('p');
    message.textContent = count ? say('已补齐空白项，请核对后保存。', 'Missing details filled. Review before saving.')
      : say('已有内容均已保留。', 'Existing values kept.');
    feedback.append(message);
    if (count && !leg) {
      const save = document.createElement('button');
      save.type = 'button';
      save.textContent = say('保存航班记录', 'Save this record');
      save.onclick = () => date.form.requestSubmit();
      feedback.append(save);
    }
    panel.append(feedback);
  }
  function fallback(code) {
    if (leg || !editable) return;
    for (const previous of previousRoutes(flights, code)) {
      action(say('沿用个人记录的航线', 'Reuse saved route') + ' · ' + previous.date + ' · ' +
        previous.from + ' → ' + previous.to, () => fill(previous));
    }
  }
  function missing(data, code, id) {
    if (data.status === 'unavailable') {
      line(say('暂无当日航班数据，可手动记录。', 'No schedule available. Enter details manually.'));
    } else if (data.status === 'ambiguous') {
      line(say('无法确定唯一航段，请核对出发和到达机场。', 'Check the airports to identify the flight.'));
    } else if (data.dateAvailable === false) {
      line(say('暂未收录这一天的航班。', 'Flight data is unavailable for this date.'));
    } else {
      line(say('未查到匹配航班，请核对航班号和出发地当地日期。', 'Check the flight number and local departure date.'));
    }
    if (editable && data.alternate) {
      const { flightNumber, routes } = data.alternate;
      const compatible = routes.filter(route => ['from', 'to'].every(key =>
        !input(key).value || normalize(input(key).value) === route[key]));
      if (compatible.length) {
        line(say('同一航司的另一种代码有当天记录，请核对航线。',
          'Another airline code has records for this date. Check the route.'));
        action(say('改查航班 ', 'Look up ') + flightNumber + ' · ' +
          compatible.map(route => route.from + ' → ' + route.to).join(' / '), () => {
          if (!valid(id)) return;
          number.value = flightNumber;
          number.dispatchEvent(new Event('input', { bubbles: true }));
        });
      }
    }
    if (!leg && editable) {
      if (hasRoute() && data.dateAvailable !== false && data.status !== 'unavailable')
        action(say('按机场和日期查找航班', 'Find flights by route and date'), () => searchRoute());
      for (const hint of data.adjacent || []) {
        const route = hint.from + ' → ' + hint.to;
        action(say('改查 ', 'Check instead on ') + hint.date + ' · ' + route +
          (hint.departureTime ? ' · ' + hint.departureTime : ''), () => {
          if (!valid(id)) return;
          date.value = hint.date;
          date.dispatchEvent(new Event('change', { bubbles: true }));
          schedule();
        });
      }
    }
    fallback(code);
  }
  function searchRoute(offset = 0) {
    const id = ++generation;
    const query = { from: normalize(input('from').value), to: normalize(input('to').value), date: date.value, offset };
    panel.replaceChildren();
    line(say('正在查找航班…', 'Searching flights…'));
    request('flights/search', query).then(data => {
      if (!valid(id)) return;
      panel.replaceChildren();
      if (!data.matches.length) line(say('未找到当日航班，可手动填写。', 'No results. Enter a flight manually.'));
      for (const match of data.matches) {
        const label = [match.flightNumber, match.departureTime, '→', match.arrivalTime, match.source].join(' · ');
        if (match.operation === 'cancelled') line(label + say(' · 已取消', ' · Cancelled'));
        else action(label, () => {
          number.value = match.flightNumber;
          schedule();
          fill(match);
        });
      }
      if (offset) action(say('更早航班', 'Earlier flights'), () => searchRoute(offset - 10));
      if (data.next != null) action(say('更晚航班', 'Later flights'), () => searchRoute(data.next));
    }).catch(() => {
      if (valid(id)) { panel.replaceChildren(); action(say('重试查询', 'Retry search'), () => searchRoute(offset)); }
    });
  }
  async function run(id, code, day) {
    const saved = leg && code === normalize(leg.flightNumber || '') && day === leg.date;
    panel.replaceChildren();
    if (!request) {
      line(say('当前只能参考个人记录。', 'Only your own records are available.'));
      fallback(code);
      return;
    }
    line(say('正在核对当天航班…', 'Checking this date…'));
    try {
      const data = await request('flights/lookup', saved ? { id: leg.id } : { date: day, flightNumber: code });
      if (!valid(id)) return;
      panel.replaceChildren();
      if (!data.matches.length) {
        missing(data, code, id);
        return;
      }
      if (data.review) {
        const audit = data.review;
        if (audit.revision !== leg.revision) {
          line(say('档案已更新，请重新打开。', 'Reopen the updated record.'));
          return;
        }
        line(audit.outcome === 'route_matched' ? say('已保存的航线与当日记录一致。', 'Saved route matches the dated record.')
          : audit.outcome === 'conflict' ? say('已保存的字段有冲突 · ', 'Saved fields differ · ') +
            audit.conflicts.map(k => names[k]).join(' · ')
          : say('已保存的航线无法唯一匹配。', 'No unique match for the saved route.'));
        if (audit.unsupported.length) line(say('没有依据 · ', 'No evidence · ') + audit.unsupported.map(k => names[k]).join(' · '));
      }
      const operations = { cancelled: say('已取消', 'Cancelled'), diverted: say('备降', 'Diverted'),
        operated: say('已执行', 'Operated'), scheduled: say('计划', 'Scheduled'), unknown: say('待核实', 'Unverified') };
      const multi = add && editable && data.matches.length > 1 &&
        data.matches.every(m => m.flightNumber === data.matches[0].flightNumber) &&
        new Set(data.matches.map(m => m.from + m.to)).size === data.matches.length;
      const selected = new Set();
      for (const m of data.matches) {
        if (multi && m.operation !== 'cancelled') {
          const label = document.createElement('label'), choice = document.createElement('input');
          choice.type = 'checkbox';
          choice.onchange = () => { if (choice.checked) selected.add(m); else selected.delete(m); };
          label.append(choice, say('选入行程 ', 'Include ') + m.from + ' → ' + m.to);
          panel.append(label);
        }
        if (m.operatingFlightNumber && m.flightNumber !== m.operatingFlightNumber)
          line(say('销售航班 ', 'Marketed as ') + m.flightNumber + say(' · 实际承运 ', ' · Operated as ') + m.operatingFlightNumber);
        line([m.from + ' → ' + m.to, operations[m.operation], m.source].join(' · '));
        line(fillable.slice(2).filter(k => m[k]).map(k => names[k] + ' ' + m[k]).join(' · '));
        if (m.actualDeparture || m.actualArrival)
          line(say('实际时间 ', 'Actual times ') + (m.actualDeparture || '—') + ' → ' + (m.actualArrival || '—'));
        if (editable && saved && data.review?.outcome === 'conflict' &&
            m.from === leg.from && m.to === leg.to) {
          for (const key of data.review.conflicts.filter(k => fillable.includes(k))) {
            action(say('采用', 'Use') + ' ' + names[key] + ' · ' + m[key], () => {
              if (input('from').value !== m.from || input('to').value !== m.to) return;
              if (!confirm(names[key] + ' · ' + input(key).value + ' → ' + m[key])) return;
              input(key).value = m[key];
              offerZones();
              line(say('已修改草稿，保存后重新核对。', 'Draft changed. Save and reopen to check.'));
            });
          }
        }
        if (editable && !leg && data.matches.length === 1 && m.operation !== 'cancelled') fill(m);
        else if (editable && m.operation !== 'cancelled')
          action([say('补充空白项', 'Fill blanks'), m.from + ' → ' + m.to, m.departureTime, m.source]
            .filter(Boolean).join(' · '), () => fill(m));
      }
      if (multi) action(say('保存多段行程', 'Save multiple segments'), async () => {
        if (selected.size < 2) return line(say('请至少勾选两段。', 'Choose at least two segments.'));
        const items = data.matches.filter(m => selected.has(m));
        if (!confirm(say('仅按所选航段新建记录，不采用表单内其他修改。乘机状态待确认。', 'Create selected segments only. Other form edits will be discarded. Travel stays unconfirmed.') +
          '\n' + items.map(m => m.flightNumber + ' ' + m.from + ' → ' + m.to).join('\n'))) return;
        try {
          const result = await add(items);
          dialog.close();
          status(say('已新增 ' + result.count + ' 段。', 'Added ' + result.count + ' segments.'));
        } catch {
          status(say('请检查重复航段，刷新后核对保存结果。', 'Check duplicates and reload to confirm the save.'), true);
        }
      });
      line(say('航班记录无法证明本人乘坐。', 'Flight data does not establish passenger travel.'));
    } catch {
      if (!valid(id)) return;
      panel.replaceChildren();
      line(say('查询暂不可用。', 'Lookup unavailable.'));
      action(say('重试查询', 'Retry lookup'), schedule);
    }
  }
  function schedule() {
    const id = ++generation;
    clearTimeout(timer);
    clearApplied();
    offerZones();
    panel.replaceChildren();
    const code = normalize(number.value), day = date.value;
    if (!day || !/^(?:[A-Z]{2,3}|[A-Z][0-9]|[0-9][A-Z])[0-9]{1,4}$/.test(code)) {
      if (editable && !code && day && request && hasRoute()) {
        action(say('按机场和日期查找航班', 'Find flights by route and date'), () => searchRoute());
        return;
      }
      line(say('输入航班号和出发日期，自动查询当天航班。', 'Enter a flight number and departure date to look up the flight.'));
      return;
    }
    timer = setTimeout(() => run(id, code, day), 400);
  }
  function edited(event) {
    applied.delete(event.target.name);
    chosenZones.delete(event.target.name);
    if (['departureZone', 'arrivalZone'].includes(event.target.name)) offerZones();
    if (event.target === number || event.target === date ||
        ['from', 'to'].includes(event.target.name)) schedule();
  }
  dialog.addEventListener('route-selected', schedule);
  dialog.addEventListener('input', edited);
  schedule();
  return () => {
    generation++;
    clearTimeout(timer);
    dialog.removeEventListener('route-selected', schedule);
    dialog.removeEventListener('input', edited);
  };
}
