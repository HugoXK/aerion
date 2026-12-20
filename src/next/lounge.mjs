import { t, locale } from './messages.mjs';
import { classicExitHref } from './classic-exits.mjs';
import { flightLabel, park, planFor } from './airframe.mjs';
import { nextFlightFacts } from './next-flight.mjs';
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
export function lounge({
  s,
  upcoming,
  selection,
  globe,
  el,
  link,
  append,
  scope,
  question,
  onQuestion,
  openResearch,
  openHall,
  canWrite,
  local,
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
  const flightTitle = block('boarding-title', glyph('plane'), el('strong', t('下一段飞行')));
  const flightActions = block(
    'flight-actions',
    jump(t('录入行程'), '#/capture', 'capture'),
    jump(t('飞行档案'), '#/flights', 'plane'),
    jump(t('探索航线'), '#/explore', 'explore'),
  );
  const flight = block('boarding', flightTitle, flightActions);
  const apron = el('figure', undefined, 'apron');
  apron.hidden = true;
  let parkAbort = null;
  let renderedFacts = undefined;
  let dynamicNodes = [];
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
    const leg = sel?.leg;
    const nodes = [];
    if (leg) {
      const plan = planFor(leg);
      const note = el('small', '', 'equipment-status');
      note.hidden = true;
      nodes.push(
        el('strong', flightLabel(leg) || t('航班号待补充')),
        block('leg', el('span', leg.from), glyph('arrow-right'), el('span', leg.to)),
        el('p', [leg.date, leg.departureTime, plan?.type, leg.cabin].filter(Boolean).join(' · ')),
      );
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
      park(apron, plan, controller.signal).then((visible) => {
        if (!visible) explainAbsence();
      }, explainAbsence);
    } else {
      apron.hidden = true;
      apron.replaceChildren();
      nodes.push(el('strong', t('下一站，去哪里？')), el('p', t('还没有计划中的航班。')));
    }
    dynamicNodes = nodes;
    for (const node of nodes) flightActions.before(node);
    return true;
  };
  renderFlight(currentSelection);
  const attachNextFlight = (root) => {
    root.updateNextFlight = (nextSelection) => {
      currentSelection = nextSelection;
      return renderFlight(nextSelection);
    };
    root.currentNextFlight = () => currentSelection;
    return root;
  };
  scope.add(() => {
    if (parkAbort) parkAbort.abort();
    parkAbort = null;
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
  if (local) {
    return attachNextFlight(block('lounge', block('panorama', welcome, orbit, flight, apron), collection,
      block('copilot', title('flights', t('浏览器档案'), 'Archive'),
        block('composer local-tools',
          jump(t('打开本地工作区'), classicExitHref('legacy.journey'), 'flights'),
          jump(t('CSV / JSON 导入及手工编辑'), classicExitHref('ledger.import'), 'capture'),
          jump(t('账户及同步'), classicExitHref('settings.account'), 'settings')))));
  }
  const input = el('input');
  input.type = 'search';
  input.setAttribute('aria-label', t('航空研究问题'));
  input.placeholder = t('例如，帮我规划一次上海到伦敦的宽体机旅行。');
  input.maxLength = 160;
  input.value = question;
  input.oninput = () => onQuestion(input.value);
  let composing = false;
  input.addEventListener('compositionstart', () => (composing = true));
  input.addEventListener('compositionend', () => (composing = false));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.isComposing || composing)) e.preventDefault();
  });
  const attachment = (name, label) => action(name, label, () => { location.hash = '/capture'; });
  const send = action('send', t('准备研究计划'), () => {});
  send.type = 'submit';
  const shortcut = el('kbd', 'Ctrl / Cmd K', 'shortcut');
  shortcut.setAttribute('aria-hidden', 'true');
  const composer = el('form', undefined, 'composer');
  composer.setAttribute('aria-label', t('航空助手'));
  composer.append(
    attachment('image', t('登机牌图片')),
    attachment('capture', t('行程文字')),
    input,
    shortcut,
    send,
  );
  const submit = () => {
    if (!canWrite || composing) return;
    const text = input.value.trim();
    if (text) openResearch(text);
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
  const assistant = block('copilot', title('explore', t('航空助手'), 'Aerion Agent'), composer);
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
  return attachNextFlight(block('lounge', block('panorama', welcome, orbit, flight, apron), collection, assistant));
}
