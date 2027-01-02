import { localDayOf, resolveDeparture } from './next-flight.mjs';

// A date determines which question is useful, never whether somebody flew.
export function reviewAction(leg, now) {
  if (!['unknown', 'scheduled'].includes(leg.status) ||
      leg.experience !== 'unconfirmed' ||
      !['unknown', 'exists', 'operated'].includes(leg.occurrence)) return null;
  const today = localDayOf(now);
  if (leg.date > today) {
    return leg.status === 'unknown' && leg.occurrence !== 'operated' ? 'scheduled' : null;
  }
  if (!leg.date || leg.arrivalDate > today) return null;
  const departure = resolveDeparture(leg);
  if (departure.instants.some(time => time >= now.getTime())) return null;
  if (leg.arrivalDate && leg.arrivalTime && leg.arrivalZone) {
    const arrival = resolveDeparture({date:leg.arrivalDate, departureTime:leg.arrivalTime, departureZone:leg.arrivalZone});
    if (!arrival.instants.length || arrival.instants.some(time => time >= now.getTime()) ||
        departure.instants.some(time => time >= arrival.instant)) return null;
  } else if ((leg.arrivalDate || leg.date) >= today) return null;
  return 'flown';
}

export function reviewCommand(leg, action, now) {
  if (!action || reviewAction(leg, now) !== action) throw Error('stale');
  return { action:'edit', id:leg.id, revision:leg.revision, fields:{status:action} };
}

export function mountReview({host, owner, scope, search, el, button, say, status, edit}) {
  const state = owner.state, epoch = owner.epoch;
  const live = () => !scope.signal.aborted && owner.state === state && owner.epoch === epoch &&
    !owner.preview && owner.canWrite();
  const summary = el('summary'), body = el('div');
  host.append(summary, body);
  let items = [], limit = 6, day, timer;
  const stale = () => status(say('行程有变化，请重新核对。','Trips changed. Review again.'), true);
  async function decide(leg, action, label) {
    if (!live()) return stale();
    const question = action === 'flown'
      ? say('确认你本人实际乘坐了这段航班？确认后将计入个人飞行记录。', 'Did you personally fly this leg? It will count in your flight history.')
      : say('将这个航班加入计划行程？', 'Add this flight to your plans?');
    if (!confirm(label + '\n' + question)) return;
    if (!live()) return stale();
    try {
      await owner.changeFlight(reviewCommand(leg, action, new Date()), epoch);
      status(action === 'flown' ? say('已确认乘坐，飞行护照已更新。', 'Travel confirmed. Passport updated.')
        : say('已加入计划行程。', 'Added to upcoming flights.'));
    } catch {
      status(say('未能确认保存结果，请刷新后核对。', 'Save unconfirmed. Reload and check.'), true);
    }
  }
  function draw() {
    body.replaceChildren();
    if (!host.open) return;
    for (const {leg, action} of items.slice(0,limit)) {
      const label = [leg.date, leg.flightNumber, leg.from + ' → ' + leg.to].filter(Boolean).join(' · ');
      const card = el('div', undefined, 'action-row');
      card.append(el('strong',label),
        button(action === 'flown' ? say('确认本人乘坐','Confirm I flew') : say('加入计划','Add to plans'),
          () => decide(leg,action,label)),
        button(say('核对详情','Review details'), () => live() ? edit(leg) : stale()));
      body.append(card);
    }
    if (items.length > limit) body.append(button(say('查看更多航段','More flights'), () => {
      const first = limit;
      limit += 6;
      draw();
      body.children[first]?.querySelector('button')?.focus();
    }));
  }
  function refresh() {
    clearTimeout(timer);
    if (!live() || document.hidden) return;
    const now = new Date();
    day = localDayOf(now);
    const next = new Date(now);
    next.setHours(24,0,0,0);
    const pending = [], future = [];
    for (const leg of state.flights) {
      const action = reviewAction(leg, now);
      if (action) (action === 'flown' ? pending : future).push({leg,action});
    }
    items = future.sort((a,b) => a.leg.date.localeCompare(b.leg.date))
      .concat(pending.sort((a,b) => b.leg.date.localeCompare(a.leg.date)));
    summary.textContent = say('待核对行程','Trips to review') + ' · ' + items.length;
    host.hidden = !items.length || Boolean(search.value.trim());
    draw();
    timer = setTimeout(refresh, next.getTime() - now.getTime());
  }
  host.ontoggle = () => {
    if (day !== localDayOf() || host.open) refresh();
    else draw();
  };
  scope.listen(search,'input', () => { host.hidden = !items.length || Boolean(search.value.trim()); });
  scope.listen(document,'visibilitychange',refresh);
  scope.add(() => clearTimeout(timer));
  refresh();
}
