// Keep the alert surface independent of the current page and its unsaved forms.
export function scheduledNotices(flights, alerts) {
  const byId = new Map(flights.map(leg => [leg.id, leg]));
  return alerts.flatMap(alert => {
    const leg = byId.get(alert.id);
    if (leg?.status !== 'scheduled' || leg.revision !== alert.revision) return [];
    return [{ leg, alert }];
  });
}

export function watchScheduled({ scope, flights, active, request, host, say, button, link, el, edit }) {
  let timer, busy = false, previous, page = 0;
  const live = () => !scope.signal.aborted && active() && host.isConnected;
  const labels = {
    cancelled: say('航班已取消', 'Flight cancelled'), diverted: say('航班备降', 'Flight diverted'),
    departureTime: say('计划出发', 'Departure'), arrivalTime: say('计划到达', 'Arrival'),
    arrivalDate: say('到达日期', 'Arrival date'), aircraftPlanned: say('计划机型', 'Planned aircraft'),
    aircraftActual: say('实际机型', 'Actual aircraft'),
  };
  function draw(rows, limited) {
    host.replaceChildren();
    host.hidden = !rows.length;
    if (!rows.length) return;
    const { leg, alert } = rows[page];
    const caption = [leg.date, leg.flightNumber, leg.from + ' → ' + leg.to];
    if (alert.disruption) caption.push(labels[alert.disruption]);
    host.append(el('strong', caption.join(' · ')));
    for (const [field, value] of Object.entries(alert.changes || {})) {
      const before = leg[field] || leg.aircraftPlanned;
      host.append(el('span', labels[field] + ' ' + before + ' → ' + value));
    }
    host.append(el('small', alert.source));
    if (limited) host.append(el('small', say('仅检查最近的 250 段计划行程', 'Only the first 250 scheduled flights checked')));
    if (rows.length > 1) host.append(button(say('下一条', 'Next alert') + ' · ' + (page + 1) + '/' + rows.length,
      () => { page = (page + 1) % rows.length; draw(rows, limited); }));
    host.append(button(say('核对航班', 'Review flight'), () => { if (live()) edit(leg); }));
    if (alert.disruption === 'cancelled')
      host.append(link(say('查看替代航班', 'Check alternatives'), '#/verify'));
    else if (alert.changes)
      host.append(link(say('对照变更', 'Compare changes'), '#/verify'));
  }
  function schedule(ms) {
    clearTimeout(timer);
    if (live() && !document.hidden) timer = setTimeout(refresh, ms);
  }
  async function refresh() {
    if (busy || !live() || document.hidden) return;
    busy = true;
    try {
      const result = await request('flights/review', { alerts: true });
      if (!live()) return;
      const rows = result.status === 'ok' ? scheduledNotices(flights, result.alerts) : [];
      const signature = JSON.stringify([result.limited, rows.map(row => row.alert)]);
      if (signature === previous) return;
      previous = signature;
      page = 0;
      draw(rows, result.limited);
    } catch {
      if (live()) {
        previous = undefined;
        draw([], false);
      }
    } finally {
      busy = false;
      schedule(300000);
    }
  }
  scope.listen(document, 'visibilitychange', () => schedule(1000));
  scope.listen(window, 'online', () => schedule(1000));
  scope.add(() => clearTimeout(timer));
  schedule(1000);
}
