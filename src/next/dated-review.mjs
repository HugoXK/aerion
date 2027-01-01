import { applyUserEdit } from '../schema.mjs';
import { upcomingDepartures } from './next-flight.mjs';
import { calendarEntry } from './flight-calendar.mjs';

const permitted = ['aircraftPlanned', 'aircraftActual', 'registration', 'departureTime', 'arrivalTime', 'arrivalDate', 'departureZone', 'arrivalZone'];
export function fillReviewed(state, items, airports) {
  if (!Array.isArray(items) || !items.length || items.length > 250) throw Error('Invalid selection');
  const pending = new Map(items.map(item => [item.id, item]));
  if (pending.size !== items.length) throw Error('Duplicate selection');
  const flights = state.flights.map(leg => {
    const report = pending.get(leg.id);
    if (!report) return leg;
    pending.delete(leg.id);
    const patch = report.suggestions;
    if (report.revision !== leg.revision || report.outcome !== 'route_matched' || !report.source ||
        report.disruption || report.conflicts.length || report.flags.length || leg.status === 'cancelled' || !Object.keys(patch).length ||
        Object.keys(patch).some(k => !permitted.includes(k) || leg[k] || typeof patch[k] !== 'string' || !patch[k]))
      throw Error('Review required');
    const updated = applyUserEdit(leg, { ...leg, ...patch }, airports);
    if (Object.keys(patch).some(k => updated[k] !== patch[k])) throw Error('Invalid details');
    return updated;
  });
  if (pending.size) throw Error('Unknown leg');
  return { state: { ...state, flights }, count: items.length };
}

export function qualityFlags(flights, now = Date.now()) {
  const issues = new Map(), known = new Map(), times = [];
  function flag(id, name) {
    if (!issues.has(id)) issues.set(id, new Set());
    issues.get(id).add(name);
  }
  const latest = new Date(now + 14 * 3600000).toISOString().slice(0, 10);
  for (const leg of flights) {
    if (leg.status === 'cancelled') continue;
    if (leg.flightNumber) {
      const number = leg.flightNumber.toUpperCase().replace(/ /g, '')
        .replace(/^([A-Z]{2,3}|[A-Z][0-9]|[0-9][A-Z])0+(?=[0-9])/, '$1');
      const key = [leg.date, number, leg.from, leg.to].join('|');
      if (known.has(key)) {
        flag(leg.id, 'duplicate');
        flag(known.get(key), 'duplicate');
      } else known.set(key, leg.id);
    }
    if (!['flown','diverted'].includes(leg.status)) continue;
    if (leg.date > latest) flag(leg.id, 'future');
    if (!leg.departureTime || !leg.departureZone) continue;
    const entry = calendarEntry(leg);
    if (entry?.backwards) flag(leg.id, 'backwards');
    if (entry?.end !== undefined) times.push(entry);
  }
  let latestEnd;
  for (const entry of times.sort((a, b) => a.start - b.start)) {
    if (latestEnd && entry.start < latestEnd.end) {
      flag(latestEnd.leg.id, 'overlap');
      flag(entry.leg.id, 'overlap');
    }
    if (!latestEnd || entry.end > latestEnd.end) latestEnd = entry;
  }
  return issues;
}

