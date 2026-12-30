// Dated operator data can corroborate a flight, never its passengers.
const fillable = ['from', 'to', 'operatingCarrier', 'departureTime', 'arrivalTime', 'arrivalDate',
  'aircraftPlanned', 'aircraftActual', 'registration'];
const normalize = value => value.trim().toUpperCase().replace(/ +/g, '');
const identity = value => normalize(value).replace(/^([A-Z]{2,3}|[0-9][A-Z]|[A-Z][0-9])0+(?=[0-9])/, '$1');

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

export function connectLookup({ controls, leg, request, flights, say, dialog, editable }) {
  const input = key => controls.get(key);
  const date = input('date'), number = input('flightNumber');
  const panel = document.createElement('div');
  panel.className = 'dated-flight';
  panel.setAttribute('aria-live', 'polite');
  date.closest('label').after(panel);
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
    operatingCarrier: say('承运航司', 'Operator'), arrivalDate: say('到达日期', 'Arrival date'),
    aircraftPlanned: say('计划机型', 'Planned aircraft'), aircraftActual: say('实际机型', 'Actual aircraft'),
    registration: say('注册号', 'Registration'), status: say('航班状态', 'Flight status'),
  };
  const applied = new Map();
  let timer, generation = 0;
  function clearApplied() {
    for (const [key, value] of applied) if (input(key).value === value) input(key).value = '';
    applied.clear();
  }
  const valid = id => dialog.open && dialog.isConnected && id === generation;
  function fill(match) {
    if (!editable) return;
    if (['from', 'to'].some(k => input(k).value && normalize(input(k).value) !== match[k])) {
      line(say('机场与记录不符，请先核对航段。', 'Check the route before applying these details.'));
      return;
    }
    let count = 0;
    for (const key of fillable) {
      if (input(key).value || !match[key]) continue;
      input(key).value = match[key];
      applied.set(key, input(key).value);
      count++;
    }
    line(count ? say('已补齐空白项，请核对后保存。', 'Missing details filled. Review before saving.')
      : say('已有内容均已保留。', 'Existing values kept.'));
    if (count && !leg) action(say('保存航班记录', 'Save this record'), () => date.form.requestSubmit());
  }
  function fallback(code) {
    if (leg || !editable) return;
    for (const previous of previousRoutes(flights, code)) {
      action(say('沿用个人记录的航线', 'Reuse saved route') + ' · ' + previous.date + ' · ' +
        previous.from + ' → ' + previous.to, () => fill(previous));
    }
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
        line(data.status === 'unavailable' ? say('暂无当日航班数据，可手动记录。', 'No schedule available. Enter details manually.')
          : say('没有可确认的匹配，记录将保留为自报。', 'No reliable match. Your entry remains self-reported.'));
        fallback(code);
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
      for (const m of data.matches) {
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
              line(say('已修改草稿，保存后重新核对。', 'Draft changed. Save and reopen to check.'));
            });
          }
        }
        if (editable && !leg && data.matches.length === 1 && m.operation !== 'cancelled') fill(m);
        else if (editable) action(say('补充空白项', 'Fill blanks') + ' · ' + m.from + ' → ' + m.to, () => fill(m));
      }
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
    panel.replaceChildren();
    const code = normalize(number.value), day = date.value;
    if (!day || !/^(?:[A-Z]{2,3}|[A-Z][0-9]|[0-9][A-Z])[0-9]{1,4}$/.test(code)) {
      line(say('输入航班号和出发日期，自动查询当天航班。', 'Enter a flight number and departure date to look up the flight.'));
      return;
    }
    timer = setTimeout(() => run(id, code, day), 400);
  }
  function edited(event) {
    if (event.target === number || event.target === date) schedule();
    else if (applied.has(event.target.name)) {
      applied.delete(event.target.name);
      if (['from','to'].includes(event.target.name)) clearApplied();
    }
  }
  dialog.addEventListener('input', edited);
  schedule();
  return () => {
    generation++;
    clearTimeout(timer);
    dialog.removeEventListener('input', edited);
  };
}
