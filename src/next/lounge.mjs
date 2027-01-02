import { quickFlight } from './flight-number.mjs';
import { openDictation } from './dictation.mjs';
import { t, locale } from './messages.mjs';
import { flightLabel, park, planFor } from './airframe.mjs';
import { isConfirmed, searchArchive } from '../domain/semantics.mjs';
import { selectNextFlight, collectionPreview, nextFlightCard, nextFlightFacts } from './next-flight.mjs';
import { formatSelectionSize } from './selection.mjs';
import { mountPlanReview } from './research-plan.mjs';
import { icon } from '../icons.mjs';
// Cmd/Ctrl+K is accepted only for the home research field: no composition,
// no key repeat, no conflicting modifiers, no open dialog/popover and no
// unrelated editable element. Kept pure so the keyboard contract is testable.
export function researchShortcutAllowed(event, input, activeElement, overlayOpen = false) {
  if (!event || event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229) return false;
  if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || (event.metaKey && event.ctrlKey)) return false;
  if (String(event.key || '').toLowerCase() !== 'k') return false;
  if (overlayOpen) return false;
  if (activeElement && activeElement !== input) {
    if (activeElement.isContentEditable) return false;
    const tag = String(activeElement.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return false;
  }
  return true;
}
// Real viewport height minus the visual viewport reveals a software keyboard
// that overlays the layout viewport. Only adjust while unpinched: pinch zoom is
// a transient reader action, not a stable keyboard inset.
export function dockViewportOffset({ innerHeight, viewportHeight, offsetTop = 0, scale = 1 } = {}) {
  if (!Number.isFinite(innerHeight) || !Number.isFinite(viewportHeight)) return 0;
  if (Number.isFinite(scale) && Math.abs(scale - 1) > 0.01) return 0;
  const top = Number.isFinite(offsetTop) ? offsetTop : 0;
  const gap = innerHeight - (viewportHeight + top);
  return gap > 1 ? Math.round(gap) : 0;
}
function mountComposerDock({ composer, scope }) {
  const win = globalThis;
  if (!win?.document || !composer) return;
  const host = win.document.documentElement;
  const dock = composer.closest?.('.copilot') || composer;
  let frame = 0;
  const measure = () => {
    frame = 0;
    if (scope.signal.aborted || !dock.isConnected) return;
    const height = dock.getBoundingClientRect().height;
    if (height > 0) host.style.setProperty('--dock-height', Math.round(height) + 'px');
    const viewport = win.visualViewport;
    const offset = viewport
      ? dockViewportOffset({
          innerHeight: win.innerHeight,
          viewportHeight: viewport.height,
          offsetTop: viewport.offsetTop,
          scale: viewport.scale,
        })
      : 0;
    if (offset > 0) host.style.setProperty('--dock-keyboard', offset + 'px');
    else host.style.removeProperty('--dock-keyboard');
  };
  const schedule = () => {
    if (frame || scope.signal.aborted) return;
    frame = win.requestAnimationFrame(measure);
  };
  const field = composer.querySelector('input[type="search"]');
  let pointerInDock = false;
  let pointerTimer = 0;
  const syncExpanded = () => {
    if (scope.signal.aborted || !composer.isConnected) return;
    const active = win.document.activeElement;
    const insideDock = active === field || (active && dock.contains(active));
    const onBody = !active || active === win.document.body || active === win.document.documentElement;
    // The text field opens the dock; a control inside the dock keeps the
    // current state, so a tapped button does not move under the pointer and
    // activating Paste or removing a chip outside the form stays possible.
    if (active === field) composer.dataset.expanded = 'true';
    else if (insideDock) {
      if (composer.dataset.expanded !== 'true') delete composer.dataset.expanded;
    } else if (pointerInDock && onBody && composer.dataset.expanded === 'true') {
      // Keep the dock open until the click default action finishes; touch
      // activation can leave focus on BODY while the link navigates.
      schedule();
      return;
    } else {
      pointerInDock = false;
      delete composer.dataset.expanded;
    }
    schedule();
  };
  scope.listen(win.document, 'focusin', syncExpanded);
  scope.listen(dock, 'focusout', (e) => {
    // A focus move within the dock is not a blur: during Tab/pointer focus
    // transitions activeElement can briefly be BODY before focusin fires.
    if (e.relatedTarget && dock.contains(e.relatedTarget)) return;
    win.queueMicrotask(() => {
      if (composer.isConnected) syncExpanded();
    });
  });
  scope.listen(dock, 'pointerdown', (e) => {
    if (composer.dataset.expanded === 'true' && e.target && dock.contains(e.target)) pointerInDock = true;
  });
  const releasePointer = () => {
    if (pointerTimer) win.clearTimeout(pointerTimer);
    pointerTimer = win.setTimeout(() => {
      pointerTimer = 0;
      pointerInDock = false;
      if (composer.isConnected) syncExpanded();
    }, 0);
  };
  scope.listen(dock, 'click', releasePointer);
  scope.listen(dock, 'pointercancel', releasePointer);
  scope.listen(win, 'resize', schedule);
  scope.listen(win, 'orientationchange', schedule);
  if (win.visualViewport) {
    scope.listen(win.visualViewport, 'resize', schedule);
    scope.listen(win.visualViewport, 'scroll', schedule);
  }
  if (typeof win.ResizeObserver === 'function') {
    const observer = new win.ResizeObserver(schedule);
    observer.observe(dock);
    scope.add(() => observer.disconnect());
  }
  scope.add(() => {
    if (frame) win.cancelAnimationFrame(frame);
    if (pointerTimer) win.clearTimeout(pointerTimer);
    frame = 0;
    pointerTimer = 0;
    pointerInDock = false;
    composer.removeAttribute('data-expanded');
    host.style.removeProperty('--dock-height');
    host.style.removeProperty('--dock-keyboard');
  });
  schedule();
}
const paths = {
  language: 'M2 5H14M8 2V5M4 9Q6 13 11 15M12 5Q10 13 2 17M12 22L17 10L22 22M14 18H20',
  day: 'M17 12A5 5 0 1 1 7 12A5 5 0 1 1 17 12M12 1V4M12 20V23M1 12H4M20 12H23M4 4L6 6M18 18L20 20M4 20L6 18M18 6L20 4',
  dusk: 'M2 17H22M5 21H19M6 17A6 6 0 0 1 18 17M12 3V7M3 8L6 10M21 8L18 10',
  night: 'M21 14A9 9 0 1 1 10 3Q8 16 21 14ZM18 2V8M15 5H21',
  auto: 'M22 12A10 10 0 1 1 2 12A10 10 0 1 1 22 12M12 6V12L16 15',
  check: 'M4 12L10 18L20 6',
  today: 'M2 11 12 3 22 11 M5 10V21H10V15H14V21H19V10',
  atlas: 'M22 12A10 10 0 1 1 2 12A10 10 0 1 1 22 12 M2 12H22 M12 2C5 7 5 17 12 22C19 17 19 7 12 2',
  hangar: 'M2 10 12 3 22 10V21H2Z M6 21V11H18V21 M6 15H18',
  explore: 'M12 1Q13 11 23 12Q13 13 12 23Q11 13 1 12Q11 11 12 1Z',
  passport: 'M5 2H20V22H5Q3 22 3 20V4Q3 2 5 2 M16 10A4 4 0 1 1 8 10A4 4 0 1 1 16 10 M8 18H16',
  settings: 'M12 2 21 7V17L12 22 3 17V7Z M16 12A4 4 0 1 1 8 12A4 4 0 1 1 16 12',
  capture: 'M4 3H16L20 7V21H4Z M8 11H16M8 16H14',
  microphone: 'M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0Z M5 11v1a7 7 0 0 0 14 0v-1 M12 19v3 M8 22h8',
  image: 'M3 3H21V21H3Z M3 18 9 11 13 15 18 10 21 14 M10 7A1 1 0 1 1 8 7A1 1 0 1 1 10 7',
  layers: 'M2 8 12 3 22 8 12 13Z M2 12 12 17 22 12 M2 16 12 21 22 16',
  seat: 'M4 4Q3 2 7 2L11 13H19Q22 13 22 17H9Q6 17 4 4 M10 17 8 22 M18 17 20 22',
  tower: 'M3 4H21L18 10H6Z M9 10 7 22H17L15 10 M12 1V4 M5 22H19',
  send: 'M2 10 22 2 14 22 11 13Z M11 13 22 2',
  mic: 'M9 6A3 3 0 0 1 15 6V12A3 3 0 0 1 9 12Z M5 11A7 7 0 0 0 19 11M12 18V22M8 22H16',
  favorites: 'M12 21 3 12C-2 4 8 0 12 7C16 0 26 4 21 12Z',
  sync: 'M3 11A9 9 0 0 1 19 6L21 9M21 3V9H15M21 13A9 9 0 0 1 5 18L3 15M3 21V15H9',
};
let guidanceMounts = 0;
function globeGuidance(orb, canvas, hint, text, scope) {
  const id = 'globe-guidance-' + ++guidanceMounts;
  hint.id = id;
  hint.setAttribute('role', 'note');
  canvas.setAttribute('aria-describedby', id);
  let hovered = false,
    keyboard = false,
    dismissed = false,
    pointerFocus = false,
    touchTip = false,
    touchShown = false,
    touchTimer = 0,
    lastPointer = '';
  const fine = () => globalThis.matchMedia?.('(hover: hover) and (pointer: fine)').matches ?? false;
  const shown = () => !dismissed && (keyboard || (hovered && fine()) || touchTip);
  const update = () => {
    orb.dataset.guidance = shown() ? 'visible' : 'hidden';
    text.textContent = touchTip
      ? t('水平拖动旋转 · 使用 + / - 缩放')
      : keyboard
        ? t('方向键旋转 · + / - 缩放 · Home 重置')
        : hovered && document.activeElement === canvas
          ? t('拖动旋转 · 滚轮缩放')
          : t('点击地球启用滚轮缩放');
  };
  scope.listen(canvas, 'pointerenter', (e) => {
    if (e.pointerType !== 'mouse' || !fine()) return;
    hovered = true;
    dismissed = false;
    update();
  });
  scope.listen(canvas, 'pointerleave', (e) => {
    if (e.pointerType !== 'mouse') return;
    hovered = false;
    update();
  });
  scope.listen(canvas, 'pointerdown', (e) => {
    lastPointer = e.pointerType;
    if (e.pointerType === 'touch') {
      if (!touchShown) {
        touchShown = true;
        touchTip = true;
        dismissed = false;
        update();
        touchTimer = setTimeout(() => {
          touchTip = false;
          update();
        }, 2500);
      }
      return;
    }
    dismissed = false;
    pointerFocus = true;
    if (document.activeElement !== canvas) canvas.focus({ preventScroll: true });
    pointerFocus = false;
    if (document.activeElement === canvas) keyboard = false;
    update();
  });
  scope.add(() => clearTimeout(touchTimer));
  scope.listen(canvas, 'focus', () => {
    dismissed = false;
    keyboard = !pointerFocus && lastPointer !== 'touch' && canvas.matches(':focus-visible');
    update();
  });
  scope.listen(canvas, 'blur', () => {
    keyboard = false;
    update();
  });
  scope.listen(document, 'keydown', (e) => {
    if (e.key === 'Tab') lastPointer = 'keyboard';
    if (e.key !== 'Escape' || !shown()) return;
    e.preventDefault();
    dismissed = true;
    touchTip = false;
    hovered = false;
    update();
  });
  update();
}
export function glyph(name) {
  const svg = icon(paths[name] ? 'circle' : name === 'flights' ? 'plane' : name);
  if (paths[name]) svg.firstChild.setAttribute('d', paths[name]);
  return svg;
}
// On a static host questions are answered from this tab's archive only.
// Return display text and an internal destination, never raw archive rows.
export function archiveReply(text, state, { language = locale, now = new Date(), previousRoute = '' } = {}) {
  const say = (zh, en) => language === 'en' ? en : zh;
  const flights = state.flights || [];
  const units = (n, word, plural = word + 's') => n + ' ' + (n === 1 ? word : plural);
  const query = text.trim().toUpperCase();
  const pair = /(?:^|[^A-Z])([A-Z]{3})\s*(?:->|→|[-–—]|到|至|TO)\s*([A-Z]{3})(?![A-Z])/.exec(query);
  let route = pair && pair.slice(1).join('-');
  if (!route && /返程|反过来|回程|\b(REVERSE|RETURN|OTHER WAY)\b/.test(query) &&
      /^[A-Z]{3}-[A-Z]{3}$/.test(previousRoute))
    route = previousRoute.split('-').reverse().join('-');
  if (route) {
    const { rows, route: facts } = searchArchive(flights, route);
    const types = facts.types.slice(0, 5);
    const latest = rows.find(isConfirmed);
    return {
      text: [route, say('共 ' + rows.length + ' 条记录，已确认乘坐 ' + facts.confirmed + ' 次',
        units(rows.length, 'record') + ', ' + units(facts.confirmed, 'confirmed flight')),
        latest && say('最近乘坐 ', 'Last flown ') + latest.date, types.join(' / ')].filter(Boolean).join(' · '),
      route, href: '#/flights',
    };
  }
  if (/下一(次|段|趟|班)|下个航班|即将出发|\b(NEXT|UPCOMING)\b/.test(query)) {
    const { leg } = selectNextFlight(flights, { now });
    return { text: leg ? [say('下一段计划航班', 'Next scheduled flight'), leg.date, leg.departureTime,
      flightLabel(leg), leg.from + ' → ' + leg.to].filter(Boolean).join(' · ')
      : say('档案里还没有即将出发的航班。可以从行程单录入。', 'No upcoming flight in your archive. Add an itinerary to get started.'),
      href: leg ? '#/flights' : '#/capture' };
  }
  if (/心愿|愿望|\b(WISHES|WISHLIST|WISH LIST)\b/.test(query)) {
    const wishes = state.wishes || [];
    return { text: say('已保存 ' + wishes.length + ' 项心愿', units(wishes.length, 'saved wish', 'saved wishes')) +
      (wishes.length ? ' · ' + wishes.slice(0, 5).map(item => item.code).join(' / ') : ''), href: '#/favorites' };
  }
  if (/飞了几|飞过几|飞了多少|飞过多少|飞行统计|飞行总结|飞行记录|坐过几|坐过多少|\b(STATS|SUMMARY|HOW MANY)\b/.test(query)) {
    const current = new Date(now).getFullYear();
    const year = query.match(/\b(?:19|20)\d{2}\b/)?.[0] ||
      (/今年|THIS YEAR/.test(query) ? String(current) : /去年|LAST YEAR/.test(query) ? String(current - 1) : '');
    const confirmed = flights.filter(f => isConfirmed(f) && (!year || f.date?.startsWith(year + '-')));
    const count = field => new Set(confirmed.map(f => f[field]).filter(Boolean)).size;
    const ports = new Set(confirmed.flatMap(f => [f.from, f.to]).filter(Boolean)).size;
    return { text: [year, say('确认乘坐 ' + confirmed.length + ' 段', units(confirmed.length, 'confirmed flight')),
      say(ports + ' 座机场', units(ports, 'airport')),
      say('已记录 ' + count('operatingCarrier') + ' 家承运航司', units(count('operatingCarrier'), 'recorded operator')),
      say(count('aircraftActual') + ' 种实际机型', units(count('aircraftActual'), 'recorded aircraft type'))].filter(Boolean).join(' · '),
      href: '#/flights', year };
  }
  return { text: say('本机可查下一班航班、飞行统计、心愿和航线记录。试试输入 PVG-HKG。实时票价和班表需要另行核实。',
    'Ask about your next flight, flight stats, wishes or a route like PVG-HKG. Live fares and schedules are unavailable here.'),
    href: '#/explore' };
}