export async function scan(flights, request, active, progress, snapshot) {
  const flags = qualityFlags(flights);
  const reports = [];
  let query = {};
  while (request && active()) {
    const page = await request('flights/review', query);
    if (!active()) return null;
    if (page.status === 'unavailable' && !reports.length) break;
    if (page.status !== 'ok' || page.total !== flights.length || !page.reports.length ||
        (reports.length && (page.revision !== query.revision || page.index !== query.index))) throw Error('Stale page');
    if (!reports.length) snapshot?.({ status: page.status, revision: page.revision, index: page.index, total: page.total });
    for (const row of page.reports) {
      const saved = flights[reports.length];
      if (saved?.id !== row.id || saved.revision !== row.revision) throw Error('Stale flight');
      reports.push(row);
    }
    progress(reports.length);
    if (page.next === null && reports.length === flights.length) break;
    if (page.next !== reports.length || page.next >= flights.length) throw Error('Invalid cursor');
    query = { offset: page.next, revision: page.revision, index: page.index };
  }
  if (!active()) return null;
  return flights.map((leg, i) => {
    const report = reports[i] || { id: leg.id, outcome: 'unavailable' };
    const row = { ...report, leg, flags: [...(flags.get(leg.id) || [])] };
    row.issue = !!row.disruption || row.flags.length > 0 || ['conflict','route_mismatch','ambiguous'].includes(row.outcome);
    row.fill = !row.issue && !!Object.keys(row.suggestions || {}).length;
    return row;
  }).sort((a,b) => Number(!!b.disruption) - Number(!!a.disruption) || Number(b.issue) - Number(a.issue) || Number(b.fill) - Number(a.fill));
}

// A local checklist, deliberately not importable as proof or a signed report.
export function checklist(rows) {
  return JSON.stringify({ kind: 'aerion-review-checklist', provesTravel: false,
    flights: rows.map(({ leg, outcome, flags, conflicts, unsupported, source, disruption }) => ({
      date: leg.date, flightNumber: leg.flightNumber, from: leg.from, to: leg.to,
      outcome, flags, conflicts, unsupported, source, disruption,
    })) }, null, 2);
}

// Start a fresh draft. Never carry a passenger, booking, status or seat
// from the cancelled leg into the new record.
export function replacementDraft(leg, match) {
  if (!['scheduled', 'operated'].includes(match.operation) || !match.source || !match.flightNumber ||
      ['date', 'from', 'to'].some(k => leg[k] !== match[k]) || match.flightNumber === leg.flightNumber)
    throw Error('Invalid alternative');
  const fields = ['date', 'from', 'to', 'flightNumber', 'marketingCarrier', 'operatingCarrier', ...permitted];
  return Object.fromEntries(fields.filter(k => match[k]).map(k => [k, match[k]]));
}

function showAlternatives(card, leg, version, options) {
  const { active, request, say, button, el, flightEditor } = options;
  const result = el('div');
  result.setAttribute('aria-live', 'polite');
  const show = button(say('查找当天其他航班', 'Find other flights that day'), () => search(0));
  card.append(show, result);
  const live = () => active() && card.isConnected;
  const stale = () => result.replaceChildren(el('p', say('数据有变，请重新检查航班。', 'Data changed. Check flights again.')));
  const fresh = async () => sameReview(version, await request('flights/review', { probe: true }));
  const failed = () => result.replaceChildren(el('p', say('查询失败，请重试。', 'Search failed. Please retry.')));
  async function search(offset) {
    if (!live() || show.disabled) return;
    show.disabled = true;
    result.replaceChildren(el('p', say('正在查询…', 'Searching…')));
    try {
      const data = await request('flights/search', {
        date: leg.date, from: leg.from, to: leg.to, replacementFor: leg.flightNumber, offset,
      });
      const current = await fresh();
      if (!live()) return;
      if (!current || data.status === 'stale') return stale();
      if (!data.matches.length) return result.replaceChildren(el('p',
        say('当天未找到其他航班。', 'No other flights found for this date.')));
      result.replaceChildren(el('p', say('仅供核对改签记录，不提供余票或改签服务。原航段将保留。',
        'Check against your rebooking. This search shows no seat availability and keeps the original flight.')));
      for (const match of data.matches) {
        const draft = replacementDraft(leg, match);
        const label = [say('新建记录', 'New record'), match.flightNumber, match.departureTime,
          match.arrivalTime, match.aircraftPlanned, match.source].filter(Boolean).join(' · ');
        const pick = button(label, async () => {
          if (!live() || show.disabled) return;
          show.disabled = result.inert = true;
          try {
            const ok = await fresh();
            if (!live() || !pick.isConnected) return;
            if (!ok) return stale();
            flightEditor(null, draft);
          } catch { if (live()) failed(); }
          finally { show.disabled = result.inert = false; }
        });
        result.append(pick);
      }
      if (offset) result.append(button(say('上一页', 'Previous'), () => search(offset - 10)));
      if (data.next != null) result.append(button(say('下一页', 'Next'), () => search(data.next)));
    } catch { if (live()) failed(); }
    finally { show.disabled = false; }
  }
}

