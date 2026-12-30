import { resolveDeparture } from './next-flight.mjs';
import { sha256Hex } from '../profile-schema.mjs';

const timestamp = ms => new Date(ms).toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z';
const exact = result => result.instants.length === 1 ? result.instant : undefined;
const text = value => String(value).replace(/\\/g, '\\\\').replace(/[\r\n]+/g, ' ').replace(/[,;]/g, '\\$&');

export function calendarEntry(leg) {
  if (!leg.id || leg.status === 'cancelled' || leg.experience === 'disputed') return null;
  const departure = resolveDeparture(leg);
  if (departure.reason === 'missing-date') return null;
  const start = exact(departure);
  const end = exact(resolveDeparture({
    date: leg.arrivalDate, departureTime: leg.arrivalTime, departureZone: leg.arrivalZone,
  }));
  const route = [leg.flightNumber, leg.from, '→', leg.to].filter(Boolean).join(' ');
  return { leg, route, start, end: end > start ? end : undefined,
    backwards: end !== undefined && start !== undefined && end <= start };
}

// RFC 5545 folds at 75 octets including the continuation space.
function fold(line) {
  let result = '', bytes = 0;
  const encoder = new TextEncoder();
  for (const char of line) {
    const size = encoder.encode(char).length;
    if (bytes + size > 75) { result += '\r\n '; bytes = 1; }
    result += char;
    bytes += size;
  }
  return result;
}

export function calendarFile(legs, minutes = 0, now = Date.now()) {
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > 10080) throw Error('Invalid reminder');
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Aerion//Flight calendar//EN', 'CALSCALE:GREGORIAN'];
  const seen = new Set();
  for (const leg of legs) {
    const entry = calendarEntry(leg);
    if (!entry || seen.has(leg.id)) continue;
    seen.add(leg.id);
    const { start, end, route } = entry;
    lines.push('BEGIN:VEVENT', 'UID:' + sha256Hex('aerion-flight-' + leg.id) + '@aerion',
      'DTSTAMP:' + timestamp(now), 'SEQUENCE:' + Math.max(0, Number(leg.revision || 1) - 1),
      'CLASS:PRIVATE', 'SUMMARY:' + text(route), 'LOCATION:' + text(leg.from));
    if (leg.status === 'unknown') lines.push('STATUS:TENTATIVE');
    if (start === undefined) {
      lines.push('DTSTART;VALUE=DATE:' + leg.date.replace(/-/g, ''), 'TRANSP:TRANSPARENT');
    } else {
      lines.push('DTSTART:' + timestamp(start));
      if (end !== undefined) lines.push('DTEND:' + timestamp(end));
      if (minutes && start - minutes * 60000 > now) {
        lines.push('BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:' + text(route),
          'TRIGGER:-PT' + minutes + 'M', 'END:VALARM');
      }
    }
    lines.push('END:VEVENT');
  }
  if (!seen.size) throw Error('No exportable flights');
  return lines.concat('END:VCALENDAR', '').map(fold).join('\r\n');
}

export function openCalendar({ flights, say, downloadText, signal }) {
  const entries = flights.map(calendarEntry).filter(Boolean)
    .sort((a, b) => a.leg.date.localeCompare(b.leg.date) || (a.start ?? Infinity) - (b.start ?? Infinity));
  const make = (tag, value = '') => {
    const item = document.createElement(tag);
    item.textContent = value;
    return item;
  };
  const title = say('导出航班日历', 'Export flight calendar');
  const dialog = make('dialog');
  dialog.className = 'leg-editor flight-calendar';
  dialog.setAttribute('aria-label', title);
  const form = make('form'), actions = make('div'), list = make('div'), summary = make('p');
  actions.className = 'action-row';
  summary.setAttribute('role', 'status');
  const minutes = make('input');
  minutes.type = 'number';
  minutes.min = '0';
  minutes.max = '10080';
  minutes.placeholder = say('不提醒', 'Off');
  const prompt = make('label', say('提前提醒（分钟）', 'Reminder (minutes before departure)'));
  prompt.append(minutes);
  const save = make('button', say('下载日历文件', 'Download calendar'));
  const close = make('button', say('关闭', 'Close'));
  close.type = 'button';
  close.onclick = () => dialog.close();
  const all = make('button', say('全选', 'Select all'));
  all.type = 'button';
  const selected = () => entries.filter(e => e.check.checked);
  function update() {
    const chosen = selected();
    const alarm = Number(minutes.value);
    const timed = chosen.filter(e => e.start !== undefined).sort((a, b) => a.start - b.start);
    const alarms = timed.filter(e => alarm > 0 && e.start - alarm * 60000 > Date.now()).length;
    const warnings = [];
    let last;
    for (const entry of timed) {
      if (last && last.end > entry.start) warnings.push(last.route + ' / ' + entry.route);
      if (entry.end !== undefined && (!last || last.end < entry.end)) last = entry;
    }
    const days = chosen.length - timed.length;
    summary.textContent = say('已选 ' + chosen.length + ' 段，全天 ' + days + ' 段，提醒 ' + alarms + ' 个。',
      chosen.length + ' selected, ' + days + ' all-day, ' + alarms + ' reminders.') +
      (warnings.length ? say(' 时间重叠 · ', ' Overlapping flights · ') + warnings.join(' · ') : '');
    save.disabled = !chosen.length;
    all.textContent = chosen.length === entries.length ? say('取消全选', 'Clear selection') : say('全选', 'Select all');
  }
  for (const entry of entries) {
    const { leg, route, start, end, backwards } = entry;
    const check = entry.check = make('input');
    check.type = 'checkbox';
    check.onchange = update;
    const label = make('label');
    const when = start === undefined ? say('全天，缺少明确时间或时区', 'All-day, time or zone unresolved')
      : leg.departureTime + ' ' + leg.departureZone + (backwards ? say(' · 到达时间异常，已省略', ' · Invalid arrival omitted')
        : end === undefined ? say(' · 仅起飞', ' · Departure only') : ' → ' + leg.arrivalDate + ' ' + leg.arrivalTime + ' ' + leg.arrivalZone);
    label.append(check, leg.date + ' · ' + route + ' · ' + when);
    list.append(label);
  }
  all.onclick = () => {
    const value = selected().length !== entries.length;
    for (const e of entries) e.check.checked = value;
    update();
  };
  minutes.oninput = update;
  form.onsubmit = event => {
    event.preventDefault();
    if (signal.aborted || save.disabled) return;
    downloadText('aerion-flights.ics', calendarFile(selected().map(e => e.leg), Number(minutes.value)),
      'text/calendar;charset=utf-8');
    dialog.close();
  };
  actions.append(save, close);
  form.append(make('h2', title), make('p', say(
    '从当前搜索结果选择航段，已排除取消或有争议的记录。仅为时间明确且提醒尚未过期的航班添加提醒。导入后请在日历应用中检查提醒。',
    'Choose search results excluding cancelled and disputed flights. Alerts require an exact time and a future trigger. Check reminders after importing into your calendar.')));
  if (entries.length) form.append(prompt, all, list, summary);
  else form.append(make('p', say('当前没有可导出的航段。', 'No eligible flights in these results.')));
  form.append(actions);
  dialog.append(form);
  document.body.append(dialog);
  const dispose = () => { dialog.remove(); signal.removeEventListener('abort', dispose); };
  dialog.onclose = dispose;
  signal.addEventListener('abort', dispose, { once: true });
  update();
  dialog.showModal();
}