export function lounge({
  s,
  upcoming,
  selection,
  selectionOwner,
  reviewText,
  attachFile,
  canRecognize = false,
  startFlight,
  importHistory,
  scanImage,
  itinerary,
  state,
  globe,
  el,
  link,
  append,
  scope,
  question,
  onQuestion,
  filterFlights,
  plan,
  openResearch,
  openHall,
  openTimeline,
  canWrite,
  local,
  notify,
}) {
  const block = (cls, ...nodes) => append(el('div', undefined, cls), ...nodes);
  const action = (name, label, fn) => {
    const b = el('button');
    b.type = 'button';
    b.title = label;
    b.setAttribute('aria-label', label);
    b.append(glyph(name));
    b.onclick = fn;
    return b;
  };
  const jump = (label, href, name) => {
    const a = link('', href);
    a.setAttribute('aria-label', label);
    a.append(glyph(name), el('span', label));
    return a;
  };
  const date = el('time'),
    stamp = el('span');
  const tick = () => {
    const now = new Date();
    date.textContent = now
      .toLocaleDateString(locale, { weekday: 'short', month: 'short', day: 'numeric' })
      .toUpperCase();
    stamp.textContent =
      Intl.DateTimeFormat(locale).resolvedOptions().timeZone.replaceAll('_', ' ') +
      '  ' +
      now.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
  };
  tick();
  const timer = setInterval(tick, 15000);
  scope.add(() => clearInterval(timer));
  const welcome = block(
    'welcome',
    date,
    stamp,
    el('h2', t('欢迎回到你的航空世界')),
    el('em', t('从这里，飞向世界。')),
  );
  const earth = globe(s),
    canvas = earth.querySelector('canvas');
  const key = (key) => canvas.dispatchEvent(new KeyboardEvent('keydown', { key }));
  const controls = block(
    'camera-tools',
    action('target', t('重置视角'), () => key('Home')),
    action('plus', t('放大'), () => key('+')),
    action('minus', t('缩小'), () => key('-')),
    jump(t('航空地图'), '#/atlas', 'atlas'),
  );
  const layer = action('layers', t('机场图层 · 目录中的机场，不代表到访'), () => {
    canvas.dispatchEvent(new Event('toggle-airports'));
    layer.setAttribute('aria-pressed', canvas.dataset.airports);
  });
  layer.setAttribute('aria-pressed', 'true');
  controls.children[1].before(layer);
  const pedestal = block('plinth', el('span', 'AERION'));
  const hint = block('hint', glyph('target'), el('span'));
  const orbit = block('orb', pedestal, earth, controls, hint);
  globeGuidance(orbit, canvas, hint, hint.lastChild, scope);
  let currentSelection = selection || {
    leg: upcoming || null,
    precision: upcoming ? 'day' : null,
    reason: upcoming ? 'date-only' : 'no-scheduled-flight',
  };
  let liveState = state || s;
  const flightTitle = block('boarding-title', glyph('plane'), el('strong', t('下一段飞行')));
  const flightActions = el('div', undefined, 'flight-actions');
  if (importHistory) importHistory.replaceChildren(glyph('layers'), el('span', importHistory.textContent));
  const flight = block('boarding', flightTitle, flightActions);
  const apron = el('figure', undefined, 'apron');
  apron.hidden = true;
  let parkAbort = null;
  let renderedFacts = undefined;
  let dynamicNodes = [];
  let details = null;
  const cabinText = (code) =>
    ({ F: t('头等舱'), J: t('商务舱'), W: t('超级经济舱'), Y: t('经济舱') })[code] || null;
  const statusText = (status) =>
    ({
      scheduled: t('计划'),
      flown: t('已飞行'),
      cancelled: t('已取消'),
      diverted: t('改航'),
      unknown: t('未知'),
    })[status] || t('待确认');
  const sourceKindText = (kind) =>
    ({ user: t('手动录入'), import: t('导入'), evidence: t('证据'), agent: t('代理') })[kind] || kind;
  const clockValue = (part, arrival) => {
    const value = el('span', undefined, 'flight-clock-value');
    value.append(el('strong', part.time || t('时间未记录')));
    if (part.date) {
      const rollover = arrival && part.rolloverDays > 0 ? ' (+' + part.rolloverDays + ')' : '';
      value.append(el('span', part.date + rollover));
    }
    if (part.zone) value.append(el('small', part.zone));
    return value;
  };
  const precisionNote = (sel) => {
    if (!sel?.leg || sel.precision !== 'day') return null;
    const text =
      {
        'date-only': t('仅日期 · 起飞时间未记录'),
        'missing-zone': t('仅日期 · 未记录出发时区'),
        'invalid-zone': t('仅日期 · 出发时区无法识别'),
        'unresolved-local-time': t('仅日期 · 当地起飞时间无法确定'),
      }[sel.reason] || t('仅日期 · 起飞时间未知');
    return el('small', text, 'flight-precision');
  };
  const provenanceText = (leg) => {
    const plan = planFor(leg);
    if (!plan) return t('机型待确认');
    const art = apron.dataset.art;
    if (art === 'operator' || (art !== 'factory' && art !== 'missing' && plan.finish))
      return t('航司配色示意') + ' · ' + t('不代表机队或实际执飞涂装');
    if (art === 'missing') return t('该机型暂无可用侧视图');
    return t('原厂侧视图');
  };
  const refreshProvenance = (id) => {
    if (!details || details.id !== id || !details.provenance?.isConnected) return;
    const leg = (liveState?.flights || []).find((row) => row.id === id);
    if (leg) details.provenance.textContent = provenanceText(leg);
  };
  const detailRow = (label, ...values) => {
    const dt = el('dt', label);
    const dd = el('dd');
    for (const value of values) {
      if (value === null || value === undefined || value === '') continue;
      dd.append(typeof value === 'string' ? document.createTextNode(value) : value);
    }
    return [dt, dd];
  };
  const restoreFocus = (opener) => {
    if (scope.signal.aborted) return;
    const target =
      opener && opener.isConnected ? opener : flightActions.querySelector('.flight-details-action');
    if (target && target.isConnected) target.focus({ preventScroll: true });
  };
  const closeDetails = (changed) => {
    const current = details;
    if (!current) return;
    details = null;
    if (current.dialog.open) current.dialog.close();
    else {
      current.dialog.remove();
      restoreFocus(current.opener);
    }
    if (changed) notify?.(t('该航班已变更或移除，详情已关闭。'));
  };
  const personalBrief = (leg) => {
    const preview = collectionPreview(leg, liveState);
    if (!preview) return null;
    const say = (zh, en) => locale === 'en' ? en : zh;
    const box = el('section', undefined, 'collection-brief');
    const { facts, latest, routeCount, wishes, confirmed } = preview;
    const title = facts[2].state === 'possible' && facts[0].count && facts[1].count
      ? say('熟悉的航司和机型，有望首次搭配', 'A possible first pairing')
      : say('这趟飞行与我的收藏', 'This flight in my collection');
    box.append(el('h3', title));
    if (wishes.length) {
      const names = { airline: say('航司', 'Airline'), aircraft: say('机型', 'Aircraft'),
        airport: say('目的机场', 'Destination'), cabin: say('舱位', 'Cabin') };
      box.append(el('p', say('心愿匹配 · ', 'Wish match · ') +
        wishes.map(w => names[w.kind] + ' ' + w.code).join(' · '), 'brief-wishes'));
    }
    const names = { operator: say('承运航司', 'Operator'), aircraft: say('计划机型', 'Planned type'),
      pair: say('航司与机型组合', 'Pairing') };
    for (const fact of facts) {
      if (fact.kind === 'pair' && fact.state === 'missing') continue;
      const label = names[fact.kind] + (fact.code ? ' · ' + fact.code : '');
      const values = {
        empty: say('待体验', 'Planned'),
        missing: say('待核对', 'Check booking'),
        possible: say('有望首次记录', 'Potential first'),
        repeat: say('已乘坐 ' + fact.count + ' 次', 'Confirmed trips · ' + fact.count),
        incomplete: say(fact.gaps + ' 段信息不全', 'Missing facts on ' + fact.gaps + ' leg(s)'),
      };
      const line = block('brief-fact', el('span', label), el('strong', values[fact.state]));
      line.dataset.state = fact.state;
      box.append(line);
    }
    if (latest) {
      const route = leg.from + ' → ' + leg.to;
      box.append(el('p', route + say(' 已飞 ' + routeCount + ' 次。最近一次 ', ' · ' + routeCount + ' confirmed. Latest ') +
        [latest.date, latest.operator, latest.aircraft].filter(Boolean).join(' · ')));
    }
    if (!confirmed) {
      box.append(el('p', say('暂无已确认的乘坐记录。飞行后核对承运航司和实际机型，开始你的收藏。',
        'No confirmed history yet. After flying, check the operator and aircraft to start your collection.'), 'brief-note'));
      return box;
    }
    box.append(el('p', say('对照已确认乘坐的 ' + confirmed + ' 段记录。飞行后核对承运航司和实际机型，计划不会点亮收藏。',
      'Compared with ' + confirmed + ' confirmed legs. Check the operator and aircraft after flying. Plans do not unlock items.'), 'brief-note'));
    return box;
  };
  const renderDetails = () => {
    if (!details) return;
    const leg = (liveState?.flights || []).find((row) => row.id === details.id);
    if (!leg) {
      closeDetails(true);
      return;
    }
    const card = nextFlightCard({
      leg,
      precision: currentSelection?.precision,
      reason: currentSelection?.reason,
    });
    if (!card) {
      closeDetails(true);
      return;
    }
    details.title.textContent = flightLabel(leg) || t('航班号待补充');
    const list = el('dl', undefined, 'flight-details-list');
    const add = (...pair) => list.append(...pair);
    add(...detailRow(t('状态'), statusText(card.status)));
    if (card.from || card.to) {
      add(...detailRow(t('航线'), [card.from, card.to].filter(Boolean).join(' → ')));
    }
    if (card.departure.date) add(...detailRow(t('日期'), card.departure.date));
    if (card.operatingCarrier) add(...detailRow(t('实际承运'), card.operatingCarrier));
    add(...detailRow(t('出发'), clockValue(card.departure, false)));
    add(...detailRow(t('到达'), clockValue(card.arrival, true)));
    const cabin = cabinText(card.cabin);
    if (cabin) add(...detailRow(t('舱位'), cabin));
    add(...detailRow(t('计划机型'), card.aircraftPlanned || t('机型待确认')));
    details.provenance = el('dd');
    details.provenance.textContent = provenanceText(leg);
    list.append(el('dt', t('侧视图来源')), details.provenance);
    const source = card.source;
    const sourceValue = el('span');
    const kind = source?.kind ? sourceKindText(source.kind) : null;
    if (kind) sourceValue.append(el('span', kind));
    if (source?.ref) {
      if (kind) sourceValue.append(document.createTextNode(' · '));
      if (/^https?:\/\//i.test(source.ref)) {
        const anchor = link(source.ref, source.ref);
        anchor.target = '_blank';
        anchor.rel = 'noopener noreferrer';
        sourceValue.append(anchor);
      } else sourceValue.append(document.createTextNode(source.ref));
    }
    if (!kind && !source?.ref) sourceValue.textContent = t('来源未记录');
    add(...detailRow(t('来源'), sourceValue));
    const attachments = (liveState?.artifacts || []).filter((artifact) => {
      const origin = typeof artifact?.origin === 'string' ? artifact.origin : '';
      return origin.startsWith('leg:' + details.id + '|');
    });
    if (attachments.length) {
      add(...detailRow(t('附件证据'), attachments.length + ' · ' + t('在完整编辑器中查看')));
    }
    const actions = el('div', undefined, 'action-row flight-details-actions');
    actions.append(link(t('飞行档案'), '#/flights'));
    const brief = personalBrief(leg);
    details.body.replaceChildren(...(brief ? [brief, list, actions] : [list, actions]));
  };
  const openDetails = (id, opener) => {
    if (!id) return;
    const leg = (liveState?.flights || []).find((row) => row.id === id);
    if (!leg) {
      notify?.(t('航班当前不可用，详情未打开。'));
      return;
    }
    if (details) closeDetails(false);
    const dialog = el('dialog', undefined, 'studio flight-details');
    const title = el('h2');
    title.id = 'flight-details-title';
    dialog.setAttribute('aria-labelledby', title.id);
    const close = el('button', t('关闭'));
    close.type = 'button';
    close.onclick = () => dialog.close();
    const body = el('div', undefined, 'flight-details-body');
    dialog.append(append(el('div', undefined, 'action-row flight-details-head'), title, close), body);
    const mount = flight.closest('#view') || document.body;
    mount.append(dialog);
    details = { id, dialog, title, body, opener, provenance: null };
    dialog.addEventListener(
      'close',
      () => {
        dialog.remove();
        if (details?.dialog === dialog) details = null;
        restoreFocus(opener);
      },
      { once: true },
    );
    renderDetails();
    dialog.showModal();
  };
  const renderActions = (card) => {
    flightActions.replaceChildren();
    if (!card) {
      if (startFlight) {
        const label = locale === 'en' ? 'Add flight' : '添加航班';
        const add = action('capture', label, () => startFlight(null));
        add.append(el('span', label));
        flightActions.append(add);
      }
      if (importHistory && !liveState.flights.length) flightActions.append(importHistory);
      flightActions.append(
        jump(t('录入或导入'), '#/capture', 'capture'),
        jump(t('探索航线'), '#/explore', 'explore'),
      );
      return;
    }
    if (card.id) {
      const more = el('button', undefined, 'flight-details-action');
      more.type = 'button';
      more.setAttribute('aria-label', t('查看详情'));
      more.append(glyph('layers'), el('span', t('查看详情')));
      more.onclick = () => openDetails(card.id, more);
      flightActions.append(more);
    }
    flightActions.append(
      jump(t('录入行程'), '#/capture', 'capture'),
      jump(t('探索航线'), '#/explore', 'explore'),
    );
  };
  // Replace only the dynamic leg nodes between the title and the actions, so
  // the composer, focus and globe keep their listeners. An unchanged signature
  // performs no DOM write and no paint fetch.
  const renderFlight = (sel) => {
    const signature = JSON.stringify(nextFlightFacts(sel));
    if (signature === renderedFacts) return false;
    renderedFacts = signature;
    if (parkAbort) {
      parkAbort.abort();
      parkAbort = null;
    }
    for (const node of dynamicNodes) node.remove();
    dynamicNodes = [];
    const card = nextFlightCard(sel);
    const leg = sel?.leg;
    const nodes = [];
    if (card) {
      const plan = planFor(leg);
      const note = el('small', '', 'equipment-status');
      note.hidden = true;
      nodes.push(el('strong', flightLabel(leg) || t('航班号待补充')));
      if (card.from || card.to) {
        const route = block('leg');
        if (card.from) route.append(el('span', card.from));
        if (card.from && card.to) route.append(glyph('arrow-right'));
        if (card.to) route.append(el('span', card.to));
        nodes.push(route);
      }
      const summary = [card.departure.date, card.aircraftPlanned, cabinText(card.cabin)].filter(Boolean);
      if (summary.length) nodes.push(el('p', summary.join(' · '), 'flight-summary'));
      if (card.operatingCarrier) {
        nodes.push(el('small', t('实际承运') + ': ' + card.operatingCarrier, 'flight-operator'));
      }
      const hasClock =
        card.departure.time ||
        card.arrival.time ||
        card.arrival.date ||
        card.departure.zone ||
        card.arrival.zone;
      if (hasClock) {
        nodes.push(
          block(
            'flight-clocks',
            block(
              'flight-clock',
              el('span', t('出发'), 'flight-clock-label'),
              clockValue(card.departure, false),
            ),
            block(
              'flight-clock',
              el('span', t('到达'), 'flight-clock-label'),
              clockValue(card.arrival, true),
            ),
          ),
        );
      }
      const precision = precisionNote(sel);
      if (precision) nodes.push(precision);
      nodes.push(note);
      const controller = new AbortController();
      parkAbort = controller;
      const explainAbsence = () => {
        if (controller.signal.aborted || scope.signal.aborted) return;
        note.textContent = plan ? t('该机型暂无可用侧视图') : t('机型待确认');
        note.hidden = false;
      };
      park(apron, plan, controller.signal).then(
        (visible) => {
          if (!visible) explainAbsence();
          if (leg.id) refreshProvenance(leg.id);
        },
        () => {
          explainAbsence();
          if (leg.id) refreshProvenance(leg.id);
        },
      );
    } else {
      apron.hidden = true;
      apron.replaceChildren();
      delete apron.dataset.art;
      nodes.push(el('strong', t('下一站，去哪里？')), el('p', t('还没有计划中的航班。')));
    }
    renderActions(card);
    dynamicNodes = nodes;
    for (const node of nodes) flightActions.before(node);
    return true;
  };
  renderFlight(currentSelection);
  const attachNextFlight = (root) => {
    root.updateNextFlight = (nextSelection, nextState) => {
      if (nextState) liveState = nextState;
      currentSelection = nextSelection;
      const changed = renderFlight(nextSelection);
      if (details) {
        const latest = (liveState?.flights || []).find((row) => row.id === details.id);
        if (!latest || currentSelection?.leg?.id !== details.id) closeDetails(true);
        else renderDetails();
      }
      return changed;
    };
    root.currentNextFlight = () => currentSelection;
    return root;
  };
  scope.add(() => {
    if (parkAbort) parkAbort.abort();
    parkAbort = null;
    closeDetails(false);
  });
  const title = (name, zh, en) => block('hall-title', glyph(name), el('h2', zh));
  const cards = block('halls');
  for (const [kind, name, en, pic] of [
    ['aircraft', t('飞机机型'), 'Aircraft', 'plane'],
    ['airline', t('航空公司'), 'Airlines', 'layers'],
    ['airport', t('机场'), 'Airports', 'tower'],
    ['cabin', t('客舱体验'), 'Cabin Experience', 'seat'],
  ]) {
    const card = el('button', undefined, 'hall ' + kind);
    card.title = t('AI 展馆插图');
    const artwork = el('img', undefined, 'cover');
    artwork.alt = '';
    artwork.onerror = () => artwork.remove();
    artwork.src = 'next/art/' + kind + '.webp';
    card.append(artwork);
    card.onclick = () => openHall(kind);
    card.append(glyph(pic), block('caption', el('strong', name)), glyph('arrow-right'));
    cards.append(card);
  }
  const collection = block(
    'museum',
    block(
      'hall-line',
      title('layers', t('你的收藏'), 'Collections'),
      jump(t('进入图鉴'), '#/hangar', 'arrow-right'),
    ),
    cards,
  );
  const say = (zh, en) => locale === 'en' ? en : zh;
  const input = el('input');
  input.type = 'search';
  input.setAttribute('aria-label', t('航空研究问题'));
  input.placeholder = t('例如，帮我规划一次上海到伦敦的宽体机旅行。');
  input.maxLength = 160;
  if (local) {
    input.placeholder = say('问问我的飞行记录，例如 PVG-HKG', 'Ask about your flights, e.g. PVG-HKG');
    input.setAttribute('aria-label', say('查询我的飞行档案', 'Ask my flight archive'));
    input.autocomplete = 'off';
  }
  input.value = question;
  const quick = el('button', undefined, 'quick-flight');
  quick.type = 'button';
  function offerFlight() {
    const fields = startFlight && !selectionOwner?.current && !composing && quickFlight(input.value);
    quick.hidden = !fields;
    quick.textContent = fields ? say('添加航班 ', 'Add flight ') + fields.flightNumber + ' · ' + fields.date : '';
    quick.onclick = !fields ? null : () => {
      const current = quickFlight(input.value);
      if (selectionOwner?.current || current?.date !== fields.date || current.flightNumber !== fields.flightNumber)
        return offerFlight();
      const original = input.value;
      startFlight(fields, () => {
        if (input.isConnected && input.value === original) {
          input.value = '';
          onQuestion('');
          offerFlight();
        }
      });
    };
  }
  input.oninput = () => { onQuestion(input.value); offerFlight(); };
  let composing = false;
  input.addEventListener('compositionstart', () => (composing = true));
  input.addEventListener('compositionend', () => { composing = false; offerFlight(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.isComposing || composing)) e.preventDefault();
  });
  const send = action('send', local ? say('发送问题', 'Send question') : t('准备研究计划'), () => {});
  send.type = 'submit';
  const shortcut = el('kbd', 'Ctrl / Cmd K', 'shortcut');
  shortcut.setAttribute('aria-hidden', 'true');
  const composer = el('form', undefined, 'composer');
  composer.setAttribute('aria-label', t('航空助手'));
  const imageInput = el('input');
  imageInput.type = 'file';
  imageInput.accept = 'image/png,image/jpeg,image/webp';
  imageInput.hidden = true;
  imageInput.tabIndex = -1;
  imageInput.setAttribute('aria-hidden', 'true');
  const documentInput = el('input');
  documentInput.type = 'file';
  documentInput.accept = '.txt,.pdf,text/plain,application/pdf';
  documentInput.hidden = true;
  documentInput.tabIndex = -1;
  documentInput.setAttribute('aria-hidden', 'true');
  const selectionInputs = el('div', undefined, 'composer-inputs');
  selectionInputs.hidden = true;
  selectionInputs.append(imageInput, documentInput);
  const imageButton = action('image', t('选择图片'));
  const documentButton = action('capture', t('选择文档'));
  imageButton.disabled = !canWrite;
  documentButton.disabled = !canWrite;
  imageInput.disabled = !canWrite;
  documentInput.disabled = !canWrite;
  const selectionRegion = el('div', undefined, 'composer-evidence');
  selectionRegion.hidden = true;
  const feedback = el('p', undefined, 'composer-feedback');
  feedback.setAttribute('role', 'status');
  feedback.setAttribute('aria-live', 'polite');
  const paste = link(t('粘贴行程文字'), '#/capture');
  paste.className = 'composer-paste';
  if (canWrite) paste.onclick = event => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    reviewText(null, paste);
  };
  const selectionTypeText = (record) =>
    ({
      'image/png': t('PNG 图片'),
      'image/jpeg': t('JPEG 图片'),
      'image/webp': t('WebP 图片'),
      'text/plain': t('UTF-8 文本'),
      'application/pdf': 'PDF',
    })[record?.type] || t('文件');
  const selectionNote = (record) => {
    if (canRecognize && record.kind !== 'text')
      return say('选择智能填表后，工作区模型将读取此文件。', 'Choose Autofill flights to send this file to the workspace model.');
    const base =
      record?.kind === 'image'
        ? say('在本机识别登机牌条码。关联航班将保存完整原图。', 'The boarding-pass barcode is read locally. Attaching saves the full image. ')
        : record?.kind === 'text'
          ? record.truncated
            ? t('文本仅在本机预览，超过 20,000 字符的部分已截断；不会上传、解析或写入档案。')
            : t('选择文件不会自动解析。复核行程后可保存草稿。')
          : say('PDF 仅在本机预览文件信息，确认保存前不会上传，不会提取行程。', 'PDF stays local until you save. No itinerary is extracted. ');
    return local ? base + say('移除文件后可继续提问。', 'Remove the file to ask another question.') : base + t('移除后可单独提交文字研究。');
  };
  const applySendState = () => {
    send.disabled = !canWrite || !!selectionOwner?.current;
  };
  const renderSelection = (record) => {
    offerFlight();
    selectionRegion.replaceChildren();
    if (!record) {
      selectionRegion.hidden = true;
      applySendState();
      return;
    }
    selectionRegion.hidden = false;
    const chip = el('div', undefined, 'composer-chip');
    if (record.kind === 'image' && record.previewUrl) {
      const preview = el('img', undefined, 'composer-preview');
      preview.src = record.previewUrl;
      preview.alt = t('所选图片的本地预览');
      chip.append(preview);
    } else if (record.kind === 'text') {
      const textPreview = record.text.length > 240 ? record.text.slice(0, 240) + '…' : record.text;
      chip.append(el('pre', textPreview, 'composer-text-preview'));
    }
    const meta = el('div', undefined, 'composer-chip-meta');
    const displayName = record.name || t('未命名文件');
    const name = el('strong', displayName, 'composer-chip-name');
    name.title = displayName;
    meta.append(
      name,
      el('span', [selectionTypeText(record), formatSelectionSize(record.size)].filter(Boolean).join(' · '), 'composer-chip-detail'),
    );
    const remove = el('button', t('移除'), 'composer-remove');
    remove.type = 'button';
    remove.setAttribute('aria-label', t('移除所选证据'));
    remove.onclick = () => {
      if (!canWrite) return;
      const target = record.kind === 'text' || record.kind === 'pdf' ? documentButton : imageButton;
      selectionOwner?.clear();
      feedback.textContent = t('所选证据已移除。');
      feedback.dataset.error = 'false';
      if (target.isConnected) target.focus({ preventScroll: true });
    };
    if (canWrite && attachFile && ['image', 'pdf'].includes(record.kind)) {
      const attach = el('button', say('关联到航班', 'Attach to flight'), 'attach-file');
      attach.type = 'button';
      attach.onclick = async () => {
        if (attach.ariaBusy === 'true') return;
        attach.ariaBusy = 'true';
        try { await attachFile(record, attach, feedback, record.kind === 'pdf' ? documentButton : imageButton); }
        catch {
          feedback.dataset.error = 'true';
          feedback.textContent = say('暂时无法打开，请检查连接和档案权限。', 'Check your connection and archive access, then try again.');
        } finally { attach.ariaBusy = 'false'; }
      };
      meta.append(attach);
    }
    if (canWrite && canRecognize && record.kind !== 'text') {
      const fill = el('button', say('智能填表', 'Autofill flights'), 'review-file');
      fill.type = 'button';
      fill.onclick = () => reviewText(record, fill);
      meta.append(fill);
    }
    if (canWrite && record.kind === 'text' && !record.truncated) {
      const review = el('button', locale === 'en' ? 'Review itinerary' : '复核行程', 'review-file');
      review.type = 'button';
      review.onclick = () => reviewText(record, review);
      meta.append(review);
    }
    chip.append(meta, remove);
    selectionRegion.append(chip, el('p', selectionNote(record), 'composer-chip-note'));
    applySendState();
  };
  let pickerAttempt = 0;
  const openPicker = (input, button) => () => {
    if (!canWrite || input.disabled) return;
    // Synchronous, still inside the trusted click handler: no await, import
    // or capability probe before the native picker opens.
    input.click();
  };
  imageButton.onclick = openPicker(imageInput, imageButton);
  documentButton.onclick = openPicker(documentInput, documentButton);
  const handleFile = async (input, button, kind) => {
    const attempt = ++pickerAttempt;
    const file = input.files && input.files[0];
    input.value = '';
    if (!file || !canWrite || !selectionOwner || selectionOwner.disposed) {
      if (button.isConnected) button.focus({ preventScroll: true });
      return;
    }
    feedback.textContent = t('正在检查所选文件…');
    feedback.dataset.error = 'false';
    const hadPrevious = !!selectionOwner.current;
    try {
      if (hadPrevious) await selectionOwner.replace(file, { kind });
      else await selectionOwner.select(file, { kind });
      if (attempt !== pickerAttempt || selectionOwner.disposed) return;
      feedback.textContent = t('已在本机选择证据，尚未上传。');
      feedback.dataset.error = 'false';
      // A boarding-pass image goes to the host's scan surface on top of the
      // selection; the chip this selection drew stays visible while the
      // detection runs.
      if (kind === 'image' && scanImage) scanImage(file, button);
    } catch (error) {
      if (attempt !== pickerAttempt || selectionOwner.disposed) return;
      feedback.textContent = t(error?.key || '无法读取所选文件，已保留之前的选择。');
      feedback.dataset.error = 'true';
    } finally {
      if (attempt === pickerAttempt && button.isConnected) button.focus({ preventScroll: true });
    }
  };
  imageInput.addEventListener('change', () => handleFile(imageInput, imageButton, 'image'));
  documentInput.addEventListener('change', () => handleFile(documentInput, documentButton, 'document'));
  for (const [input, button] of [
    [imageInput, imageButton],
    [documentInput, documentButton],
  ]) {
    input.addEventListener('cancel', () => {
      pickerAttempt++;
      input.value = '';
      if (button.isConnected) button.focus({ preventScroll: true });
    });
  }
  const voice = action('microphone', t('语音输入'), () => openDictation(input, scope.signal, locale, glyph('microphone')));
  voice.disabled = !canWrite;
  voice.setAttribute('aria-haspopup', 'dialog');
  composer.append(imageButton, documentButton, voice, input, shortcut, send);
  const conversation = el('div', undefined, 'archive-chat');
  const log = el('div', undefined, 'archive-log');
  log.setAttribute('role', 'log');
  log.setAttribute('aria-label', say('本次对话', 'This conversation'));
  const prompts = el('div', undefined, 'archive-prompts');
  let previousRoute = '';
  const reply = text => {
    const result = archiveReply(text, liveState, { previousRoute });
    previousRoute = result.route || '';
    const destination = link({
      '#/flights': t('飞行档案'), '#/capture': t('录入与复核'),
      '#/favorites': t('收藏夹'), '#/explore': t('探索研究'),
    }[result.href], result.href);
    if (result.href === '#/flights') destination.onclick = event => {
      if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey)
        filterFlights(result.route || result.year || '');
    };
    const answer = block('archive-turn', el('p', text), el('p', result.text), destination);
    if (result.route) {
      const reverse = el('button', say('查返程', 'Reverse route'));
      reverse.type = 'button';
      reverse.onclick = () => reply(result.route.split('-').reverse().join('-'));
      answer.append(reverse);
    }
    log.append(answer);
    while (log.childElementCount > 6) log.firstElementChild.remove();
    log.scrollTop = log.scrollHeight;
    answer.scrollIntoView({ block: 'nearest' });
  };
  if (local) {
    for (const prompt of [say('下一班航班', 'Next flight'), say('今年飞了多少次', 'Stats this year'), say('我的心愿', 'My wishes')]) {
      const choice = el('button', prompt);
      choice.type = 'button';
      choice.onclick = () => reply(prompt);
      prompts.append(choice);
    }
    const clear = el('button', say('清空对话', 'Clear chat'));
    clear.type = 'button';
    clear.onclick = () => {
      log.replaceChildren();
      previousRoute = '';
      input.focus();
    };
    prompts.append(clear);
    conversation.append(log, prompts);
  }
  const submit = () => {
    if (!canWrite || composing) return;
    if (selectionOwner?.current) {
      feedback.textContent = local ? say('请先移除文件再提问。', 'Remove the file before asking a question.')
        : t('请先移除所选证据，再单独提交文字研究。');
      feedback.dataset.error = 'true';
      input.focus({ preventScroll: true });
      return;
    }
    const text = input.value.trim();
    if (text && local) {
      reply(text);
      input.value = '';
      onQuestion('');
      offerFlight();
    } else if (text) openResearch(text);
    else input.focus();
  };
  composer.addEventListener('submit', (e) => {
    e.preventDefault();
    submit();
  });
  if (!canWrite) {
    input.disabled = true;
    send.disabled = true;
  }
  let unsubscribeSelection = null;
  if (selectionOwner) {
    unsubscribeSelection = selectionOwner.subscribe(renderSelection);
    renderSelection(selectionOwner.current);
    scope.add(() => {
      if (unsubscribeSelection) unsubscribeSelection();
      unsubscribeSelection = null;
    });
  } else renderSelection(null);
  const assistant = block(
    'copilot',
    title('explore', t('航空助手'), local ? say('本机档案问答', 'Local archive') : 'Aerion Agent'),
    ...(local ? [conversation] : []),
    composer,
    quick,
    selectionInputs,
    selectionRegion,
    feedback,
    paste,
  );
  if (itinerary) assistant.append(itinerary);
  if (!canWrite) assistant.append(el('p', t('只读成员无法提交研究问题。'), 'composer-note'));
  if (canWrite) {
    const overlayOpen = () => {
      try {
        return !!document.querySelector('dialog[open], [role="dialog"]:not([hidden]), [popover]:popover-open');
      } catch {
        return !!document.querySelector('dialog[open], [role="dialog"]:not([hidden])');
      }
    };
    scope.listen(window, 'keydown', (e) => {
      if (!researchShortcutAllowed(e, input, document.activeElement, overlayOpen())) return;
      e.preventDefault();
      input.focus({ preventScroll: true });
      input.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    });
  }
  let reviewHost = null;
  if (plan && !local) {
    reviewHost = el('div', undefined, 'plan-home');
    reviewHost.hidden = !plan.reviewOpen;
    const reviewView = mountPlanReview(reviewHost, {
      plan,
      mode: 'home',
      onTimeline: (jobId) => openTimeline?.(jobId),
      onClose: () => {
        plan.closeReview();
        if (input.isConnected) input.focus({ preventScroll: true });
      },
    });
    scope.add(() => reviewView.dispose());
  }
  const root = attachNextFlight(
    block(
      'lounge',
      block('panorama', welcome, orbit, flight, apron),
      collection,
      ...(reviewHost ? [reviewHost] : []),
      assistant,
    ),
  );
  root.classList.add('composer-dock');
  mountComposerDock({ composer, scope });
  return root;
}