// Replacing stated values is deliberately separate from filling blanks.
export function scheduleEdit(row) {
  const { leg, differences, conflicts } = row;
  if (!row.scheduleUpdate || row.outcome !== 'conflict' || !row.source || row.disruption ||
      row.flags.length || leg.status !== 'scheduled' || row.id !== leg.id || row.revision !== leg.revision ||
      !differences || !conflicts.length || conflicts.length !== Object.keys(differences).length) return null;
  const fields = {};
  for (const key of conflicts) {
    if (!['departureTime', 'arrivalTime', 'arrivalDate', 'aircraftPlanned'].includes(key) ||
        !Object.hasOwn(differences, key) || !leg[key] || typeof differences[key] !== 'string' ||
        !differences[key] || differences[key] === leg[key] || Object.hasOwn(fields, key)) return null;
    fields[key] = differences[key];
  }
  return { action:'edit', id:leg.id, revision:leg.revision, fields };
}

// Keep the saved itinerary order fixed while previewing one edit. Re-sorting
// after an earlier departure could hide the very conflict we need to show.
export function transferPreview(flights, now = Date.now(), reports = []) {
  const context = new Map(reports.map(row => [row.id, row]));
  const timed = flights.map(leg => {
    const row = context.get(leg.id);
    return !leg.arrivalDate && row?.sameDayArrival && row.revision === leg.revision
      ? { ...leg, arrivalDate:leg.date } : leg;
  });
  const board = upcomingDepartures(timed, { now: now - 48 * 3600000 });
  const positions = new Map(board.map(({ leg }, i) => [leg.id, i]));
  return (leg, fields) => {
    const i = positions.get(leg.id);
    if (i === undefined || leg.experience === 'disputed') return [];
    const saved = board[i].leg;
    const before = calendarEntry(saved), after = calendarEntry({ ...saved, ...fields });
    const impacts = [];
    function pair(left, right, oldEnd, oldStart, newEnd, newStart) {
      if (!left || !right || context.get(left.id)?.disruption || context.get(right.id)?.disruption ||
          left.to !== right.from || !left.arrivalZone ||
          left.arrivalZone !== right.departureZone || ![oldEnd, oldStart, newEnd, newStart].every(Number.isFinite)) return;
      const previous = (oldStart - oldEnd) / 60000;
      const proposed = (newStart - newEnd) / 60000;
      if (previous !== proposed) impacts.push({ airport:left.to, inbound:left.flightNumber,
        outbound:right.flightNumber, previous, proposed });
    }
    const prior = board[i - 1]?.leg, next = board[i + 1]?.leg;
    if (prior && fields.departureTime) {
      const end = calendarEntry(prior)?.end;
      pair(prior, leg, end, before?.start, end, after?.start);
    }
    if (next && (fields.arrivalTime || fields.arrivalDate)) {
      const start = calendarEntry(next)?.start;
      pair(leg, next, before?.end, start, after?.end, start);
    }
    return impacts;
  };
}

