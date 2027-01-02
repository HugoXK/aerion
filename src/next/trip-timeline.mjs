import { isConfirmed } from '../domain/semantics.mjs';
import { calendarEntry, openCalendar } from './flight-calendar.mjs';
import { localDayOf } from './next-flight.mjs';

const DAY = 86400000;
function joins(a, b, limit) {
  if (!a || a.backwards || b.backwards || a.leg.to !== b.leg.from ||
      a.leg.occurrence === 'diverted' || a.leg.status === 'diverted') return false;
  const arrival = a.leg.arrivalDate;
  if (arrival && arrival > b.leg.date) return false;
  if (a.end !== undefined && b.start !== undefined) {
    if (a.leg.arrivalZone !== b.leg.departureZone) return false;
    const gap = b.start - a.end;
    return gap > 0 && gap <= limit * DAY;
  }
  // Without a reliable clock, use different local dates only. Never turn
  // a date-only match into a transfer duration.
  const gap = Date.parse(b.leg.date) - Date.parse(arrival || a.leg.date);
  return gap > 0 && gap <= limit * DAY;
}

export function tripTimeline(flights, limit = 7) {
  const entries = flights.filter(f => f.occurrence !== 'cancelled').map(calendarEntry).filter(Boolean);
  // Keep local departure days as the primary key. A day with incomplete
  // times cannot support an ordering claim for a same-day connection.
  entries.sort((a,b) => a.leg.date.localeCompare(b.leg.date) ||
    (a.start ?? Infinity) - (b.start ?? Infinity));
  const uncertain = new Set();
  for (let i = 1; i < entries.length; i++) {
    const a = entries[i-1], b = entries[i];
    if (a.leg.date === b.leg.date && (b.start === undefined || a.start === b.start)) uncertain.add(a.leg.date);
  }
  const trips = [];
  let previous;
  for (const entry of entries) {
    let trip = trips.at(-1);
    if (!trip || trip.closed || uncertain.has(entry.leg.date) || uncertain.has(previous.leg.date) ||
        !joins(previous,entry,limit)) {
      trip = {legs:[],closed:false};
      trips.push(trip);
    }
    trip.legs.push(entry.leg);
    trip.closed = trip.legs.length > 1 && trip.legs[0].from === entry.leg.to;
    previous = entry;
  }
  return trips;
}

export function openTimeline({flights, airports, say, el, button, edit, downloadText, signal}) {
  if (signal.aborted) return;
  const dialog = el('dialog', undefined, 'leg-editor trip-timeline');
  const title = say('旅行时间线', 'Trip timeline');
  dialog.setAttribute('aria-label',title);
  const head = el('div',undefined,'action-row');
  head.append(el('h2',title), button(say('关闭','Close'), () => dialog.close()));
  const scope = el('select'), windowDays = el('select');
  scope.setAttribute('aria-label',say('旅行范围','Show trips'));
  windowDays.setAttribute('aria-label',say('最大停留间隔','Maximum gap'));
  for (const [key,name] of [['all',say('全部旅行','All trips')],['next',say('即将出发','Upcoming')],
      ['past',say('过往行程','Past departures')],['return',say('往返与环线','Round trips')]])
    scope.append(new Option(name,key));
  for (const d of [1,3,7,14,30])
    windowDays.append(new Option(say('间隔最多 '+d+' 天','Up to '+d+(d===1?' day':' days')+' apart'),String(d)));
  windowDays.value = '7';
  const filters = el('div',undefined,'action-row');
  filters.append(scope,windowDays);
  const count = el('p'), list = el('div');
  count.setAttribute('role','status');
  const more = button(say('更多旅行','More trips'), () => {
    const first = shown;
    appendPage();
    list.children[first]?.querySelector('summary')?.focus();
  });
  let groups, visible, shown;
  function appendPage() {
    for (const trip of visible.slice(shown,shown+10)) {
      const legs = trip.legs, first = legs[0], last = legs.at(-1);
      const details = el('details'), face = el('summary');
      const route = [first.from,...legs.map(leg=>leg.to)].join(' → ');
      const dates = first.date === last.date ? first.date : first.date + ' – ' + last.date;
      const kind = trip.closed ? say('往返','Round trip') : legs.length > 1 ? say('多程','Multi-city') : say('单程','One way');
      face.append(el('strong',route), el('small', dates+' · '+kind+' · '+say(legs.length+' 段',legs.length+' flights')));
      details.append(face);
      for (const leg of legs) {
        const line = el('div',undefined,'action-row');
        const state = isConfirmed(leg) ? say('已乘坐','Flown') :
          leg.status === 'scheduled' ? say('计划','Scheduled') : say('待确认','Unconfirmed');
        line.append(el('span',[leg.date,leg.departureTime,leg.flightNumber,leg.from+' → '+leg.to,state].filter(Boolean).join(' · ')));
        if (edit) line.append(button(say('查看航段','Review leg'), () => {
          dialog.close();
          if (!signal.aborted) edit(leg);
        }));
        details.append(line);
      }
      details.append(button(say('导出本次旅行日历','Export this trip'), () =>
        openCalendar({flights:legs,say,downloadText,signal})));
      if (legs.every(isConfirmed)) {
        const parent = el('div');
        parent.append(button(say('生成旅行回顾卡','Create trip card'), async () => {
          const {previewTrip} = await import('./trip-postcard.mjs');
          await previewTrip({legs, airports, parent, say, el, button, signal, downloadText});
        }));
        details.append(parent);
      }
      list.append(details);
      shown++;
    }
    more.hidden = shown >= visible.length;
  }
  function draw() {
    const today = localDayOf();
    const future = trip => trip.legs.some(f => f.date >= today);
    const ahead = groups.filter(future);
    const past = groups.filter(t => !future(t)).reverse();
    visible = scope.value === 'next' ? ahead : scope.value === 'past' ? past : [...ahead,...past];
    if (scope.value === 'return') visible = visible.filter(t => t.closed);
    count.textContent = say('共 '+visible.length+' 次旅行',visible.length+' trips');
    shown = 0;
    list.replaceChildren();
    appendPage();
  }
  scope.onchange = draw;
  windowDays.onchange = () => { groups = tripTimeline(flights,Number(windowDays.value)); draw(); };
  dialog.append(head,el('p',say('按相接机场和停留间隔分组。已取消和有争议的航段不显示。调整间隔不会改动档案。',
    'Grouped by connecting airports and gaps. Cancelled and disputed legs are hidden. Changing the gap leaves your archive unchanged.')),
    filters,count,list,more);
  windowDays.onchange();
  const dispose = () => { dialog.remove(); signal.removeEventListener('abort',dispose); };
  dialog.onclose = dispose;
  signal.addEventListener('abort',dispose,{once:true});
  document.body.append(dialog);
  dialog.showModal();
}