export function mountDatedReview(host, options) {
  const { archive, state, epoch, active, request, say, status, button, el, flightEditor, downloadText } = options;
  const section = el('section'), summary = el('p'), content = el('div');
  summary.setAttribute('role', 'status');
  const labels = {
    cancelled: say('当日记录显示航班已取消', 'Dated record shows a cancellation'),
    diverted: say('当日记录显示航班备降', 'Dated record shows a diversion'),
    duplicate: say('疑似重复', 'Possible duplicate'), overlap: say('行程重叠', 'Overlapping flights'),
    backwards: say('到达未晚于出发', 'Nonpositive duration'), future: say('未来航班标记已乘坐', 'Future flight marked flown'),
    conflict: say('记录不一致', 'Conflicting values'), route_mismatch: say('航线不同', 'Route mismatch'),
    ambiguous: say('有多个候选', 'Multiple matches'), incomplete: say('缺少完整航班号或日期', 'Missing number or date'),
    unavailable: say('仅本地检查', 'Local check only'), unverified: say('没有当天记录', 'No dated record'),
    route_matched: say('航线一致', 'Route matched'), aircraftPlanned: say('计划机型', 'Planned aircraft'),
    aircraftActual: say('实际机型', 'Actual aircraft'), registration: say('注册号', 'Registration'),
    departureTime: say('计划出发', 'Departure'), arrivalTime: say('计划到达', 'Arrival'),
    departureZone: say('出发时区', 'Departure zone'), arrivalZone: say('到达时区', 'Arrival zone'),
    arrivalDate: say('到达日期', 'Arrival date'), marketingCarrier: say('销售航司', 'Marketing carrier'), operatingCarrier: say('承运航司', 'Operator'), status: say('航班状态', 'Status'),
  };
  let generation = 0;
  const run = button(say('检查整份档案', 'Check entire archive'), async () => {
    if (!active()) return;
    const id = ++generation;
    run.disabled = true;
    const current = () => active() && id === generation;
    content.replaceChildren(button(say('停止检查', 'Stop checking'), () => {
      generation++;
      run.disabled = false;
      content.replaceChildren();
      summary.textContent = say('已停止，未修改档案。', 'Stopped. Archive unchanged.');
    }));
    const progress = n => { summary.textContent = say('正在核对 ', 'Checking ') + n + ' / ' + state.flights.length; };
    progress(0);
    try {
      let version;
      const rows = await scan(state.flights, request, current, progress, meta => { version = meta; });
      if (current()) render(rows, version);
    } catch {
      if (!current()) return;
      content.replaceChildren();
      summary.textContent = say('无法完成核对，请刷新档案后重试。', 'Refresh the archive and retry the check.');
    } finally {
      if (current()) run.disabled = false;
    }
  });
  function render(rows, version) {
    const selected = new Set();
    let transfers;
    const list = el('div'), controls = el('div'), filter = el('select');
    const problems = rows.filter(r => r.issue), fills = rows.filter(r => r.fill);
    filter.setAttribute('aria-label', say('检查范围', 'Check results'));
    const disruptions = rows.filter(r => r.disruption);
    const equipment = rows.filter(r => r.equipmentChange);
    const groups = [rows, problems, fills, rows.filter(r => r.outcome !== 'route_matched' && !r.issue), disruptions, equipment, rows.filter(row => scheduleEdit(row))];
    [say('全部', 'All'), say('需检查', 'Needs review'), say('可补充', 'Can fill'), say('缺乏依据', 'No corroboration'),
      say('取消或备降', 'Cancellations or diversions'), say('机型变更', 'Aircraft changes'),
      say('时刻或计划机型调整', 'Schedule updates')]
      .forEach((name, i) => filter.add(new Option(name + ' (' + groups[i].length + ')', String(i))));
    summary.textContent = say('已检查 ' + rows.length + ' 段，需检查 ' + problems.length + ' 段。航班数据不能证明乘机。',
      'Checked ' + rows.length + ' flights. Review ' + problems.length + '. Flight data cannot prove travel.');
    const save = button('', async () => {
      if (!active() || !selected.size || !confirm(say('仅填入所选空白项？不会更改乘机状态。',
        'Fill only selected blanks? Travel status stays unchanged.'))) return;
      controls.inert = list.inert = true;
      save.disabled = true;
      let writing = false;
      try {
        const items = [...selected];
        const latest = await request('flights/review', { probe: true });
        if (!active() || !save.isConnected) return;
        if (!sameReview(version, latest)) {
          content.replaceChildren();
          summary.textContent = say('数据已更新，请重新检查后再保存。', 'Data changed. Check again before saving.');
          return;
        }
        writing = true;
        const result = await archive.fillReviewed(items, epoch);
        status(say('已补充 ' + result.count + ' 段。', 'Updated ' + result.count + ' flights.'));
      } catch {
        if (!active() || !save.isConnected) return;
        controls.inert = list.inert = false;
        sync();
        if (!writing) {
          summary.textContent = say('暂时无法核对最新数据，未保存。请重试。', 'Could not recheck data. Nothing saved. Retry.');
          return;
        }
        status(say('无法确认保存，请重新载入档案核对。', 'Save unconfirmed. Reload and check.'), true);
      }
    });
    const sync = () => {
      save.disabled = !selected.size;
      save.textContent = say('保存所选补充', 'Save selected details') + ' (' + selected.size + ')';
    };
    let page = 0;
    function draw() {
      const group = groups[filter.selectedIndex];
      list.replaceChildren();
      const shown = group.slice(page * 20, page * 20 + 20);
      for (const row of shown) {
        const { leg } = row;
        const card = el('article');
        card.append(el('h4', [leg.date, leg.flightNumber, leg.from, '→', leg.to].filter(Boolean).join(' ')),
          el('p', [row.outcome, ...row.flags, ...(row.conflicts || [])].map(k => labels[k]).join(' · ')));
        if (row.disruption) card.prepend(el('strong', labels[row.disruption]));
        if (row.equipmentChange) {
          const { planned, actual } = row.equipmentChange;
          card.append(el('p', labels.aircraftPlanned + ' ' + planned + ' → ' + labels.aircraftActual + ' ' + actual));
        }
        if (row.source) card.append(el('small', row.source));
        const comparison = Object.entries(row.differences || {})
          .filter(([key]) => Object.hasOwn(labels, key) && leg[key])
          .map(([key, value]) => labels[key] + ' · ' + leg[key] + ' → ' + value);
        if (comparison.length) {
          card.append(el('p', say('已保存 → 当日记录', 'Saved → Dated record')));
          for (const text of comparison) card.append(el('p', text));
        }
        const command = scheduleEdit(row);
        const backwards = command && calendarEntry({ ...leg, ...(row.sameDayArrival ? { arrivalDate:leg.date } : {}),
          ...command.fields })?.backwards;
        if (backwards) card.append(el('p', say('新计划的到达时间未晚于出发，请核对日期和时区。',
          'Arrival would not follow departure. Review dates and time zones.')));
        if (command && !backwards && request && version) {
          transfers ??= transferPreview(state.flights, Date.now(), rows);
          const impacts = transfers(leg, command.fields);
          const interval = minutes => minutes < 0
            ? say('重叠 ' + -minutes + ' 分钟', 'Overlap of ' + -minutes + ' min')
            : say(minutes + ' 分钟', minutes + ' min');
          for (const change of impacts) {
            const { airport, inbound, outbound, previous, proposed } = change;
            const text = [airport, [inbound, outbound].filter(Boolean).join(' → '),
              say('计划间隔 ', 'Scheduled gap ') + interval(previous) + ' → ' + interval(proposed)].filter(Boolean).join(' · ');
            comparison.push(text);
            const note = el('p', text);
            if (proposed <= 0) note.className = 'plan-warning';
            card.append(note);
          }
          if (impacts.length) card.append(el('small', say('按其余航段的已存时间计算，请向航司核对衔接要求。',
            'Uses saved times for adjacent flights. Check transfer requirements with the airline.')));
          const accept = button(say('采用新计划', 'Apply schedule update'), async () => {
            if (!active() || !card.isConnected) return;
            if (selected.size) {
              summary.textContent = say('请先保存或取消已勾选的补充项。', 'Save or clear the selected details first.');
              return;
            }
            if (!confirm([say('更新这一段的计划？', 'Update the schedule for this flight?'), leg.date + ' ' + leg.flightNumber,
              ...comparison, row.source].join('\n'))) return;
            controls.inert = list.inert = run.disabled = true;
            let writing = false;
            try {
              const latest = await request('flights/review', { probe:true });
              if (!active() || !card.isConnected) return;
              if (!sameReview(version, latest)) {
                content.replaceChildren();
                summary.textContent = say('数据已更新，请重新检查后再保存。', 'Data changed. Check again before saving.');
                return;
              }
              writing = true;
              await archive.changeFlight(command, epoch);
              status(say('已更新航班计划。', 'Schedule updated.'));
            } catch {
              if (active() && card.isConnected) summary.textContent = writing
                ? say('无法确认保存结果，请重新载入档案。', 'Reload to check whether the schedule was saved.')
                : say('暂时无法核对最新数据，未保存。请重试。', 'Could not recheck data. Nothing saved. Retry.');
            } finally {
              controls.inert = list.inert = run.disabled = false;
            }
          });
          card.append(accept);
        }
        if (row.unsupported?.length) card.append(el('p', say('缺少依据 · ', 'No evidence · ') +
          row.unsupported.map(k => labels[k]).join(' · ')));
        if (row.fill) {
          const label = el('label'), box = el('input');
          box.type = 'checkbox';
          box.checked = selected.has(row);
          box.onchange = () => {
            if (box.checked && selected.size >= 250) {
              box.checked = false;
              summary.textContent = say('一次最多补充 250 段。', 'Select up to 250 flights.');
              return;
            }
            if (box.checked) selected.add(row); else selected.delete(row);
            sync();
          };
          label.append(box, say('补充 · ', 'Fill · ') + Object.entries(row.suggestions)
            .map(([k,v]) => labels[k] + ' ' + v).join(' · '));
          card.append(label);
        }
        card.append(button(say('核对并修改', 'Review and edit'), () => { if (active()) flightEditor(leg); }));
        if (row.canSearchAlternatives && request && version) showAlternatives(card, leg, version, options);
        list.append(card);
      }
      if (page) list.append(button(say('上一组', 'Previous group'), () => { page--; draw(); }));
      if ((page + 1) * 20 < group.length) list.append(button(say('下一组', 'Next group'), () => { page++; draw(); }));
    }
    filter.onchange = () => { page = 0; draw(); };
    controls.className = 'action-row';
    controls.append(filter, button(say('导出私人检查清单', 'Export private checklist'), () => {
      if (active()) downloadText('aerion-review.private.json', checklist(rows));
    }));
    if (fills.length) controls.append(save);
    content.replaceChildren(controls, list);
    sync();
    draw();
  }
  section.append(run, summary, content);
  host.append(section);
  if (request && location.hash === '#/verify') run.click();
}

// Keep only a version token and counts between checks, scoped to this page.
export function sameReview(a, b) {
  return a?.status === 'ok' && b?.status === 'ok' && !!a.index &&
    a.index === b.index && a.revision === b.revision && a.total === b.total;
}

export function watchReview({ scope, request, flights, check, say }) {
  const title = check.textContent;
  let last, timer, busy = false;
  const active = () => !scope.signal.aborted && check.isConnected && !document.hidden;
  function schedule(delay) {
    clearTimeout(timer);
    if (active()) timer = setTimeout(refresh, delay);
  }
  async function refresh() {
    if (!active() || busy) return;
    busy = true;
    try {
      if (last) {
        const meta = await request('flights/review', { probe: true });
        if (!active() || sameReview(last, meta)) return;
      }
      let version;
      const rows = await scan(flights, request, active, () => {}, meta => { version = meta; });
      if (!rows || !active()) return;
      last = version;
      const parts = [title];
      const issues = rows.filter(row => row.issue).length;
      const fills = rows.filter(row => row.fill).length;
      const disruptions = rows.filter(row => row.disruption).length;
      if (disruptions) parts.push(say(disruptions + ' 段取消或备降', disruptions + ' cancelled or diverted'));
      if (issues) parts.push(say(issues + ' 段需检查', issues + ' to review'));
      if (fills) parts.push(say(fills + ' 段可补充', fills + ' to complete'));
      check.textContent = parts.join(' · ');
    } catch {
      if (active()) {
        last = undefined;
        check.textContent = title;
      }
    } finally {
      busy = false;
      schedule(300000);
    }
  }
  scope.add(() => clearTimeout(timer));
  scope.listen(document, 'visibilitychange', () => schedule(1000));
  schedule(1000);
}
