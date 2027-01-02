import { legBinding } from '../artefacts.mjs';
import { createDraft, homeBlocked, mountItinerary, mountReview, previewStrings, withdrawPreview } from './capture-preview.mjs';
import { openDictation } from './dictation.mjs';
import { t, locale, selectLanguage, preference } from './messages.mjs';
import { formatDateTime, formatNumber } from '../i18n.mjs';
import { flightLabel, ensureAssets, finishes, hasMask, profile } from './airframe.mjs';
import { wishState, WISH_KINDS, findWish } from '../domain/wishes.mjs';
import { preferences } from './preferences.mjs';
import { glyph, lounge } from './lounge.mjs';
import { bootstrap, api, ServerStore } from '../workspace-api.mjs';
import { readServerFlag, writeServerFlag, readMirror, writeMirror, registerServiceWorker } from '../offline.mjs';
import { resolveArchiveMode } from '../archive-mode.mjs';
import { ArchiveWriteBoundary } from '../archive-write.mjs';
import { StateStore } from '../storage.mjs';
import { searchArchive, equipmentChanged } from '../domain/semantics.mjs';
import { blank, restore, isConfirmed, arc, toCSV } from '../core.mjs';
import { redactText } from '../ingest.mjs';
import { FILE_LIMITS } from '../capture-limits.mjs';
import { collection } from '../domain/collection.mjs';
import { activeAircraftRegistry, activeAirlineRegistry, loadRegistries } from '../domain/registry.mjs';
import { catalogueAirlines, catalogueState, loadCatalogue } from '../domain/catalogue.mjs';
import { assetFor, assetManifestState } from '../domain/assets.mjs';
import { ArchiveController } from './controller.mjs';
import { createDomain } from './production-domain.mjs';
import { ResearchController } from './research.mjs';
import { ResearchPlan, mountPlanReview } from './research-plan.mjs';
import { Scope, environmentClock } from './experience.mjs';
import { mountGlobe } from './globe.mjs';
import { collectionPreview, upcomingDepartures, scheduleMinutes, nextFlightCard, selectNextFlight, localDayOf, timerDelayFor } from './next-flight.mjs';
import { checkedImageType, createSelection, selectionErrorKey } from './selection.mjs';
import {
  resolveAtelierRoute,
  entryTarget,
  flightDetailHash,
  githubSignInReturn,
  takeAtelierReturn,
} from './entry-routes.mjs';
const $ = (id) => document.getElementById(id),
  view = $('view');
const el = (tag, text, cls) => {
  const n = document.createElement(tag);
  if (text !== undefined) n.textContent = String(text);
  if (cls) n.className = cls;
  return n;
};
const append = (n, ...children) => {
  n.append(...children);
  return n;
};
const link = (text, href) => {
  const a = el('a', text);
  a.href = href;
  return a;
};
const panel = (title, ...children) => append(el('section', undefined, 'panel'), el('h2', title), ...children);
const button = (label, run, { disabled = false, primary = false } = {}) => {
  const b = el('button', label, primary ? 'primary' : '');
  b.type = 'button';
  b.disabled = disabled;
  b.onclick = async () => {
    b.disabled = true;
    try {
      await run();
    } catch (e) {
      status(e.message, true);
    } finally {
      if (b.isConnected) b.disabled = disabled;
    }
  };
  return b;
};
const status = (s, error = false) => {
  $('status').textContent = s;
  $('status').dataset.error = String(error);
};
async function probeHealth(signal) {
  try {
    const response = await fetch('/healthz', { cache: 'no-store', signal });
    const json = (response.headers.get('content-type') || '').includes('application/json');
    let data = null,
      malformed = false;
    if (json) {
      try {
        data = await response.json();
        malformed = !data || typeof data !== 'object';
      } catch {
        malformed = true;
      }
    }
    return { ok: response.ok, status: response.status, json, malformed };
  } catch {
    return null;
  }
}
function downloadText(name, text, type = 'application/json') {
  const url = URL.createObjectURL(new Blob([String(text)], { type }));
  const anchor = el('a');
  anchor.href = url;
  anchor.download = name;
  anchor.hidden = true;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
function renderRecovery() {
  const info = recoveryState;
  if (!info) return;
  const resolution = info.resolution;
  recoveryVisible = true;
  stopFlightAlerts();
  $('view').hidden = true;
  $('view').setAttribute('aria-busy', 'false');
  $('archive-banner').hidden = true;
  $('recovery').hidden = false;
  document.documentElement.dataset.recovery = 'true';
  const actions = [];
  if (resolution.mode === 'recovery-corrupt') {
    const boundary = info.boundary;
    const raw = () => {
      try {
        const current = boundary?.readOriginal?.();
        if (current !== null && current !== undefined) return current;
        const preserved = boundary?.readPreservedOriginal?.();
        if (preserved !== null && preserved !== undefined) return preserved;
        return localStorage.getItem('aerion.v1');
      } catch {
        return null;
      }
    };
    actions.push(
      button(
        t('下载原始数据'),
        () => {
          const value = raw();
          if (value === null || value === undefined) {
            status(t('没有可下载的原始数据。'), true);
            return;
          }
          downloadText('aerion-recovery-original.private.json', value);
          status(t('原始数据已下载'));
        },
        { disabled: raw() === null || raw() === undefined },
      ),
      button(
        t('恢复上一份存档'),
        async () => {
          if (!confirm(t('恢复上一份存档？当前损坏的原始数据会先保留。'))) return;
          if (!boundary) throw Error('Recovery is unavailable.');
          await boundary.recoverLocked();
          status(t('已恢复上一份存档，页面将重新载入。'));
          location.reload();
        },
        { disabled: !resolution.recovery?.recoverPrevious, primary: true },
      ),
      button(t('重试连接'), () => location.reload()),
    );
    $('recovery-heading').textContent = t('档案恢复');
    $('recovery-text').textContent = t('当前浏览器档案无法读取，已保留原始数据。');
    $('recovery-detail').textContent = t('下载或恢复前不会覆盖损坏的原始数据。');
    $('recovery-detail').hidden = false;
    $('recovery-actions').replaceChildren(...actions);
    status(t('当前浏览器档案无法读取，已保留原始数据。'), true);
    return;
  }
  const malformed = ['malformed-health', 'session-unavailable', 'unsupported-session-mode', 'invalid-session-role'].includes(
    resolution.reason,
  );
  const text =
    resolution.mode === 'workspace-offline'
      ? t('工作区需要连接服务')
      : resolution.mode === 'mirror-empty'
        ? t('离线 · 尚无可读缓存；恢复连接后重新载入。')
        : malformed
          ? t('节点响应不完整或无法读取。')
          : t('暂时无法连接档案节点');
  actions.push(button(t('重试连接'), () => location.reload(), { primary: true }));
  $('recovery-heading').textContent = t('档案恢复');
  $('recovery-text').textContent = text;
  $('recovery-detail').textContent = '';
  $('recovery-detail').hidden = true;
  $('recovery-actions').replaceChildren(...actions);
  status(text, true);
}
function mountRecovery(resolution, { boundary = null } = {}) {
  recoveryState = { resolution, boundary };
  renderRecovery();
}
function hideRecovery() {
  recoveryVisible = false;
  recoveryState = null;
  const recovery = $('recovery');
  if (recovery) recovery.hidden = true;
  const viewNode = $('view');
  if (viewNode) {
    viewNode.hidden = false;
    viewNode.setAttribute('aria-busy', 'false');
  }
  const actions = $('recovery-actions');
  if (actions) actions.replaceChildren();
  const banner = $('archive-banner');
  if (banner) banner.hidden = true;
  delete document.documentElement.dataset.stale;
  delete document.documentElement.dataset.recovery;
}
function showMirrorBanner() {
  const banner = $('archive-banner');
  if (!banner) return;
  $('archive-banner-text').textContent = t('离线只读 · 显示缓存档案；恢复连接后重新载入。');
  $('archive-retry').textContent = t('重新载入');
  banner.hidden = false;
}
const number = (v) => (Number.isFinite(v) ? new Intl.NumberFormat(locale).format(v) : t('未知'));

const routes = () => [
  ['today', t('总览'), 'Today'],
  ['flights', t('飞行档案'), 'Flights'],
  ['atlas', t('航空地图'), 'Atlas'],
  ['hangar', t('航空图鉴'), 'Hangar'],
  ['capture', t('录入与复核'), 'Capture'],
  ['explore', t('探索研究'), 'Explore'],
  ['passport', t('航空护照'), 'Passport'],
  ['favorites', t('收藏夹'), 'Favorites'],
  ['sync', t('同步与设备'), 'Sync'],
  ['settings', t('设置'), 'Settings'],
];
let question = '';
let selectionOwner = null;
let selectionSessionKey = '';
let scope = new Scope(),
  pageScope = new Scope(),
  archive,
  nodeRequest,
  session,
  research,
  researchPlan,
  airportNames,
  airports,
  world,
  selectedJob = '',
  captureText = '',
  flightQuery = '',
  flightPage = 0,
  hangarKind = 'aircraft',
  hangarPage = 0,
  hangarQuery = '',
  factoryOnly = false,
  catalogueRequest,
  hangarReady = false;
let rendering = false;
const NO_CAPABILITIES = Object.freeze({ edits: false, research: false, attachments: false, sync: false });
let capabilities = NO_CAPABILITIES;
let archiveResolution = null;
let recoveryState = null;
let recoveryVisible = false;
let staticStore = null;
let staticBoundary = null;
let mirrorAt = '';
function getRoute() {
  return resolveAtelierRoute(location.hash);
}
function nav() {
  const r = getRoute();
  $('nav').replaceChildren(
    ...routes().map(([id, title, en]) => {
      const a = link('', '#/' + id);
      a.append(glyph(id), el('span', title));
      if (r.name === id) a.setAttribute('aria-current', 'page');
      return a;
    }),
  );
}
function writable() {
  return !!archive?.state && !archive.busy && !!session && capabilities.edits === true;
}
function canResearch() {
  return writable() && capabilities.research === true;
}
function setCapabilities(next) {
  capabilities = next && typeof next === 'object' ? Object.freeze({ ...NO_CAPABILITIES, ...next }) : NO_CAPABILITIES;
  window.aerionCapabilities = capabilities;
}
// The private picker selection lives only for the current signed-in home visit.
function currentSessionKey() {
  if (!session) return '';
  return [session.mode || '', session.workspace?.id || '', session.session?.id || ''].join('|');
}
// Loading a scan surface never delays the initial journal. A newer file,
// release or navigation supersedes a pending dynamic import.
function mountBoardingScan(options) {
  const element = el('div');
  let scan, disposed = false, generation = 0;
  const ready = import('./boarding-pass-ui.mjs').then(module => {
    if (disposed || options.signal.aborted) return;
    scan = module.mountBoardingScan(options);
    element.replaceChildren(scan.element);
  }).catch(() => { element.textContent = t('设备不支持登机牌条码，请粘贴行程或手动录入。'); });
  return {
    element,
    async handleFile(file) {
      const current = ++generation;
      await ready;
      if (current === generation && !disposed) return scan?.handleFile(file);
    },
    release() { generation++; scan?.release(); },
    dispose() { disposed = true; generation++; scan?.dispose(); },
  };
}
let homeDraft, homeScan, homeReview;
function clearHomeDraft() {
  const draft = homeDraft;
  homeScan?.dispose();
  homeScan = homeReview = null;
  homeDraft = null;
  // Only the home draft's own preview leaves the controller: a file or
  // barcode preview Capture produced itself stays where it is.
  withdrawPreview(archive, draft);
}
// The Capture page keeps one draft for the visit, next to its text, and the
// panel on screen that shows it. A sign-out, a failed session or leaving the
// page drops both through clearCaptureDraft().
let captureDraft = null;
let captureSync = null;
let captureScan = null;
function clearCaptureDraft() {
  captureText = '';
  captureScan?.dispose();
  captureDraft = captureSync = captureScan = null;
}
function disposeSelection() {
  clearHomeDraft();
  if (!selectionOwner) return;
  selectionOwner.dispose();
  selectionOwner = null;
  selectionSessionKey = '';
}
function selectionForHome() {
  const key = currentSessionKey();
  if (selectionOwner && selectionSessionKey !== key) disposeSelection();
  if (!selectionOwner) {
    selectionOwner = createSelection();
    selectionOwner.subscribe(() => {
      if (homeDraft?.record || homeDraft?.fileSource) homeReview?.release();
    });
    selectionSessionKey = key;
  }
  return selectionOwner;
}
function stripExploreInspectorState() {
  try {
    const state = history.state;
    if (!state || typeof state !== 'object' || !Object.hasOwn(state, 'atelierExploreInspector')) return;
    const next = { ...state };
    delete next.atelierExploreInspector;
    history.replaceState(Object.keys(next).length ? next : null, '', location.href);
  } catch {}
}
// Do not use cached private state after an auth failure. No fallback to demo.
function invalidate(message) {
  if (accountGateOpen) return; // the gate owns the document until a session exists
  stripExploreInspectorState();
  question = '';
  disposeSelection();
  session = null;
  if (researchPlan) researchPlan.reset();
  else research?.invalidate();
  selectedJob = '';
  clearCaptureDraft();
  flightQuery = '';
  flightPage = 0;
  hangarQuery = '';
  archive?.invalidate();
  $('identity').textContent = t('未连接');
  $('role').textContent = t('请重新认证');
  status(message, true);
  render();
}
// Drop private state before mounting the account gate.
let accountGateOpen = false;
function forgetPrivateState() {
  stripExploreInspectorState();
  question = '';
  disposeSelection();
  session = null;
  if (researchPlan) researchPlan.reset();
  else research?.invalidate();
  selectedJob = '';
  clearCaptureDraft();
  flightQuery = '';
  flightPage = 0;
  hangarQuery = '';
  archive?.invalidate();
  setCapabilities(NO_CAPABILITIES);
  view.replaceChildren();
  $('identity').textContent = t('未连接');
  $('role').textContent = t('请重新认证');
}
// The boot sentence is true only while the shell is still connecting. Once the
// gate, a recovery panel or the archive has answered, nothing on screen may
// still say so; and a boot that never answers must not keep the sentence for
// ever. BOOT_WATCHDOG_MS is the one threshold and it is the maintainer's to
// change: too short and a slow but working origin is replaced by a retry panel,
// too long and a stalled visitor waits that long for one.
const BOOT_WATCHDOG_MS = 30000;
let bootSettled = false;
let bootWatchdog = null;
// Terminal states only: the gate section is in the document, a recovery panel
// is showing, or the archive has state. A gate module that has been asked for
// but has not mounted yet is not one of them, so a stalled import is caught.
function bootAnswered() {
  return bootSettled || recoveryVisible || Boolean(archive?.state) || Boolean($('atelier-account-gate'));
}
function endBoot() {
  bootSettled = true;
  if (bootWatchdog !== null) {
    clearTimeout(bootWatchdog);
    bootWatchdog = null;
  }
}
// Drop the connecting sentence and the busy view: whatever answers next owns
// the document, and the shell must not still claim it is connecting.
function clearBootStatus() {
  $('status').textContent = '';
  $('view').setAttribute('aria-busy', 'false');
}
function armBootWatchdog(stop) {
  if (bootAnswered()) return;
  bootWatchdog = setTimeout(() => {
    bootWatchdog = null;
    // Re-read the state: the gate or the archive may have answered while the
    // timer was pending, and a recovery panel must never replace either.
    if (bootAnswered()) return;
    stop?.();
    showRecovery(ERROR_RESOLUTION);
  }, BOOT_WATCHDOG_MS);
}
async function requireAccount(error, { joinToken, note = '' } = {}) {
  forgetPrivateState();
  accountGateOpen = true;
  // Cleared before the gate module is even asked for, so a stalled import can
  // never leave the connecting sentence on screen.
  clearBootStatus();
  // The shell stops being shown the moment the node says a sign-in is needed.
  // `next/gate.css` hides it as well, but that file is still on its way, and
  // the visitor must not see the shell the node has just refused to fill.
  view.hidden = true;
  try {
    const { mountAccountGate } = await import('./account-gate.mjs');
    if (recoveryVisible) return;
    // With no token in the call the gate reads one from the address bar, as it
    // always has; the invitation route passes the token it parsed instead.
    await mountAccountGate({ error, joinToken, note });
    endBoot();
  } catch {
    accountGateOpen = false;
    // No gate answered, so the fallback panel is the answer and the shell shows
    // it: the view was hidden for a gate that never came.
    view.hidden = false;
    view.replaceChildren(panel(t('请重新认证'), button(t('重试连接'), () => location.reload())));
    endBoot();
  }
}
const fetchJSON = async (url, signal) => {
  const response = await fetch(url, { credentials: 'same-origin', signal });
  if (!response.ok) throw Error(t('无法读取 ') + url);
  return response.json();
};
// Keep long controls out of the reading flow. Mount once on first use so
// collapsing and reopening preserves the filter selection or unsaved note.
function toolDisclosure(name, label, content) {
  const details = append(el('details', undefined, name), el('summary', label));
  details.addEventListener('toggle', () => {
    if (details.open && !content.parentNode) details.append(content);
  });
  return details;
}

function atlasPanel(state) {
  const say = (zh, en) => locale === 'en' ? en : zh;
  const confirmed = state.flights.filter(isConfirmed);
  const year = el('select'), port = el('select');
  const filters = el('div', undefined, 'action-row atlas-filters');
  for (const [field, label, options] of [
    [year, say('全部年份', 'All years'), [...new Set(confirmed.map(f => f.date?.slice(0, 4)).filter(Boolean))].sort().reverse()],
    [port, say('全部机场', 'All airports'), [...new Set(confirmed.flatMap(f => [f.from, f.to]).filter(Boolean))].sort()],
  ]) {
    field.setAttribute('aria-label', label);
    field.append(new Option(label, ''));
    for (const value of options) field.append(new Option(value, value));
    filters.append(field);
  }
  const summary = el('p', '', 'muted');
  summary.setAttribute('role', 'status');
  const host = el('div');
  let mapScope;
  pageScope.add(() => mapScope?.close());
  const draw = () => {
    const selected = confirmed.filter(f => (!year.value || f.date?.startsWith(year.value)) &&
      (!port.value || f.from === port.value || f.to === port.value));
    summary.textContent = number(selected.length) + say(' 段已确认乘坐', ' confirmed flights');
    mapScope?.close();
    mapScope = new Scope();
    host.replaceChildren(globe({ flights: year.value || port.value ? selected : state.flights }, undefined, mapScope));
  };
  year.onchange = port.onchange = draw;
  filters.append(button(say('重置筛选', 'Reset filters'), () => {
    year.value = port.value = '';
    draw();
  }));
  draw();
  return panel(t('航空地图'),
    toolDisclosure('atlas-options', say('按年份或机场筛选', 'Filter by year or airport'), filters), summary, host);
}

function globe(state, selection, scope = pageScope) {
  const canvas = el('canvas');
  canvas.tabIndex = 0;
  canvas.setAttribute('aria-label', t('个人航空地球，方向键旋转，正负键缩放，Home 重置'));
  const label = el(
    'small',
    (world ? '' : t('底图未加载 · ')) + t('拖动旋转 · 聚焦后滚轮缩放 · 大圆航线，并非实际飞行轨迹'),
  );
  const box = append(el('div'), canvas, label);
  const controller = mountGlobe(canvas, {
    world,
    flights: state.flights,
    airports,
    arc,
    isConfirmed,
    selection,
  });
  scope.add(() => controller.dispose());
  box.updateGlobe = (nextSelection, nextFlights) => controller.update(nextSelection, nextFlights);
  requestAnimationFrame(() => {
    if (canvas.isConnected)
      label.textContent +=
        t(' · 展示最多1000条独立航线；') + (canvas.dataset.unlocated || '0') + t('段缺少机场坐标。');
  });
  return box;
}
function flightRow(f) {
  return append(
    el('div', undefined, 'row'),
    append(
      el('div'),
      el('strong', `${f.from} → ${f.to}`),
      el(
        'small',
        `${f.date} · ${f.flightNumber || t('航班号未知')} · ${f.aircraftActual || t('实际机型未知')}`,
      ),
    ),
    el(
      'span',
      isConfirmed(f)
        ? f.experience === 'evidenced'
          ? t('证据支持')
          : t('旅客确认')
        : f.status === 'scheduled'
          ? t('计划')
          : t('待确认'),
      'pill',
    ),
  );
}
let todayLive = null;
function today(s) {
  let currentState = s;
  let selection = selectNextFlight(currentState.flights, { now: new Date(), localDay: localDayOf() });
  let globeUpdate = () => {};
  let root;
  let timer = 0;
  let disposed = false;
  const apply = (next) => {
    selection = next;
    root?.updateNextFlight(selection, currentState);
    globeUpdate(selection, currentState.flights);
  };
  const tick = () => {
    timer = 0;
    if (disposed) return;
    const now = new Date();
    const boundary = selection.nextReevaluation;
    // Timers longer than 2^31-1 ms are capped (and can fire early, or wrap);
    // never advance the wall clock. Wait for the real boundary and recheck.
    if (boundary !== null && boundary !== undefined && now.getTime() < boundary) {
      schedule();
      return;
    }
    apply(selectNextFlight(currentState.flights, { now, localDay: localDayOf(now) }));
    schedule();
  };
  const schedule = () => {
    if (disposed) return;
    if (timer) clearTimeout(timer);
    timer = 0;
    const boundary = selection.nextReevaluation;
    if (boundary === null || boundary === undefined) return;
    timer = setTimeout(tick, timerDelayFor(boundary, Date.now()));
  };
  const recompute = (now = new Date()) => {
    if (disposed) return;
    apply(selectNextFlight(currentState.flights, { now, localDay: localDayOf(now) }));
    schedule();
  };
  // The composer's Paste control and a selected text document both open the
  // one disclosure below the composer; its text is the visit's own draft.
  function reviewText(record = null, opener = null) {
    if (!writable() || !homeReview) return;
    const owner = selectionForHome();
    if (record && (owner.current !== record || record.truncated)) return;
    if (record && record.kind !== 'text') {
      const file = owner.fileFor(record);
      if (file && recognitionTools()) {
        homeReview.open(opener);
        homeReview.review.recognize(file, record);
      }
      return;
    }
    if (record) homeReview.load(record, opener);
    else homeReview.open(opener);
  }
  // One disclosure per render of home, always on the visit's draft, so a
  // re-render keeps the text, the open state and the place focus returns to.
  // The text reaches Capture in memory only when the traveller follows the
  // link there; nothing is written to storage or history.
  function homeItinerary() {
    if (!writable()) return null;
    const owner = selectionForHome();
    homeDraft ??= createDraft(owner);
    const draft = homeDraft;
    // The shared scan surface lives in the same disclosure as the text
    // itinerary. The composer's image picker is the only picker; this
    // surface takes the File the host hands it and keeps the capability
    // probe, the detection, the year confirmation and the local preview.
    // A re-render replaces it: its in-flight scan drops its result, and the
    // URL it borrowed goes back unrevoked to the selection that owns it.
    homeScan?.dispose();
    homeScan = mountBoardingScan({
      archive,
      signal: pageScope.signal,
      writable,
      // The composer's selection owns the preview URL; the scan surface only
      // borrows the current one, and only for an image that is a selection.
      borrowPreviewUrl: () => (owner.current?.kind === 'image' ? owner.current?.previewUrl : '') || '',
      isCurrent: () => homeDraft === draft && !owner.disposed &&
        (!draft.record || (draft.record === owner.current && draft.generation === owner.generation)),
      // Replacing the image withdraws only the barcode preview this draft's
      // own confirmed scan produced; Capture's preview is not ours to touch.
      onClearCandidates() {
        if (draft.preview?.parsed?.format === 'barcode') {
          withdrawPreview(archive, draft);
          draft.version++;
          draft.preview = null;
          homeReview?.review.draw();
        }
      },
      onManual() {
        // The manual button is already inside the disclosure. Its normal
        // restore path preserves in-panel focus, but this explicit action
        // must move the traveller to the editable itinerary.
        homeReview?.expand('input');
        if (homeReview && !homeReview.input.hidden) homeReview.input.focus();
      },
      onParsed(preview) {
        homeReview?.review.show(preview);
      },
      onRemove() {
        // The image left the scan surface; the composer chip goes with it.
        owner.clear();
      },
    });
    // A successful replace emits before the new image is handed to the
    // scanner. Failed replacements keep the previous selection and scan.
    const scan = homeScan;
    pageScope.add(owner.subscribe(() => scan.release()));
    homeReview = mountItinerary({
      recognition: recognitionTools(),
      archive, draft, owner, writable,
      isCurrent: () => homeDraft === draft && !owner.disposed &&
        (!draft.record || (draft.record === owner.current && draft.generation === owner.generation)),
      // The rule of main's review window, read live: an itinerary still open
      // in Capture takes precedence over a new import.
      isBlocked: () => homeBlocked({ captureText, preview: archive.preview, draftPreview: draft.preview }),
      scan: homeScan.element,
      transfer(draft) {
        captureText = draft.text;
        homeScan?.dispose();
        homeScan = null;
        homeDraft = homeReview = null;
      },
    });
    return homeReview;
  }
  root = lounge({
    s,
    state: currentState,
    selection,
    selectionOwner: selectionForHome(),
    canRecognize: !!recognitionTools(),
    reviewText,
    attachFile: capabilities.attachments && archive.canManageFiles() && (async (record, trigger, feedback, fallback) => {
      const owner = selectionOwner, signal = pageScope.signal, key = currentSessionKey(), controller = archive;
      const active = () => !signal.aborted && owner?.current === record && controller === archive &&
        capabilities.attachments && key === currentSessionKey();
      const { chooseFlight } = await import('./flight-files.mjs');
      if (!active()) return;
      if (!writable() || archive.preview) throw Error('Busy');
      chooseFlight({ archive, owner, record, trigger, feedback, fallback, view, signal, active, session,
        say: (zh, en) => locale === 'en' ? en : zh, el, button, status });
    }),
    // A boarding-pass image chosen in the composer: the disclosure opens on
    // the scan surface, which takes the File from the host's own picker and
    // borrows the object URL the composer's selection already holds, so a
    // pick still creates exactly one URL for the page. The composer chip
    // stays visible while the detection runs, and the page does not move:
    // focus stays with the composer, as the composer's own focus calls
    // already promise, and the scan surface reports through its live region.
    scanImage: (file, opener) => {
      homeReview?.open(opener, { quiet: true });
      const type = selectionForHome().current?.type;
      homeScan?.handleFile(type && type !== file.type ? file.slice(0, file.size, type) : file);
    },
    itinerary: homeItinerary()?.element,
    globe: (state) => {
      const box = globe(state, selection);
      globeUpdate = box.updateGlobe;
      return box;
    },
    el,
    link,
    append,
    scope: pageScope,
    question,
    onQuestion: (value) => (question = value),
    plan: researchPlan,
    canWrite: session.mode === 'static' ? writable() : canResearch(),
    local: session.mode === 'static',
    filterFlights(value) { flightQuery = value; },
    openResearch(text) {
      researchPlan.beginHomeReview(text);
    },
    openTimeline(jobId) {
      researchPlan.closeReview();
      selectedJob = jobId || '';
      location.hash = '/explore';
    },
    openHall(kind) {
      factoryOnly = false;
      hangarKind = kind;
      hangarQuery = '';
      hangarPage = 0;
      location.hash = '/hangar';
    },
    notify: (message) => status(message),
  });
  schedule();
  pageScope.listen(document, 'visibilitychange', () => {
    if (!document.hidden) recompute();
  });
  pageScope.add(() => {
    disposed = true;
    if (timer) clearTimeout(timer);
    timer = 0;
  });
  view.append(root);
  // The disclosure mounts from the visit's draft: one that was open is open
  // again after this render, with the same text and place focus returns to.
  return {
    refresh(state) {
      currentState = state;
      recompute();
    },
  };
}
// A private what-if comparison. These choices never enter the flight ledger.
function compareBookings(state) {
  const say = (zh, en) => locale === 'en' ? en : zh;
  const root = el('details', undefined, 'panel booking-compare');
  root.append(el('summary', say('选航班 · 对比收藏机会', 'Compare flights for your collection')));
  const form = el('form');
  form.autocomplete = 'off';
  const grid = el('div', undefined, 'booking-options');
  const results = el('div', undefined, 'booking-options');
  const message = el('p', '', 'muted');
  message.setAttribute('role', 'status');
  const fields = [];
  const hint = el('p', say('按订票页填写实际承运航司和计划机型。只对比本机档案，不查余票，不保存。',
    'Use the operator and planned type from the booking page. Local comparison only. No availability check or save.'), 'muted');
  const title = i => say('方案 ', 'Option ') + (i ? 'B' : 'A');
  for (let i = 0; i < 2; i++) {
    const group = el('fieldset');
    group.append(el('legend', title(i)));
    const pair = {};
    for (const [key, label] of [['operatingCarrier', say('承运航司', 'Operating airline')],
      ['aircraftPlanned', say('计划机型', 'Planned aircraft')]]) {
      const select = el('select');
      select.name = key + i;
      select.append(new Option(say('尚未确定', 'Unknown'), ''));
      group.append(append(el('label', label), select));
      pair[key] = select;
    }
    grid.append(group);
    fields.push(pair);
  }
  function populate() {
    const airlines = activeAirlineRegistry().entities;
    const types = activeAircraftRegistry().entities;
    for (const pair of fields) {
      for (const [key, entries] of [['operatingCarrier', airlines], ['aircraftPlanned', types]]) {
        const select = pair[key];
        const previous = select.value;
        select.length = 1;
        for (const row of entries.filter(x => x.included !== false).sort((a, b) => a.code.localeCompare(b.code)))
          select.append(new Option(row.code + ' · ' + row.name, row.code));
        select.value = previous;
      }
    }
  }
  const clear = () => { message.textContent = ''; results.replaceChildren(); };
  root.addEventListener('toggle', () => {
    if (!root.open || form.parentNode) return;
    root.append(form);
    populate();
    loadRegistries().then(() => {
      if (root.isConnected) populate();
    });
  });
  form.oninput = clear;
  form.onreset = clear;
  const submit = el('button', say('对比', 'Compare'), 'primary');
  submit.type = 'submit';
  const reset = el('button', say('清空', 'Clear'));
  reset.type = 'reset';
  form.append(hint, grid, append(el('div', undefined, 'action-row'), submit, reset), message, results);
  form.onsubmit = event => {
    event.preventDefault();
    clear();
    const options = fields.map(pair => ({
      status: 'scheduled', operatingCarrier: pair.operatingCarrier.value, aircraftPlanned: pair.aircraftPlanned.value,
    }));
    if (options.some(x => !x.operatingCarrier && !x.aircraftPlanned)) {
      message.textContent = say('请为每个方案至少选择一项。', 'Choose at least one field per option.');
      return;
    }
    const reports = options.map(option => collectionPreview(option, state));
    const names = [say('航司', 'Airline'), say('机型', 'Aircraft'), say('组合', 'Pairing')];
    for (const [i, report] of reports.entries()) {
      const card = el('section', undefined, 'booking-result');
      card.append(el('h3', title(i)));
      if (report.wishes.length) card.append(el('p', say('命中心愿 · ', 'Wish match · ') +
        report.wishes.map(w => w.code).join(' · '), 'booking-match'));
      for (const [index, fact] of report.facts.entries()) {
        const text = {
          repeat: say('已乘坐 ' + fact.count + ' 次', 'Confirmed trips · ' + fact.count),
          possible: say('有望首次记录', 'Potential first'),
          missing: say('待核对', 'Check booking'),
          incomplete: say(fact.gaps + ' 段信息不全', 'Incomplete records · ' + fact.gaps),
          empty: say('暂无已确认行程', 'No confirmed history'),
        }[fact.state];
        card.append(append(el('div', undefined, 'booking-stat'),
          el('span', names[index] + (fact.code ? ' · ' + fact.code : '')), el('strong', text)));
      }
      results.append(card);
    }
    const [a, b] = reports.map(report => report.wishes);
    const only = (left, right) => left.filter(w => !right.some(x => x.kind === w.kind && x.code === w.code));
    const differences = [only(a, b), only(b, a)].map((rows, i) => rows.length
      ? title(i) + say(' 独有心愿 · ', ' uniquely matches · ') + rows.map(x => x.code).join(' · ') : '').filter(Boolean);
    message.textContent = differences.join(' / ') || say('两项方案命中的心愿相同。', 'Both options match the same wishes.');
    if (!a.length && !b.length) message.textContent = say('两个方案均未命中已保存的心愿。', 'Neither option matches a saved wish.');
  };
  return root;
}

function departureBoard(flights, search) {
  const say = (zh, en) => locale === 'en' ? en : zh;
  const root = el('section', undefined, 'departure-board');
  const heading = el('h2');
  const cards = el('div', undefined, 'departure-cards');
  const more = el('button');
  more.type = 'button';
  root.append(append(el('div', undefined, 'action-row'), heading,
    button(say('搜索档案', 'Search archive'), () => search.focus())), el('p', say('按档案中的当地时间显示，非实时航班动态。',
    'Local times from your archive. No live flight updates.'), 'muted'), cards, more);
  const span = minutes => {
    const days = Math.floor(minutes / 1440), hours = Math.floor(minutes / 60) % 24, mins = minutes % 60;
    return [days && days + say('天', 'd'), hours && hours + say('小时', 'h'),
      mins && mins + say('分钟', 'm')].filter(Boolean).join(' ');
  };
  let visible = 3, timer, items = [], boundary, clocks = [];
  function stop() { clearTimeout(timer); }
  function syncVisibility() {
    if (!items.length || search.value.trim()) root.remove();
    else if (root.parentNode !== view) view.prepend(root);
  }
  function refresh() {
    stop();
    if (document.hidden) return;
    const now = Date.now();
    items = upcomingDepartures(flights, { now });
    syncVisibility();
    if (!items.length) return;
    boundary = items.reduce((at, item) => Math.min(at, item.nextReevaluation), Infinity);
    heading.textContent = say('即将出发', 'Upcoming departures') + ' · ' + items.length;
    const expanded = new Set([...cards.querySelectorAll('details[open]')].map(row => row.dataset.id));
    const focused = cards.contains(document.activeElement) ? document.activeElement.closest('details')?.dataset.id : null;
    cards.replaceChildren();
    clocks = [];
    for (const [index, item] of items.slice(0, visible).entries()) {
      const { leg } = item;
      const card = nextFlightCard(item);
      const row = el('details', undefined, 'departure-ticket');
      row.dataset.id = leg.id;
      row.open = expanded.has(leg.id);
      const face = el('summary');
      const count = el('span', undefined, 'departure-count');
      const number = leg.flightNumber ? flightLabel(leg) : say('航班号待补充', 'Flight number missing');
      face.append(append(el('span', undefined, 'departure-strip'), el('strong', number), count));
      const route = el('span', undefined, 'departure-route');
      const port = (code, point) => append(el('span', undefined, 'departure-port'),
        el('strong', code), el('span', point.time || say('时间待补充', 'Time missing')),
        el('small', point.date || say('日期待补充', 'Date missing')));
      route.append(port(card.from, card.departure), el('span', '→', 'departure-path'), port(card.to, card.arrival));
      face.append(route);
      const next = items[index + 1];
      const { duration, inconsistent, gap } = scheduleMinutes(item, now, next);
      const facts = [duration && span(duration), card.aircraftPlanned && say('计划 ', 'Planned ') + card.aircraftPlanned,
        leg.seat && say('座位 ', 'Seat ') + leg.seat].filter(Boolean);
      face.append(append(el('span', undefined, 'departure-strip'), el('span', facts.join(' · ')),
        el('span', say('详情', 'Details'), 'departure-toggle')));
      const body = el('div', undefined, 'departure-info');
      for (const [code, point] of [[card.from, card.departure], [card.to, card.arrival]]) {
        body.append(el('p', (airports.get(code)?.[1] || code) + ' · ' +
          (point.zone || say('时区未记录', 'Zone missing'))));
      }
      if (leg.operatingCarrier) body.append(el('p', say('承运航司 ', 'Operator ') + leg.operatingCarrier));
      if (inconsistent) body.append(el('p', say('到达时间未晚于出发时间，请核对日期和时区。',
        'Arrival is not after departure. Check dates and zones.')));
      else if (!duration) body.append(el('p', say('计算时长需要两端明确的日期、时间和时区。',
        'Duration requires unambiguous dates, times and zones at both airports.')));
      if (gap !== null) {
        const onward = next.leg;
        const label = [flightLabel(onward), onward.to].filter(Boolean).join(' · ');
        const interval = gap < 0 ? say('时间重叠 ', 'Overlap ') + span(-gap)
          : gap === 0 ? say('到达与起飞同时', 'No time between flights')
          : say('计划间隔 ', 'Scheduled gap ') + span(gap);
        face.insertBefore(append(el('span', undefined, 'departure-strip'),
          el('span', say('下一段 ', 'Next ') + label),
          el('strong', interval, gap <= 0 ? 'plan-warning' : '')), face.lastElementChild);
        body.append(el('p', [card.to, card.arrival.date + ' ' + card.arrival.time + say(' 到达', ' arrival'),
          onward.date + ' ' + next.time + say(' 起飞', ' departure')].join(' · ')),
        el('p', gap <= 0 ? say('请核对两段航班的日期、时间和时区。', 'Check both dates, times and zones.')
          : say('仅按计划时间计算。能否衔接请向航司确认。', 'Based on scheduled times. Check transfer requirements with the airline.')),
        button(say('查看下一段 ', 'View next flight ') + label, () => {
          if (index + 1 >= visible) {
            visible += 6;
            refresh();
          }
          const target = [...cards.children].find(ticket => ticket.dataset.id === String(onward.id));
          if (target) {
            target.open = true;
            target.querySelector('summary').focus();
            target.scrollIntoView({ block: 'nearest' });
          }
        }));
      }
      row.append(face, body);
      cards.append(row);
      if (focused === leg.id) face.focus({ preventScroll: true });
      if (item.precision === 'minute' && !item.ambiguous) clocks.push({ count, at: item.instant });
      else count.textContent = item.reason === 'date-only' ? say('仅日期', 'Date only')
        : say('请核对时间和时区', 'Check time and zone');
    }
    more.hidden = items.length <= visible;
    more.textContent = say('再看 ', 'Show ') + Math.min(Math.max(0, items.length - visible), 6) + say(' 段', ' more');
    tick();
  }
  function tick() {
    const now = Date.now();
    if (document.hidden) return;
    if (now >= boundary) return refresh();
    for (const { count, at } of clocks) {
      const value = span(Math.ceil((at - now) / 60000));
      count.textContent = say('计划起飞还有 ' + value, 'Scheduled in ' + value);
    }
    timer = setTimeout(tick, Math.min(timerDelayFor(boundary, now), 60000 - now % 60000));
  }
  more.onclick = () => {
    const first = visible;
    visible += 6;
    refresh();
    cards.children[first]?.querySelector('summary')?.focus();
  };
  pageScope.listen(document, 'visibilitychange', refresh);
  pageScope.listen(window, 'pageshow', refresh);
  pageScope.listen(search, 'input', syncVisibility);
  pageScope.add(stop);
  refresh();
}
// The dialog belongs to this render. No private fields or record IDs go in
// the URL, browser history, or a second draft store.
function recognitionTools() {
  if (!session?.localModel?.enabled || !writable() || !nodeRequest) return null;
  return {
    request: nodeRequest,
    redact: text => redactText(text).text,
    open: (fields, saved) => flightEditor(null, fields, saved),
  };
}

function flightEditor(leg = null, suggestion = null, saved = null, draft = null) {
  const say = (zh, en) => locale === 'en' ? en : zh;
  const epoch = archive.epoch;
  const mode = session.mode, owner = archive;
  const draftOnly = !leg && mode === 'mirror';
  const editable = draftOnly || (writable() && !archive.preview);
  const dialog = el('dialog', undefined, 'leg-editor');
  const title = el('h2', leg ? leg.from + ' → ' + leg.to : say('添加航班', 'Add flight'));
  if (draftOnly) title.textContent = say('离线航班草稿', 'Offline flight draft');
  title.id = 'leg-editor-title';
  dialog.setAttribute('aria-labelledby', title.id);
  const form = el('form', undefined, 'form');
  form.autocomplete = 'off';
  const controls = new Map();
  const problem = el('p', '', 'plan-warning');
  problem.setAttribute('role', 'alert');
  const compact = !leg && !suggestion;
  const extras = append(el('details', undefined, 'flight-extras'),
    el('summary', say('更多信息 · 航司、时间、机型和座位', 'More details · Airlines, times, aircraft and seat')));
  extras.open = !compact;
  form.addEventListener('invalid', event => {
    if (extras.contains(event.target)) extras.open = true;
  }, true);
  const group = (zh, en, parent = extras) => {
    const fieldset = append(el('fieldset'), el('legend', say(zh, en)));
    parent.append(fieldset);
    return fieldset;
  };
  const field = (parent, name, zh, en, type = 'text', choices = null) => {
    const control = el(choices ? 'select' : type === 'textarea' ? 'textarea' : 'input');
    if (choices) {
      for (const [value, label] of choices) control.append(new Option(label, value));
    } else if (type !== 'textarea') control.type = type;
    control.name = name;
    control.disabled = !editable;
    control.required = ['date', 'from', 'to', 'status'].includes(name);
    control.value = leg?.[name] || suggestion?.[name] || (name === 'status' ? 'unknown' : '');
    if (name.endsWith('Zone')) control.placeholder = 'Asia/Shanghai';
    if (name === 'note') control.maxLength = 500;
    controls.set(name, control);
    // Mount suggestion hosts before focus. Moving a focused input when
    // the lazy search module resolves can interrupt typing.
    const search = editable && ['from', 'to', 'marketingCarrier', 'operatingCarrier', 'aircraftPlanned', 'aircraftActual'].includes(name);
    parent.append(append(el('label', say(zh, en)), search ? append(el('span', undefined, 'entity-combobox'), control) : control));
    return control;
  };
  const route = group('航段', 'Journey', form);
  const number = field(route, 'flightNumber', '航班号', 'Flight number');
  number.autocapitalize = 'characters';
  number.spellcheck = false;
  // Only rewrite a complete flight number. Leave IME composition and
  // unrelated text alone, and preserve the cursor during inline edits.
  number.addEventListener('input', event => {
    if (event.isComposing) return;
    const clean = text => text.normalize('NFKC').toUpperCase().replace(/[\s\u2010\u2011\u2013-]/g, '');
    if (!/^(?:[A-Z]{2,3}|[A-Z]\d|\d[A-Z])\s*[\u2010\u2011\u2013-]?\s*\d{1,4}$/i.test(number.value.normalize('NFKC').trim())) return;
    const code = clean(number.value);
    if (code === number.value) return;
    const cursor = clean(number.value.slice(0, number.selectionStart)).length;
    number.value = code;
    number.setSelectionRange(cursor, cursor);
  });
  const date = field(route, 'date', '出发日期', 'Departure date', 'date');
  const state = field(route, 'status', '状态', 'Status', 'select', [
    ['scheduled', say('计划', 'Scheduled')], ['flown', say('已乘坐', 'Flown')],
    ['cancelled', say('已取消', 'Cancelled')], ['diverted', say('备降', 'Diverted')],
    ['unknown', say('待确认', 'Unknown')],
  ]);
  if (compact) {
    date.value = localDayOf();
    const days = el('div', undefined, 'entry-days');
    for (const [offset, label] of [[-1, say('昨天', 'Yesterday')], [0, say('今天', 'Today')], [1, say('明天', 'Tomorrow')]]) {
      days.append(button(label, () => {
        const day = new Date();
        day.setDate(day.getDate() + offset);
        date.value = localDayOf(day);
        for (const type of ['input', 'change']) date.dispatchEvent(new Event(type, { bubbles: true }));
      }));
    }
    date.closest('label').after(days);
  }
  let explicit = !compact;
  state.onchange = () => { explicit = true; };
  date.onchange = () => {
    if (!explicit) state.value = date.value && date.value <= localDayOf() ? 'unknown' : 'scheduled';
  };
  field(route, 'from', '出发机场 IATA', 'From (IATA)');
  field(route, 'to', '到达机场 IATA', 'To (IATA)');
  form.append(extras);
  const carrier = group('航司', 'Airlines');
  field(carrier, 'marketingCarrier', '销售航司代码', 'Marketing carrier code');
  field(carrier, 'operatingCarrier', '实际承运航司代码', 'Operator code');
  const time = group('当地时间', 'Local times');
  field(time, 'departureTime', '出发时间', 'Departure time', 'time');
  field(time, 'departureZone', '出发时区', 'Departure zone');
  field(time, 'arrivalDate', '到达日期（跨日）', 'Arrival date (overnight)', 'date');
  field(time, 'arrivalTime', '到达时间', 'Arrival time', 'time');
  field(time, 'arrivalZone', '到达时区', 'Arrival zone');
  const cabin = group('乘坐体验', 'On board');
  field(cabin, 'aircraftPlanned', '计划机型代码', 'Planned aircraft code');
  field(cabin, 'aircraftActual', '实际机型代码', 'Actual aircraft code');
  field(cabin, 'registration', '飞机注册号', 'Registration');
  field(cabin, 'seat', '座位', 'Seat');
  field(cabin, 'cabin', '舱位', 'Cabin', 'select', [
    ['', say('未知', 'Unknown')], ['F', say('头等舱', 'First')], ['J', say('公务舱', 'Business')],
    ['W', say('超级经济舱', 'Premium economy')], ['Y', say('经济舱', 'Economy')],
  ]);
  field(extras, 'note', '私人备注', 'Private note', 'textarea');
  const values = () => Object.fromEntries(new FormData(form));
  const initial = JSON.stringify(values());
  const cancel = () => {
    if (!editable || initial === JSON.stringify(values()) ||
        confirm(say('放弃未保存的修改？', 'Discard unsaved changes?'))) dialog.close();
  };
  dialog.oncancel = event => { event.preventDefault(); cancel(); };
  const preventLoss = event => {
    if (editable && dialog.open && initial !== JSON.stringify(values())) {
      event.preventDefault();
      event.returnValue = true;
    }
  };
  window.addEventListener('beforeunload', preventLoss);
  let disposeSearch, disposeLookup;
  const release = () => {
    window.removeEventListener('beforeunload', preventLoss);
    disposeSearch?.();
    disposeLookup?.();
  };
  const signal = pageScope.signal;
  signal.addEventListener('abort', release, { once: true });
  dialog.onclose = () => {
    release();
    signal.removeEventListener('abort', release);
    dialog.remove();
  };
  const actions = append(el('div', undefined, 'action-row'), button(t('关闭'), cancel));
  const current = () => !signal.aborted && owner === archive && archive.epoch === epoch && dialog.open;
  const changed = () => window.dispatchEvent(new Event('aerion-drafts'));
  const draftError = error => {
    problem.textContent = error?.message === 'stale' ? say('草稿已更改或删除，请重新打开。', 'Draft changed or deleted. Reopen it.')
      : error?.message === 'empty' ? say('请至少填写一项航班信息。', 'Enter at least one flight detail.')
      : say('未能保存草稿，请检查字段长度和浏览器存储权限。', 'Draft not saved. Check field lengths and browser storage.');
  };
  const keep = async () => {
    if (form.inert) return;
    form.inert = true;
    const fields = values();
    try {
      const { draftInbox } = await import('./flight-drafts.mjs');
      if (!current()) return;
      await draftInbox(mode, owner).save(fields, draft);
      if (!current()) return;
      dialog.close();
      changed();
      status(mode === 'workspace' ? say('草稿已暂存在当前标签页。', 'Draft saved in this tab.')
        : say('已存到本机。可在飞行档案中继续填写。', 'Draft saved on device. Resume it in Flights.'));
    } catch (error) { if (current()) draftError(error); }
    finally { form.inert = false; }
  };
  const review = el('section', undefined, 'duplicate-review');
  review.tabIndex = -1;
  review.hidden = true;
  form.addEventListener('input', event => {
    if (!review.contains(event.target)) review.hidden = true;
  });
  const commit = async (action, selection = null) => {
    if (draftOnly || form.inert) return;
    if (!leg && mode !== 'static' && !navigator.onLine) {
      problem.textContent = mode === 'workspace'
        ? say('已离线，请暂存到本标签页，联网后再保存。', 'Offline. Keep this draft in the tab and save when connected.')
        : say('已离线，请存为本机草稿，联网后再保存。', 'Offline. Save a device draft and review after reconnecting.');
      return;
    }
    const fields = values();
    if (fields.flightNumber) fields.flightNumber = fields.flightNumber.trim().replace(/ +/g, '').toUpperCase();
    if (action === 'delete' && !confirm(say('删除此航段？', 'Delete this flight? ') + title.textContent + ' · ' + leg.date)) return;
    const snapshot = JSON.stringify(values());
    form.inert = true;
    try {
      let inbox;
      let command = { action, id: leg?.id, revision: leg?.revision, fields };
      if (action === 'create') {
        const { draftInbox, duplicateReview, showDuplicate } = await import('./flight-drafts.mjs');
        if (draft) {
          inbox = draftInbox(mode, owner);
          const rows = await inbox.list();
          if (!rows.some(row => row.id === draft.id && row.version === draft.version)) return draftError(Error('stale'));
        }
        if (!current() || snapshot !== JSON.stringify(values()) || (selection && snapshot !== selection.snapshot)) {
          problem.textContent = say('内容已变化，请重新核对。', 'Details changed. Review again.');
          review.hidden = true;
          return;
        }
        const match = duplicateReview(fields, owner.state.flights);
        if (selection) {
          const { original, patch } = selection;
          if (review.hidden || match?.original?.id !== original.id || match.original.revision !== original.revision ||
              !Object.keys(patch).length || !Object.keys(patch).every(k => match.changes.includes(k) && fields[k] === patch[k]))
            throw Object.assign(Error(), { code: 'stale_flight' });
          command = { action: 'edit', id: original.id, revision: original.revision, fields: patch };
        } else if (match) {
          form.inert = false;
          problem.textContent = '';
          return showDuplicate({ host: review, review: match, controls, fields, say, el, button, draft,
            apply: choice => commit('create', { ...choice, snapshot }) });
        }
      }
      if (!selection && action !== 'delete' && ['flown', 'diverted'].includes(fields.status) && fields.status !== leg?.status &&
          !confirm(say('确认本人乘坐了这个航段？', 'Confirm you travelled on this flight?'))) return;
      await owner.changeFlight(command, epoch);
      if (inbox) {
        try { await inbox.remove(draft); }
        catch {
          status(say('航班已保存，草稿未删除。请检查草稿列表。', 'Flight saved. Check the remaining draft.'), true);
          return;
        } finally { changed(); }
      }
      saved?.();
      if (dialog.isConnected) dialog.close();
      status(action === 'delete' ? say('航段已删除。', 'Flight deleted.') : say('航段已保存。', 'Flight saved.'));
    } catch (error) {
      form.inert = false;
      const messages = {
        duplicate_flight: say('已有相同航段，请编辑原记录。', 'This flight already exists. Edit the original record.'),
        attached_flight: say('请先从航班列表中移除关联附件。', 'Remove linked files from the flight list before deleting.'),
        stale_flight: say('航段已变化，请重新打开。', 'Flight changed. Reopen the record.'),
      };
      const message = messages[error.code] || error.message;
      if (!dialog.isConnected) return status(message, true);
      problem.textContent = message;
      const control = controls.get(error.details?.path?.split('.').pop());
      if (control) {
        control.setCustomValidity(message);
        control.oninput = () => { control.setCustomValidity(''); problem.textContent = ''; };
        control.reportValidity();
      }
    } finally { form.inert = false; }
  };
  form.onsubmit = event => {
    event.preventDefault();
    if (draftOnly) keep();
    else if (editable) commit(leg ? 'edit' : 'create');
  };
  if (editable && !leg) {
    const tab = mode === 'workspace';
    actions.append(button(tab ? say('暂存到本标签页', 'Keep in tab') : say('存为本机草稿', 'Save device draft'), keep));
    form.append(el('small', tab ? say('暂存内容会在关闭或刷新标签页时清除。', 'Closing or refreshing this tab clears its drafts.')
      : say('本机草稿含私人信息，不会自动同步。', 'Device drafts include private details and never sync automatically.'), 'muted'));
  }
  if (editable && !draftOnly) {
    const save = el('button', say('保存航班', 'Save flight'), 'primary');
    save.type = 'submit';
    actions.append(save);
    if (leg) actions.append(button(say('删除航段', 'Delete flight'), () => commit('delete')));
  } else if (archive.preview) form.append(el('p', say('请先完成行程复核。', 'Finish your itinerary review first.')));
  if (leg) form.append(el('small', isConfirmed(leg) ? say('档案已确认乘坐', 'Confirmed in archive')
    : say('档案未确认乘坐', 'Unconfirmed in archive'), 'muted'));
  form.append(review, problem, actions);
  dialog.append(title, form);
  view.append(dialog);
  dialog.showModal();
  if (draftOnly) return;
  import('./flight-lookup.mjs').then(({ connectLookup }) => {
    if (!signal.aborted && dialog.open && dialog.isConnected)
      disposeLookup = connectLookup({ controls, leg, request: editable ? nodeRequest : null,
        flights: archive.state.flights, say, dialog, editable,
        add: !leg && !suggestion ? items => archive.addOccurrences(items, epoch) : null, status });
  }).catch(() => {});
  if (editable) {
    import('./editor-search.mjs').then(({ connectSearch }) => {
      if (signal.aborted || !dialog.open || !dialog.isConnected) return;
      disposeSearch = connectSearch({ controls, airports, airportNames, loadRegistries, say });
    }).catch(() => {
      if (!signal.aborted && dialog.open)
        problem.textContent = say('搜索暂不可用，请直接填写代码。', 'Search unavailable. Enter codes directly.');
    });
  }
}

function importAction() {
  const local = session.mode === 'static';
  const label = local ? (locale === 'en' ? 'Import or restore' : '导入或恢复档案') :
    (locale === 'en' ? 'Import CSV' : '导入 CSV');
  return button(label, async () => {
    const signal = pageScope.signal, owner = archive;
    const { openArchiveTools } = await import('./archive-tools.mjs');
    if (!signal.aborted && owner === archive && writable() && !archive.preview)
      openArchiveTools({ archive, airports, local, locale, view, el, append, button, downloadText, status,
        previousStore: local && archive.canRestore() ? staticStore : null });
  });
}

// Files linked to each leg, by leg id. The list and the flight detail count
// the same way.
function flightFileCounts(s) {
  const fileCounts = new Map();
  for (const item of s.artifacts || []) {
    const id = legBinding(item)?.legId;
    if (id) fileCounts.set(id, (fileCounts.get(id) || 0) + 1);
  }
  return fileCounts;
}
// #/flights/<legId>: one flight's read-only detail, in every session. The
// module is lazy, so a loading line shows first and a failed load says so;
// the page is never blank, and nothing here writes to the archive. The list
// keeps its search and page in flightQuery and flightPage, so returning
// restores them.
function flightDetailRoute(s, legRoute) {
  const say = (zh, en) => locale === 'en' ? en : zh;
  const owner = archive, signal = pageScope.signal;
  const back = link(say('返回飞行档案', 'Back to Flights'), '#/flights');
  const host = el('div', undefined, 'flight-detail-host');
  host.setAttribute('aria-busy', 'true');
  host.append(panel(say('正在读取航班…', 'Loading flight…'), back));
  view.append(host);
  const current = () => !signal.aborted && archive === owner && owner.state === s;
  import('./flight-editor.mjs')
    .then(({ mountFlightDetail }) => {
      if (!current()) return;
      const leg = s.flights.find(f => f.id === legRoute.id);
      mountFlightDetail({ host, leg, legId: legRoute.id,
        fileCount: leg ? flightFileCounts(s).get(leg.id) || 0 : undefined, say });
    })
    .catch(() => {
      if (!current()) return;
      host.setAttribute('aria-busy', 'false');
      host.replaceChildren(panel(say('航班详情', 'Flight details'),
        el('p', say('无法读取航班详情。请检查连接后重试。', 'Could not load the flight details. Check your connection and try again.'), 'muted'),
        append(el('div', undefined, 'action-row'), back, button(t('重试连接'), () => render()))));
    });
}
// The row's link to #/flights/<legId>. Every row shows the same word, so the
// link also names the flight for a screen reader.
function flightDetailLink(f, say) {
  const a = link(say('详情', 'Details'), flightDetailHash(f.id));
  a.classList.add('row-link');
  a.setAttribute('aria-label', say('详情：', 'Details: ') + f.from + ' → ' + f.to + (f.date ? ', ' + f.date : ''));
  return a;
}
function flights(s) {
  const say = (zh, en) => locale === 'en' ? en : zh;
  const fileCounts = flightFileCounts(s);
  const input = el('input');
  input.type = 'search';
  input.placeholder = t('航班号、机场、日期、机型');
  input.value = flightQuery;
  input.setAttribute('aria-label', t('搜索飞行档案'));
  departureBoard(s.flights, input);
  const check = link(say('核验航段', 'Check flights'), '#/verify');
  if (s.flights.length && writable() && !archive.preview && session.mode !== 'static' && nodeRequest) {
    const scope = pageScope, request = nodeRequest;
    import('./dated-review.mjs').then(({ watchReview }) => {
      if (!scope.signal.aborted) watchReview({ scope, request, flights: s.flights, check, say });
    }).catch(() => {});
  }
  const list = el('div');
  const hint = el('p', say('按方向搜索，如 PVG → ICN 或 PVG-ICN。', 'Search a direction, e.g. PVG → ICN or PVG-ICN.'), 'muted');
  hint.id = 'archive-search-hint';
  input.setAttribute('aria-describedby', hint.id);
  const summary = el('div');
  summary.setAttribute('role', 'status');
  const reverse = button(say('查看反向航线', 'Reverse route'), () => {
    const { from, to } = direction;
    input.value = to + ' → ' + from;
    flightPage = 0;
    update();
    input.focus();
  });
  let direction;
  function showRoute(route, count) {
    direction = route;
    reverse.hidden = !route;
    summary.replaceChildren();
    if (!route) return;
    const { from, to, confirmed, operators, types, changes, unknownOperator, unknownType } = route;
    summary.append(el('h3', from + ' → ' + to));
    if (!count) {
      summary.append(el('p', say('档案中没有此方向的记录。', 'No entries in your archive for this direction.')));
      return;
    }
    summary.append(el('p', say('已确认乘坐 ', 'Confirmed journeys · ') + confirmed + ' / ' + count));
    if (!confirmed) return;
    const codes = (items, missing) => {
      const known = items.length ? items.join(' · ') : '';
      const unknown = missing ? say('未知 ', 'Unknown on ') + missing + say(' 段', ' legs') : '';
      return [known, unknown].filter(Boolean).join(' / ');
    };
    summary.append(
      el('p', say('实际承运 · ', 'Operators · ') + codes(operators, unknownOperator)),
      el('p', say('实际机型 · ', 'Flown aircraft · ') + codes(types, unknownType)),
    );
    if (changes) summary.append(el('p', say('已记录机型变更 · ', 'Recorded aircraft changes · ') + changes));
  }
  const drafts = el('div');
  const draftOnly = session.mode === 'mirror';
  if (draftOnly || (writable() && !archive.preview)) {
    const scope = pageScope;
    import('./flight-drafts.mjs').then(({ mountDrafts }) => {
      if (!scope.signal.aborted) mountDrafts(drafts, { mode:session.mode, archive, scope, say, button, el,
        open: row => flightEditor(null, row.fields, null, row) });
    }).catch(() => { drafts.textContent = say('草稿暂不可用。', 'Drafts unavailable.'); });
  }
  const add = button(say('添加航班', 'Add flight'), () => flightEditor(), { primary: true });
  function routeRow(f) {
    const row = flightRow(f);
    const details = [];
    if (f.operatingCarrier) details.push(say('承运 ', 'Operated by ') + f.operatingCarrier);
    if (f.marketingCarrier && f.marketingCarrier !== f.operatingCarrier)
      details.push(say('销售 ', 'Marketed by ') + f.marketingCarrier);
    if (f.aircraftPlanned) details.push(say('计划机型 ', 'Planned ') + f.aircraftPlanned);
    if (isConfirmed(f) && equipmentChanged(f)) details.push(say('实际改为 ', 'Changed to ') + f.aircraftActual);
    if (details.length) row.firstElementChild.append(el('small', details.join(' · ')));
    if (!isConfirmed(f) && f.experience === 'disputed') row.lastElementChild.textContent = say('有争议', 'Disputed');
    else if (!isConfirmed(f) && f.status === 'cancelled') row.lastElementChild.textContent = say('已取消', 'Cancelled');
    return row;
  }
  const update = () => {
    flightQuery = input.value;
    const { rows, route } = searchArchive(s.flights, flightQuery);
    showRoute(route, rows.length);
    const page = Math.min(flightPage, Math.max(0, Math.ceil(rows.length / 30) - 1));
    flightPage = page;
    list.replaceChildren(
      ...rows.slice(page * 30, (page + 1) * 30).map(f => {
        const row = route || f.status === 'cancelled' || f.experience === 'disputed' ? routeRow(f) : flightRow(f);
        // A read-only session opens the flight's routed detail, a link that can
        // be shared and survives a reload. A writable session keeps the editor.
        const open = writable() && !archive.preview
          ? button(say('编辑', 'Edit'), () => flightEditor(f))
          : flightDetailLink(f, say);
        row.append(open);
        if (writable() && !archive.preview && archive.canManageFiles()) {
          row.classList.add('with-files');
          const count = fileCounts.get(f.id);
          const label = say('附件', 'Files') + (count ? ' (' + count + ')' : '');
          row.append(button(label, async () => {
            const owner = archive, signal = pageScope.signal;
            const { manageFiles } = await import('./device-files.mjs');
            if (!signal.aborted && archive === owner && owner.state === s && writable() && !owner.preview)
              manageFiles({ archive, leg: f, view, say, el, append, button, status });
          }));
        }
        return row;
      }),
      el(
        'p',
        locale === 'en'
          ? `${rows.length} flights · Page ${page + 1}`
          : `${rows.length} 条 · 第 ${page + 1} 页`,
        'muted',
      ),
      append(
        el('div', undefined, 'action-row'),
        button(
          t('上一页'),
          () => {
            flightPage--;
            update();
          },
          { disabled: page === 0 },
        ),
        button(
          t('下一页'),
          () => {
            flightPage++;
            update();
          },
          { disabled: (page + 1) * 30 >= rows.length },
        ),
      ),
    );
  };
  input.oninput = () => {
    flightPage = 0;
    update();
  };
  update();
  view.append(
    panel(
      t('飞行档案'),
      append(
        el('div', undefined, 'action-row'),
        input,
        link(t('录入'), '#/capture'),
        check,
        button(say('导出航班日历', 'Export flight calendar'), async () => {
          const signal = pageScope.signal;
          const { openCalendar } = await import('./flight-calendar.mjs');
          if (!signal.aborted) openCalendar({ flights: searchArchive(s.flights, input.value).rows, say, downloadText, signal });
        }),
        ...(session.mode === 'static' ? [link(locale === 'en' ? 'Back up' : '备份', '#/sync')] : []),
      ),
      ...(writable() && !archive.preview ? [append(el('div', undefined, 'action-row'), add, importAction())] : []),
      ...(draftOnly ? [button(say('新建离线草稿', 'New offline draft'),
        () => flightEditor())] : []),
      drafts, hint, summary, reverse, list,
    ),
  );
}
function inspectProfile(row, original) {
  const dialog = el('dialog', undefined, 'studio');
  const title = el('h2', row.name || row.code);
  dialog.setAttribute('aria-label', title.textContent);
  const close = button(t('关闭'), () => dialog.close());
  const display = el('div', undefined, 'profile-stage');
  const choices = el('div', undefined, 'action-row');
  const label = el('p', t('原厂涂装'));
  const first = original.cloneNode();
  first.loading = 'eager';
  display.append(first);
  let request = 0;
  const options = hasMask(row.code) ? ['', ...finishes.keys()] : [''];
  for (const code of options) {
    const name = code ? code + ' · ' + ({MU:t('东方航空'), CZ:t('南方航空'), CX:t('国泰航空')})[code] : t('原厂涂装');
    const choice = button(name, async () => {
      const current = ++request;
      const image = await profile(row.code, code);
      if (current !== request || !dialog.open) return;
      const applied = image.dataset.finish || '';
      display.replaceChildren(image);
      for (const tab of choices.children) tab.setAttribute('aria-pressed', String(tab.dataset.finish === applied));
      label.textContent = applied ? t('航司配色示意') + ' · ' + t('不代表机队或实际执飞涂装') :
        code ? t('配色不可用，显示原厂涂装') : t('原厂涂装');
    });
    choice.dataset.finish = code;
    choice.setAttribute('aria-pressed', String(!code));
    choices.append(choice);
  }
  label.setAttribute('aria-live', 'polite');
  dialog.append(append(el('div', undefined, 'action-row'), title, close), display, label, choices,
    el('small', assetFor('aircraft', row.code).attribution));
  view.append(dialog);
  dialog.addEventListener('close', () => dialog.remove(), {once:true});
  dialog.showModal();
}
let sheet;
function dismissSheet() {
  sheet?.close();
  sheet?.remove();
  sheet = null;
}
function detailLink(kind, code) {
  const a = link(t('展品详情'), '#/detail/' + kind + '/' + encodeURIComponent(code));
  a.onclick = (event) => {
    if (event.button || event.ctrlKey || event.shiftKey || event.altKey || event.metaKey) return;
    event.preventDefault();
    history.pushState({ gallery: true }, '', a.href);
    inspect(getRoute().detail);
  };
  return a;
}
async function inspect(detail) {
  dismissSheet();
  const dialog = sheet = el('dialog', undefined, 'exhibit-sheet');
  const say = (zh, en) => locale === 'en' ? en : zh;
  const close = () => history.state?.gallery ? history.back() : location.replace('#/hangar');
  dialog.oncancel = (e) => { e.preventDefault(); close(); };
  dialog.setAttribute('aria-labelledby', 'exhibit-title');
  const title = el('strong', detail.id);
  title.id = 'exhibit-title';
  const body = el('div', say('正在读取图鉴…', 'Loading catalogue…'), 'sheet-body');
  dialog.append(append(el('header'), title, button(say('关闭', 'Close'), close)), body);
  view.append(dialog);
  dialog.showModal();
  const active = () => sheet === dialog && dialog.open;
  try {
    const { showExhibit } = await import('./exhibit-detail.mjs');
    if (!active()) return;
    const canReport = session?.mode === 'workspace' && session.operator === true &&
      !archiveResolution?.stale && typeof nodeRequest === 'function';
    await showExhibit({ detail, body, active, say, el, append, button, link, locale, flightRow,
      flights: archive.state.flights, airports, request: session && !archiveResolution?.stale ? nodeRequest : null,
      submitReport: canReport ? (parts) => nodeRequest('reports', parts) : null,
    });
  } catch {
    if (active()) body.replaceChildren(el('p', say('图鉴暂不可用', 'Catalogue unavailable')),
      button(say('重试', 'Retry'), () => inspect(detail)));
  }
}
function exhibit(kind, row) {
  const asset = assetFor(kind, row.code),
    plate = el('div', undefined, 'plate');
  if (row.state !== 'flown' && !(row.state === 'excluded' && row.legs > 0)) plate.classList.add('unlit');
  if (asset.mirror) plate.classList.add('mirror');
  if (asset.tone === 'light') plate.classList.add('inverse');
  if (asset.state === 'ready' && typeof asset.src === 'string' && asset.src.startsWith('assets/')) {
    const img = el('img');
    img.loading = 'lazy';
    img.alt = '';
    img.src = asset.src;
    img.onerror = () => plate.replaceChildren(el('span', row.code + t(' · 素材不可用')));
    plate.append(img);
  } else plate.append(el('span', row.code + t(' · 素材待补')));
  const frame = el('div', undefined, 'exhibit-frame');
  const original = plate.querySelector('img');
  if (kind === 'aircraft' && original) {
    plate.classList.add('factory');
    original.alt = row.code + ' · ' + t('原厂涂装');
    const zoom = button('', () => inspectProfile(row, original));
    zoom.setAttribute('aria-label', t('查看原厂涂装') + ' ' + row.code);
    zoom.append(plate);
    frame.append(zoom);
    original.onerror = () => frame.replaceChildren(el('span', row.code + t(' · 素材不可用')));
  } else frame.append(plate);
  return append(
    el('article', undefined, 'exhibit'),
    frame,
    el('strong', row.name || row.code),
    el(
      'small',
      row.code +
        ' · ' +
        (row.state === 'flown'
          ? t('已体验')
          : row.state === 'pending'
            ? t('待确认')
            : row.state === 'unknown'
              ? t('未归类')
              : row.state === 'excluded'
                ? t('不计入')
                : t('尚未体验')) +
        (row.assumedLegs ? t(' · 含推定承运') : '') +
        (row.legs ? ' · ' + row.legs + t(' 次') : ''),
    ),
    detailLink(kind, row.code),
  );
}
function hangar(s) {
  const root = el('div'),
    filter = el('input');
  filter.type = 'search';
  filter.placeholder = t('搜索展品');
  filter.setAttribute('aria-label', t('搜索展品'));
  filter.autocomplete = 'off';
  filter.value = hangarQuery;
  // History traversal may restore the empty field from a direct detail load.
  pageScope.listen(window, 'hashchange', () => {
    if (getRoute().name !== 'hangar') return;
    filter.value = hangarQuery;
    kind.value = hangarKind;
  });
  const say = (zh, en) => locale === 'en' ? en : zh;
  function requestMarks(retry = false) {
    if (!catalogueRequest) {
      catalogueRequest = Promise.all([
        catalogueState().state === 'ready' ? null : loadCatalogue(undefined, { force: retry }),
        ensureAssets(),
      ]).finally(() => { catalogueRequest = null; });
    }
    return catalogueRequest.then(() => {
      if (root.isConnected && kind.value === 'marks') update();
    });
  }
  const gallery = button(t('原厂图册'), () => {
    factoryOnly = !factoryOnly;
    gallery.setAttribute('aria-pressed', String(factoryOnly));
    gallery.textContent = factoryOnly ? t('全部机型') : t('原厂图册');
    hangarPage = 0;
    update();
  });
  gallery.setAttribute('aria-pressed', String(factoryOnly));
  if (factoryOnly) gallery.textContent = t('全部机型');
  const kind = el('select');
  for (const [v, label] of [
    ['aircraft', t('机型')],
    ['airline', t('承运航司')],
    ['marketing', t('营销航司')],
    ['marks', say('航司标志墙', 'Airline logo wall')],
    ['airport', t('到访机场')],
    ['cabin', t('客舱体验')],
  ]) {
    const o = el('option', label);
    o.value = v;
    kind.append(o);
  }
  kind.value = hangarKind;
  kind.setAttribute('aria-label', t('收藏维度'));
  function update() {
    hangarKind = kind.value;
    gallery.hidden = hangarKind !== 'aircraft';
    root.classList.toggle('gallery-mode', !gallery.hidden);
    hangarQuery = filter.value;
    const wall = hangarKind === 'marks';
    wallButton.hidden = wall;
    filter.placeholder = wall ? say('名称、IATA、ICAO、国家或地区', 'Name, IATA, ICAO or country') : t('搜索展品');
    if (wall) {
      const state = catalogueState().state;
      const pack = assetManifestState().state;
      if (state === 'idle' || catalogueRequest) {
        root.replaceChildren(el('p', say('正在读取航司目录…', 'Loading airline catalogue…')));
        requestMarks();
        return;
      }
      if (state !== 'ready' || pack !== 'ready') {
        root.replaceChildren(el('p', say('航司目录或素材索引暂不可用。', 'Catalogue or artwork index unavailable.')),
          button(say('重试', 'Retry'), () => requestMarks(true)));
        return;
      }
    }
    if (['airport', 'cabin'].includes(hangarKind)) {
      const counts = new Map();
      for (const f of s.flights.filter(isConfirmed)) {
        for (const code of hangarKind === 'airport' ? [f.from, f.to] : [f.cabin]) {
          if (code) counts.set(code, (counts.get(code) || 0) + 1);
        }
      }
      const rows = [...counts]
        .map(([code, n]) => [
          code,
          hangarKind === 'airport'
            ? airports.get(code)?.[1]
            : { Y: t('经济舱'), W: t('超级经济舱'), J: t('商务舱'), F: t('头等舱') }[code],
          n,
        ])
        .filter((row) => row.join(' ').toUpperCase().includes(hangarQuery.toUpperCase()));
      root.replaceChildren(
        el('p', t('仅展示已确认乘坐记录中的已知项目。')),
        ...rows.map(([code, name, n]) =>
          append(
            el('div', undefined, 'row'),
            el('strong', code + ' · ' + (name || t('名称未知'))),
            el('span', n + t(' 次')),
            ...(hangarKind === 'airport' ? [detailLink('airport', code)] : []),
          ),
        ),
      );
      if (!rows.length)
        root.append(el('p', t('暂无匹配的已确认经历。')), link(t('查看飞行档案'), '#/flights'));
      return;
    }
    const reg =
        hangarKind === 'aircraft'
          ? activeAircraftRegistry()
          : activeAirlineRegistry(hangarKind === 'marketing' ? 'marketing' : 'operating'),
      c = collection(s.flights, reg);
    const q = hangarQuery.trim().toUpperCase();
    const records = [...c.states, ...c.unknown];
    const byCode = new Map(records.map(row => [row.code, row]));
    const pool = wall ? catalogueAirlines().map(mark => {
      const record = byCode.get(mark.code);
      return { ...record, ...mark, state: record?.included ? record.state : 'excluded' };
    }) : records;
    const rows = pool.filter(
        (x) =>
          (!factoryOnly || gallery.hidden || assetFor('aircraft', x.code).state === 'ready') &&
          [x.code, x.name, x.icao, x.iata, x.country, x.manufacturer, x.family].join(' ')
            .toUpperCase()
            .includes(q),
      );
    const ready = (row) => !gallery.hidden && assetFor('aircraft', row.code).state === 'ready';
    const exact = row => q && [row.code, row.icao, row.iata].includes(q) ? 1 : 0;
    rows.sort((a, b) => exact(b) - exact(a) || (b.legs || 0) - (a.legs || 0) || Number(ready(b)) - Number(ready(a)) || a.code.localeCompare(b.code));
    hangarPage = Math.min(hangarPage, Math.max(0, Math.ceil(rows.length / 32) - 1));
    const p = hangarPage;
    const card = row => {
      const item = exhibit(hangarKind === 'aircraft' ? 'aircraft' : 'airline', row);
      if (!wall) return item;
      const asset = assetFor('airline', row.code);
      const source = assetManifestState().sources.find(entry => entry.id === asset.source);
      const meta = [row.icao, row.country].filter(Boolean).join(' · ');
      if (meta) item.querySelector('strong').after(el('small', meta));
      const open = () => {
        const dialog = el('dialog', undefined, 'studio mark-preview');
        dialog.setAttribute('aria-label', row.name);
        const close = button(t('关闭'), () => dialog.close());
        const stage = el('div', row.code, asset.tone === 'light' ? 'plate inverse' : 'plate');
        if (asset.state === 'ready' && asset.src?.startsWith('assets/')) {
          const img = el('img');
          img.alt = row.name;
          img.onerror = () => stage.replaceChildren(el('span', row.code + t(' · 素材不可用')));
          img.src = asset.src;
          stage.replaceChildren(img);
        }
        const version = source?.version || '';
        dialog.append(append(el('div', undefined, 'action-row'), el('h2', row.name), close),
          el('p', [row.code, meta].filter(Boolean).join(' · ')), stage,
          el('p', source ? source.name + ' · ' + version.slice(0, 12) : say('来源未知', 'Source unknown')),
          el('small', say(row.name + ' 的标志仅用于识别航司，商标归权利人所有。',
            asset.attribution || 'For identification only. Marks belong to their owners.')));
        if (source?.url?.startsWith('https://')) {
          const ref = link(say('查看来源', 'View source'), source.url);
          ref.target = '_blank';
          ref.rel = 'noreferrer noopener';
          dialog.append(ref);
        }
        view.append(dialog);
        dialog.addEventListener('close', () => dialog.remove(), { once: true });
        dialog.showModal();
      };
      const credit = button(say('原图与来源', 'Logo and source'), open);
      credit.className = 'mark-credit';
      credit.setAttribute('aria-label', credit.textContent + ' · ' + row.name);
      const frame = item.querySelector('.exhibit-frame');
      const zoom = button('', open);
      zoom.setAttribute('aria-label', say('查看标志', 'View logo') + ' · ' + row.name);
      zoom.append(frame.firstChild);
      frame.append(zoom);
      item.append(credit);
      return item;
    };
    const summary = el('p', wall
      ? say('航司目录 · ' + catalogueState().generated + ' · 按实际承运记录展示，收录不代表在营或已乘坐。',
          'Catalogue · ' + catalogueState().generated + ' · Operating carriers. Listing implies neither current service nor a flight.')
      : locale === 'en'
        ? `Experienced ${c.flown} / ${c.denominator} in catalogue · ${c.unknown.length} unclassified.`
        : `已体验 ${c.flown} / ${c.denominator}（当前目录范围）；${c.unknown.length} 项未归类。`, 'muted');
    const count = el('small', rows.length
      ? say('共 ' + rows.length + ' 项', rows.length + ' results') + ' · ' + (p + 1) + ' / ' + Math.ceil(rows.length / 32)
      : say('没有匹配的展品', 'No matching exhibits'));
    count.setAttribute('role', 'status');
    const toolbar = append(el('div', undefined, 'action-row'), count);
    if (hangarQuery) toolbar.append(button(say('清除搜索', 'Clear search'), () => {
      filter.value = '';
      hangarPage = 0;
      update();
      filter.focus();
    }));
    function move(delta) {
      hangarPage += delta;
      update();
      const first = root.querySelector('article a');
      first?.focus({ preventScroll: true });
      root.scrollIntoView({ block: 'start' });
    }
    root.replaceChildren(
      summary, toolbar,
      append(
        el('div', undefined, 'collection'),
        ...rows
          .slice(p * 32, (p + 1) * 32)
          .map(card),
      ),
      append(
        el('div', undefined, 'action-row'),
        button(
          t('上一页'),
          () => move(-1),
          { disabled: p === 0 },
        ),
        button(
          t('下一页'),
          () => move(1),
          { disabled: (p + 1) * 32 >= rows.length },
        ),
      ),
    );
  }
  kind.onchange = () => {
    filter.value = '';
    hangarPage = 0;
    update();
  };
  const wallButton = button(say('航司标志墙', 'Airline logo wall'), () => {
    kind.value = 'marks';
    kind.onchange();
    filter.focus();
  });
  filter.oninput = () => {
    hangarPage = 0;
    update();
  };
  update();
  view.append(
    panel(
      t('航空图鉴'),
      append(
        el('div', undefined, 'action-row'),
        kind,
        filter,
        gallery,
        wallButton,
      ),
      root,
    ),
  );
  if (!hangarReady) {
    Promise.allSettled([loadRegistries(), ensureAssets()]).then(() => {
      hangarReady = true;
      if (root.isConnected) update();
    });
  }
}
let verification;
function capture(s) {
  const epoch = archive.epoch,
    can = writable(),
    input = el('textarea');
  input.placeholder = t('粘贴航班行程、订票邮件文本或航空记忆');
  input.setAttribute('aria-label', t('待解析行程'));
  input.value = captureText;
  input.disabled = !can;
  input.maxLength = 20000;
  // One review for the visit, shared with home: the page shows whatever
  // preview the session's controller holds, whichever explicit action made it.
  const draft = captureDraft ??= createDraft(null);
  draft.text = captureText;
  draft.preview = archive.preview || null;
  const fromBarcode = () => draft.preview?.parsed?.format === 'barcode';
  const strings = previewStrings();
  const review = mountReview({
    recognition: recognitionTools(),
    archive, draft, writable,
    isCurrent: () => captureDraft === draft,
    strings: { ...strings, checkSource: strings.checkSourceCapture },
    // A file or barcode preview keeps its own control, drawn below the panel.
    clears: (previewed) => previewed.parsed?.format === 'text',
    onUpdate(reason) {
      captureText = draft.text;
      // The controller's change re-renders this page, so the panel on screen
      // can be younger than the review that reported: it is the one to update.
      if (captureSync) captureSync();
      if (reason === 'save') render();
    },
  });
  input.oninput = () => {
    // The text is noted first: clearing a preview re-renders the page.
    captureText = input.value;
    review.edit(input.value);
  };
  const voice = button(t('语音输入'), () => openDictation(input, pageScope.signal, locale, glyph('microphone')),
    { disabled: !can || fromBarcode() });
  voice.prepend(glyph('microphone'));
  voice.setAttribute('aria-haspopup', 'dialog');
  // The boarding-pass scan surface: the file input below is the only picker
  // on this page; the capability probe, the detection, the year confirmation
  // and the local preview all belong to the shared module, which never opens
  // a picker of its own.
  const passScan = mountBoardingScan({
    camera: true,
    archive,
    signal: pageScope.signal,
    writable,
    // Capture's page has no selection, so no URL exists to borrow: the scan
    // surface creates and owns its own local preview URL while the image is
    // in play, and revokes it on replace, removal and dispose.
    borrowPreviewUrl: () => '',
    isCurrent: () => captureDraft === draft,
    // A replaced image withdraws only the candidates this surface produced:
    // a barcode preview from an earlier confirmed scan, cleared by the same
    // edit the extras button performs.
    onClearCandidates() {
      if (draft.preview?.parsed?.format === 'barcode') review.edit(draft.text);
    },
    onManual() {
      input.focus();
    },
    onParsed() {
      review.show(archive.preview);
      status(t('请逐段核对年份、航班及座位，尚未写入档案。'));
    },
    onRemove() {
      // Removing resets this surface only: no preview or chip exists here.
    },
  });
  // A re-render replaces the surface: the previous one's in-flight scan
  // drops its result, and its own preview URL, if it created one, is
  // revoked in dispose; a borrowed one is left with its owner.
  captureScan?.dispose();
  captureScan = passScan;
  const scanPanel = panel(t('登机牌条码'), passScan.element);
  // Calendar, Wallet and boarding-pass image files: the calendar and pass
  // files are parsed on the device into the same preview the pasted-text path
  // uses; an image goes to the scan surface, whose own 8 MB rule applies
  // before anything is decoded. No account, no upload.
  const fileInput = el('input');
  fileInput.type = 'file';
  fileInput.accept = '.ics,.pkpass,image/png,image/jpeg,image/webp';
  fileInput.className = 'capture-file-input';
  fileInput.setAttribute('aria-label', t('导入 .ics 日历、.pkpass 登机牌或登机牌图片'));
  const fileNote = el('p', t('支持本机 .ics 日历、.pkpass 登机牌文件与 8 MB 以内登机牌图片（本机识别条码）：解析为草稿与证据，无需账号。'), 'muted');
  fileInput.onchange = async () => {
    const file = fileInput.files[0];
    fileInput.value = '';
    if (!file) return;
    if (!can) {
      status(t('当前无法编辑档案。'));
      return;
    }
    // A boarding-pass image belongs to the scan surface, which applies its
    // own media and size rule (8 MB) before anything is read.
    if (file.type.startsWith('image/') || /\.(png|jpe?g|webp)$/i.test(file.name)) {
      const owner = archive;
      fileInput.disabled = true;
      try {
        const type = await checkedImageType(file);
        if (owner !== archive || captureScan !== passScan || !fileInput.isConnected || !writable()) return;
        // Clearing any earlier review can synchronously mount a new scanner.
        // Give the file to the live instance, never the retired one.
        if (draft.preview) review.edit(draft.text);
        if (captureDraft === draft && owner === archive)
          captureScan?.handleFile(file.type === type ? file : file.slice(0, file.size, type));
      } catch (error) {
        if (captureScan === passScan) status(t(selectionErrorKey(error.code)), true);
      } finally {
        fileInput.disabled = false;
      }
      return;
    }
    // The size ceiling is checked before the file is read into memory: an
    // oversized upload is refused without an arrayBuffer() call, so a huge
    // file never occupies the page's heap.
    const owner = archive;
    const live = () => owner === archive && captureDraft === draft && fileInput.isConnected && writable();
    fileInput.disabled = true;
    status(t('正在读取文件…'));
    try {
      if (!live()) return;
      if (file.size > FILE_LIMITS.bytes) {
        status(t('文件超过 5 MB 上限，未读取文件。'));
        return;
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (!live()) return;
      await archive.parse({ captureFile: { name: file.name, bytes } }, () => captureDraft === draft);
      if (captureDraft !== draft) return;
      review.show(archive.preview);
      status(t('已生成预览，未写入档案。'));
    } catch (e) {
      if (captureDraft === draft) status(e?.code ? t('文件解析失败：') + e.message : t('文件解析失败，请核对文件内容。'));
    } finally {
      fileInput.disabled = false;
    }
  };
  const actions = append(
    el('div', undefined, 'action-row'),
    voice,
  );
  const batch = button(locale === 'en' ? 'Import itineraries' : '批量导入行程', async () => {
    const signal = pageScope.signal;
    const { openInbox } = await import('./travel-inbox.mjs');
    if (!signal.aborted && writable()) openInbox({
      archive, airports, request: nodeRequest, model: !!recognitionTools(), signal, status,
      say: (zh, en) => locale === 'en' ? en : zh, initial: input.value,
    });
  });
  const capturePanel = panel(
    t('航空记忆录入'),
    ...(can && !archive.preview ? [importAction(), batch] : []),
    ...(can && !archive.preview ? [button(locale === 'en' ? 'Add flight' : '添加航班', () => flightEditor())] : []),
    el('p', locale === 'en' ? 'Paste an itinerary or scan a boarding pass barcode.' : '粘贴行程文字，或扫描登机牌条码。', 'muted'),
    input,
    actions,
    fileInput,
    fileNote,
  );
  // Where a file or barcode preview came from, and the control that clears it.
  const extras = el('div');
  const sync = () => {
    if (input.value !== draft.text) input.value = draft.text;
    input.disabled = !can || fromBarcode();
    actions.hidden = fromBarcode();
    // The scan panel hides behind a preview and returns as soon as the
    // preview is withdrawn, without waiting for a full re-render.
    scanPanel.hidden = !!draft.preview;
    extras.replaceChildren();
    const format = draft.preview?.parsed?.format;
    if (format === 'barcode') extras.append(el('p', t('来源 · 登机牌条码（已脱敏）')), button(t('清除条码预览'), () => review.edit(draft.text)));
    if (format === 'ics') extras.append(el('p', t('来源 · 日历文件（本机解析）')));
    if (format === 'pkpass') extras.append(el('p', t('来源 · 登机牌 pass 文件（本机解析，乘客姓名已脱敏）')));
    if (format === 'ics' || format === 'pkpass') extras.append(button(t('清除文件预览'), () => review.edit(draft.text)));
    review.draw();
  };
  captureSync = sync;
  capturePanel.append(extras, review.element);
  sync();
  view.append(scanPanel, capturePanel);
  const visit = verification ??= { archive, active: true, page: 0, reports: [], kind: '', open: location.hash === '#/verify' };
  const say = (zh, en) => locale === 'en' ? en : zh;
  const details = el('details', undefined, 'panel workspace-controls flight-review');
  const body = el('div');
  details.append(el('summary', say('航段核验与来源冲突', 'Flight checks and source conflicts')), body);
  const load = async () => {
    body.textContent = say('正在读取…', 'Loading…');
    try {
      const { mountVerification } = await import('./verification.mjs');
      if (!details.isConnected || visit !== verification || archive.busy) return;
      body.replaceChildren();
      mountVerification(body, { archive, say, status, visit, edit: can && !archive.preview,
        request: can && session.mode !== 'static' ? nodeRequest : null, flightEditor, downloadText });
    } catch {
      body.replaceChildren(button(say('重新读取', 'Retry'), load));
    }
  };
  details.ontoggle = () => {
    if (!details.isConnected) return;
    visit.open = details.open;
    if (visit.open && !body.childNodes.length) load();
  };
  if (location.hash === '#/verify') {
    visit.open = true;
    view.prepend(details);
  } else view.append(details);
  details.open = visit.open;
  const sets = (s.changeSets || []).filter((x) => ['proposed', 'approved', 'conflicted'].includes(x.status)).reverse();
  const queue = panel(t('待处理变更'));
  const drafts = new Map(s.drafts.map((d) => [d.id, d]));
  const artifacts = new Map(s.artifacts.map((a) => [a.id, a]));
  function appendProposal(set) {
    const block = append(
      el('div', undefined, 'section'),
      el(
        'h3',
        locale === 'en'
          ? `${set.author} · ${set.status} · ${set.items.length} items`
          : `${set.author} · ${set.status} · ${set.items.length} 项`,
      ),
    );
    const items = el('div');
    block.append(items);
    function renderItem(item, i) {
      const itemRow = append(
        el('div', undefined, 'row'),
        append(
          el('div'),
          el(
            'strong',
            locale === 'en'
              ? `Item ${i + 1} · ${item.status || 'proposed'}`
              : `第 ${i + 1} 项 · ${item.status || 'proposed'}`,
          ),
          el(
            'pre',
            item.changes.map((f) => `${f.field}: ${f.from || t('未知')} → ${f.to || t('未知')}`).join('\n'),
          ),
        ),
      );
      const draft = drafts.get(item.draftId);
      if (draft?.provenance?.length) {
        const details = append(el('details'), el('summary', t('查看字段来源')));
        const list = el('ul');
        for (const span of draft.provenance) {
          const source = artifacts.get(span.artifactId);
          list.append(
            append(
              el('li'),
              el('strong', span.field + ' · ' + span.value),
              el('p', '“' + span.quote + '”'),
              el('small', (source?.origin ? t(source.origin) : t('来源未知')) + ' · ' + (source?.receivedAt || t('时间未知'))),
              el('small', span.artifactId + ' [' + span.start + ', ' + span.end + ')'),
            ),
          );
        }
        details.append(list);
        itemRow.firstChild.append(details);
      }
      if (set.status === 'proposed')
        itemRow.append(
          button(
            item.status === 'rejected' ? t('恢复项目') : t('排除项目'),
            () => archive.setItem(set.id, i, item.status === 'rejected' ? 'proposed' : 'rejected', epoch),
            { disabled: !can },
          ),
        );
      items.append(itemRow);
    }
    const actions = el('div', undefined, 'action-row');
    const approve = button(
          t('批准并写入'),
          async () => {
            if (!confirm(t('确认上述全部未排除的变更？') + ' · ' + included)) return;
            const r = await archive.decide(set.id, 'approve', epoch);
            status(t('审批结果：') + r.outcome);
          },
          { disabled: !can, primary: true },
        );
    const included = set.items.filter(item => item.status !== 'rejected').length;
    const pager = el('div', undefined, 'action-row');
    let offset = 0, reachedEnd = false;
    function page() {
      items.replaceChildren();
      const end = Math.min(offset + 20, set.items.length);
      for (let i = offset; i < end; i++) renderItem(set.items[i], i);
      reachedEnd ||= end === set.items.length;
      approve.disabled = !can || !included || !reachedEnd;
      if (set.items.length > 20) {
        pager.replaceChildren(
          button(t('上一页'), () => { offset -= 20; page(); }, { disabled: !offset }),
          el('span', (offset + 1) + '–' + end + ' / ' + set.items.length),
          button(t('下一页'), () => { offset += 20; page(); }, { disabled: end === set.items.length }),
          el('small', reachedEnd ? (locale === 'en' ? 'Included ' : '已纳入 ') + included :
            (locale === 'en' ? 'Review all pages before approval.' : '请逐页核对后再批准。')));
      }
    }
    page();
    if (set.items.length > 20) block.append(pager);
    if (set.status === 'proposed') actions.append(approve);
    if (set.status === 'conflicted')
      actions.append(
        button(t('重新计算'), () => archive.decide(set.id, 'rebase', epoch), { disabled: !can }),
      );
    actions.append(
      button(t('拒绝提案'), () => archive.decide(set.id, 'reject', epoch), { disabled: !can }),
    );
    block.append(actions);
    queue.append(block);
  }
  let shown = 0;
  const more = button('', showPage);
  function showPage() {
    more.remove();
    for (const set of sets.slice(shown, shown + 30)) appendProposal(set);
    shown += 30;
    if (shown < sets.length) {
      more.textContent = (locale === 'en' ? 'Show more proposals · ' : '更多提案 · ') + number(sets.length - shown);
      queue.append(more);
    }
  }
  showPage();
  if (!sets.length) queue.append(el('p', t('没有待审批提案。'), 'empty'));
  view.append(append(el('div', undefined, 'section'), queue));
  if (s.assertions?.length) {
    const facts = panel(say('已保存的核验来源', 'Saved verification sources'));
    view.append(facts);
    import('./verification.mjs').then(({ showSources }) => {
      if (facts.isConnected) showSources(facts, s, say);
    }).catch(() => { facts.hidden = true; });
  }
}
// The review form posts the server's existing review action (selected →
// reviewed). It prefills the saved review, enforces the server's 1–2000
// characters client-side, and surfaces the server's refusal verbatim: the
// server checks the archive for a matching confirmed leg before accepting.
function renderReviewForm(job, { onRefresh = null } = {}) {
  const root = el('section', undefined, 'research-review');
  root.append(el('h3', t('飞行后复盘')));
  root.append(
    el(
      'p',
      t('复盘条件：档案中需存在一段日期不早于任务创建、状态为已飞或备降且涉及所选机场的真实航程；缺少实际机型或航司时，系统会拒绝复盘，而不是猜测。'),
      'muted',
    ),
  );
  const form = el('form');
  form.className = 'review-form';
  const label = el('label', t('复盘记录'));
  const text = el('textarea');
  text.name = 'review';
  text.required = true;
  text.maxLength = 2000;
  text.defaultValue = job.review || '';
  text.setAttribute('aria-label', t('飞行体验复盘'));
  label.append(text);
  const submit = el('button', t('保存复盘'));
  submit.type = 'submit';
  form.append(label, submit);
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (!root.isConnected || selectedJob !== job.id || submit.disabled) return;
    const review = text.value;
    submit.disabled = true;
    try {
      const saved = await research.action(job.id, 'review', { review });
      if (text.value === review) text.value = saved.review ?? review.trim();
      text.defaultValue = saved.review ?? review.trim();
    } catch (err) {
      if (root.isConnected) status(err.message, true);
      return;
    } finally {
      submit.disabled = false;
    }
    if (root.isConnected && onRefresh) onRefresh();
  };
  root.append(form);
  return root;
}
// The evidence form reaches the server's evidence action: an HTTPS source
// URL plus the claim it supports. The field limits mirror the server's own
// validation (url max 2000, claim 1–1500 after trim); the server stays the
// authority and its refusal is surfaced verbatim. The server applies this
// action in every job state, so the form follows the writer session, not a
// status gate.
function renderEvidenceForm(job, { onRefresh = null } = {}) {
  const root = el('section', undefined, 'research-evidence');
  root.append(el('h3', t('补充资料')));
  root.append(
    el(
      'p',
      t('资料要求：HTTPS 链接与一句话声明；链接最长 2000 字符，声明 1–1500 字符，由服务器核验。'),
      'muted',
    ),
  );
  const form = el('form');
  form.className = 'evidence-form';
  const urlLabel = el('label', t('资料链接（HTTPS）'));
  const url = el('input');
  url.type = 'url';
  url.name = 'url';
  url.required = true;
  url.maxLength = 2000;
  url.placeholder = 'https://';
  url.setAttribute('aria-label', t('资料链接'));
  urlLabel.append(url);
  const claimLabel = el('label', t('资料声明'));
  const claim = el('textarea');
  claim.name = 'claim';
  claim.required = true;
  claim.maxLength = 1500;
  claim.setAttribute('aria-label', t('资料声明'));
  claimLabel.append(claim);
  const submit = el('button', t('提交资料'));
  submit.type = 'submit';
  form.append(urlLabel, claimLabel, submit);
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (!root.isConnected || selectedJob !== job.id || submit.disabled) return;
    const draft = { url: url.value, claim: claim.value };
    submit.disabled = true;
    try {
      await research.action(job.id, 'evidence', draft);
      if (url.value === draft.url && claim.value === draft.claim) form.reset();
    } catch (err) {
      if (root.isConnected) status(err.message, true);
      return;
    } finally {
      submit.disabled = false;
    }
    if (root.isConnected && onRefresh) onRefresh();
  };
  root.append(form);
  return root;
}
// Research status names, zh text first. Values come from the server's status
// machine (server/service.py): queued, running, ready, selected, reviewed,
// failed, cancelled, no_covered_path, budget_exhausted. An unknown status is
// shown as its raw value, never as a fabricated label.
const RESEARCH_STATUS = {
  queued: ['排队中', 'Queued'],
  running: ['运行中', 'Running'],
  ready: ['已就绪', 'Ready'],
  selected: ['已选定', 'Selected'],
  reviewed: ['已复盘', 'Reviewed'],
  failed: ['失败', 'Failed'],
  cancelled: ['已取消', 'Cancelled'],
  no_covered_path: ['无覆盖路径', 'No covered path'],
  budget_exhausted: ['预算用尽', 'Budget exhausted'],
};
// Both Explore modes share this optional panel. Preserve its place while
// loading and discard delayed modules after navigation or a session change.
function historyPanel(local) {
  const slot = el('div'), scope = pageScope, owner = archive;
  const current = () => !scope.signal.aborted && slot.isConnected && owner === archive;
  import('./route-history.mjs').then(({ mountRouteHistory, staticHistoryRequest }) => {
    if (!current()) return;
    const comparison = mountRouteHistory({
      request: local ? staticHistoryRequest(airports) : nodeRequest,
      airports, locale, local,
      canResearch: local ? () => archiveResolution?.mode === 'static' : canResearch,
    });
    comparison.root.open = local;
    slot.replaceWith(comparison.root);
    scope.add(comparison.dispose);
  }).catch(() => {
    if (current()) slot.append(button(t('重试连接'), () => location.reload()));
  });
  return slot;
}

function researchStatusText(status) {
  const label = RESEARCH_STATUS[status];
  return label ? t(label[0]) : status || 'Unknown';
}
// One distinct, human-readable recovery line per failure kind. The server is
// the authority: each row shows the failure kind verbatim when unmapped.
const RECOVERY_HINTS = {
  network: ['连接中断。结果未知；请查看任务列表确认后再重试，不会自动重试。', 'Connection interrupted. The result is unknown; check the job list before retrying. Writes are never retried automatically.'],
  lease_expired: ['上一次运行在完成前中断，租约已过期。可直接重试。', 'The previous run was interrupted before finishing and its lease expired. You can retry now.'],
  budget: ['研究预算已用尽。重试前请先核对预算。', 'The research budget is exhausted. Check the budget before retrying.'],
  no_covered_path: ['在现有数据覆盖范围内没有可行路径。请调整研究条件后重试。', 'No covered path within the current data coverage. Adjust the constraints and retry.'],
  timeout: ['执行超时。可直接重试；若反复超时，请缩小研究范围。', 'Execution timed out. Retry directly; if it keeps timing out, narrow the research scope.'],
  tool_budget: ['工具预算已用尽。重试前请先核对预算。', 'The tool budget is exhausted. Check the budget before retrying.'],
  approval: ['缺少审批。请先在工作区完成对应审批，再重试。', 'An approval is missing. Complete that approval in the workspace, then retry.'],
  mission: ['任务定义错误。请修正研究请求后重试。', 'The mission definition is invalid. Fix the research request and retry.'],
  internal: ['服务内部错误，结果未知。请查看任务状态后再重试。', 'An internal server error occurred and the outcome is unknown. Check the job state before retrying.'],
};
function recoveryHint(failureKind) {
  const hint = RECOVERY_HINTS[failureKind];
  return hint ? t(hint[0]) : null;
}
// Event rendering follows the server's own event vocabulary
// (server/service.py `_append_event`): badge names, trigger names and failure
// labels map the kinds the server writes today; an unknown kind keeps its raw
// value and its payload is shown verbatim, never interpreted into a fact.
const EVENT_BADGES = {
  'run.started': ['运行开始', 'Run started'],
  tool: ['工具调用', 'Tool call'],
  'run.completed': ['运行完成', 'Run completed'],
  'run.failed': ['运行失败', 'Run failed'],
  'run.retry': ['等待重试', 'Retry pending'],
  'run.expired': ['租约过期', 'Lease expired'],
  'run.discarded': ['迟到写入被拒绝', 'Late write rejected'],
  'research.enqueued': ['任务入队', 'Enqueued'],
  'research.cancelled': ['任务取消', 'Cancelled'],
  'research.retried': ['手动重试', 'Manually retried'],
  'schedule.enabled': ['启用周期', 'Schedule enabled'],
  'schedule.disabled': ['暂停周期', 'Schedule disabled'],
  'schedule.paused': ['自动暂停', 'Schedule paused'],
};
const TRIGGER_NAMES = { manual: ['手动', 'manual'], schedule: ['周期', 'scheduled'] };
const FAILURE_LABELS = {
  timeout: ['执行超时', 'timed out'],
  lease_expired: ['租约过期', 'lease expired'],
  internal: ['内部错误', 'internal error'],
  mission: ['任务定义错误', 'invalid mission definition'],
  approval: ['缺少审批', 'missing approval'],
  tool_budget: ['工具预算耗尽', 'tool budget exhausted'],
};
function failureLabel(kind) {
  const label = FAILURE_LABELS[kind];
  return label ? t(label[0]) : kind || '';
}
function stampText(value) {
  return Number.isFinite(Date.parse(value)) ? formatDateTime(value, locale) : String(value || '');
}
function eventDetail(event) {
  const data = event.payload || {};
  switch (event.kind) {
    case 'tool':
      if (data.ok === false) return t('失败') + '：' + [data.error, data.outcome].filter(Boolean).join(' · ');
      return data.outcome || t('完成');
    case 'run.started': {
      const trigger = TRIGGER_NAMES[data.trigger] ? t(TRIGGER_NAMES[data.trigger][0]) : data.trigger || '';
      const attempts =
        t('尝试 ') +
        formatNumber(data.attempt || 1, locale) +
        (data.maxAttempts ? ' / ' + formatNumber(data.maxAttempts, locale) : '');
      return [trigger, attempts, data.resumed ? t('从检查点恢复') : ''].filter(Boolean).join(' · ');
    }
    case 'run.retry':
      return [
        failureLabel(data.failureKind),
        Number.isFinite(data.retryInSeconds) ? formatNumber(data.retryInSeconds, locale) + t(' 秒后重试') : '',
      ]
        .filter(Boolean)
        .join(' · ');
    case 'run.completed':
      return data.nextRunAt ? t('下次运行 ') + stampText(data.nextRunAt) : '';
    case 'run.failed':
      return [failureLabel(data.failureKind), data.error].filter(Boolean).join(' · ');
    case 'run.expired':
      return t('旧运行已过期，租约可由新运行接管');
    case 'run.discarded':
      return t('fence 已递增，旧写入被拒绝');
    case 'research.cancelled':
    case 'research.retried':
      return data.from || data.previousStatus ? t('原状态：') + (data.from || data.previousStatus) : '';
    case 'schedule.paused':
      return data.reason || '';
    case 'research.enqueued':
      return [
        TRIGGER_NAMES[data.trigger] ? t(TRIGGER_NAMES[data.trigger][0]) : data.trigger || '',
        data.intervalSeconds ? t('每 ') + formatNumber(data.intervalSeconds, locale) + t(' 秒') : '',
      ]
        .filter(Boolean)
        .join(' · ');
    case 'schedule.enabled':
      return [
        data.intervalSeconds ? t('每 ') + formatNumber(data.intervalSeconds, locale) + t(' 秒') : '',
        data.nextRunAt ? t('下次运行 ') + stampText(data.nextRunAt) : '',
      ]
        .filter(Boolean)
        .join(' · ');
    default:
      return Object.keys(data).length ? JSON.stringify(data) : '';
  }
}
// Deduplicate events on the server's own identity: the seq it stamps every
// event with (server/service.py `_append_event`). A row without a seq (this
// server always writes one) falls back to its at+kind pair, so a repeated
// poll can never double a row.
function dedupeEvents(events) {
  const seen = new Set();
  const rows = [];
  for (const event of events) {
    if (!event || typeof event.kind !== 'string') continue;
    const identity =
      typeof event.seq === 'number' ? 'seq:' + event.seq : 'at:' + event.at + ':' + event.kind;
    if (seen.has(identity)) continue;
    seen.add(identity);
    rows.push(event);
  }
  return rows;
}
// The runtime panel renders real schedule state, failure kinds, run history
// and the action surface, from the job DTO the server returned. Nothing here
// simulates a run: every line comes from a server field, and a missing value
// is rendered as its raw absence. Viewer sessions see the same read-only
// presentation plus the reason (read-only access), never silent disabled
// buttons.
async function renderResearchRuntime(job, { can, onRefresh = null } = {}) {
  const root = el('section', undefined, 'research-runtime');
  const schedule = job.schedule || {};
  const lines = [];
  if (schedule.enabled) {
    lines.push(t('周期研究已启用') + (schedule.intervalSeconds ? ' · ' + t('每 ') + schedule.intervalSeconds + t(' 秒') : ''));
    if (schedule.nextRunAt) lines.push(t('下次运行 ') + String(schedule.nextRunAt));
  } else lines.push(t('周期研究未启用'));
  if (job.lastRunAt) lines.push(t('上次完成 ') + String(job.lastRunAt));
  if (job.failureKind) {
    lines.push(t('失败类型：') + (job.failureKind || 'Unknown'));
    const hint = recoveryHint(job.failureKind);
    if (hint) lines.push(hint);
    if (job.maxAttempts) lines.push(t('尝试 ') + (job.attempts ?? 'Unknown') + ' / ' + job.maxAttempts);
  }
  root.append(el('p', lines.join(' · '), 'muted'));
  if (!can) {
    root.append(el('p', t('只读访问：此视图不提供写操作。'), 'muted'));
    return root;
  }
  const actions = el('div', undefined, 'action-row');
  if (['queued', 'running', 'failed'].includes(job.status))
    actions.append(
      button(t('取消任务'), async () => {
        await research.action(job.id, 'cancel');
        if (onRefresh) onRefresh();
      }),
    );
  if (['failed', 'cancelled', 'no_covered_path', 'budget_exhausted'].includes(job.status))
    actions.append(
      button(t('重试'), async () => {
        await research.action(job.id, 'retry');
        if (onRefresh) onRefresh();
      }),
    );
  if (schedule.enabled)
    actions.append(
      button(t('暂停周期'), async () => {
        await research.action(job.id, 'schedule', { enabled: false });
        if (onRefresh) onRefresh();
      }),
    );
  else if (['ready', 'failed', 'no_covered_path', 'budget_exhausted', 'cancelled'].includes(job.status)) {
    // Interval choices: the server accepts 60–86400 seconds, and the client
    // allow-list caps intervalSeconds at the same 86400, so weekly (604800)
    // and monthly are offered as unavailable within that fixed limit. The DoR
    // default is a fixed small set (daily/weekly/monthly) — proposed default,
    // pending Owner sign-off. The server default 86400s stays first.
    const intervals = [
      [86400, '每日'],
      [604800, '每周（固定上限内不可用）'],
      [0, '每月（固定上限内不可用）'],
    ];
    const pick = el('select');
    pick.setAttribute('aria-label', t('周期研究间隔'));
    for (const [value, label] of intervals) {
      const option = el('option', t(label));
      option.value = String(value);
      if (value === (schedule.intervalSeconds || 86400)) option.selected = true;
      pick.append(option);
    }
    actions.append(pick);
    actions.append(
      button(t('启用周期研究'), async () => {
        const seconds = Number(pick.value);
        if (!Number.isSafeInteger(seconds) || seconds < 60 || seconds > 86400) {
          status(t('请选择一个服务器支持的间隔。'), true);
          return;
        }
        if (!confirm(t('确认启用周期研究？周期研究将按所选间隔重复运行同一研究请求。')))
          return;
        await research.action(job.id, 'schedule', { enabled: true, intervalSeconds: seconds });
        if (onRefresh) onRefresh();
      }),
    );
  }
  if (actions.childElementCount) root.append(actions);
  return root;
}
function explore() {
  const say = (zh, en) => locale === 'en' ? en : zh;
  const can = canResearch();
  const planHost = el('div', undefined, 'plan-host');
  const jobs = panel(t('研究任务及执行事件'));
  // Keep live controls attached across polls, including during IME composition.
  // The fields themselves are the only draft storage for this page.
  const editors = el('div'), reportHost = el('div'), timelineHost = el('div');
  let editorJob = '', reviewAirport = '';
  function syncEditors(job) {
    const id = can && canResearch() && job ? job.id : '';
    if (id !== editorJob) {
      editors.replaceChildren();
      editorJob = id;
      reviewAirport = '';
      if (id) editors.append(renderEvidenceForm(job, { onRefresh: refresh }));
    }
    const airport = id && ['selected', 'reviewed'].includes(job.status) ? job.selected : '';
    if (airport !== reviewAirport) {
      editors.querySelector('.research-review')?.remove();
      reviewAirport = airport;
      if (airport) editors.prepend(renderReviewForm(job, { onRefresh: refresh }));
    } else if (airport) {
      const field = editors.querySelector('[name=review]');
      const saved = job.review || '';
      if (field.defaultValue !== saved) {
        if (field.value === field.defaultValue) field.value = saved;
        field.defaultValue = saved;
      }
    }
    editors.hidden = !id;
  }
  const inspectorHost = el('div', undefined, 'claim-inspector-host');
  let renderInspectorPanel = null;
  let lastJob = null;
  let inspector = null;
  let inspectorFocusPending = false;
  const saved = history.state?.atelierExploreInspector;
  if (saved && typeof saved.jobId === 'string' && typeof saved.factId === 'string') {
    selectedJob = saved.jobId;
    inspector = {
      jobId: saved.jobId,
      factId: saved.factId,
      candidateCode: typeof saved.candidateCode === 'string' ? saved.candidateCode : '',
    };
    inspectorFocusPending = true;
    if (saved.brief && typeof saved.brief === 'object' && !researchPlan.title && !researchPlan.origins && researchPlan.distance === '5000') {
      researchPlan.setBrief({
        title: typeof saved.brief.title === 'string' ? saved.brief.title : '',
        origins: typeof saved.brief.origins === 'string' ? saved.brief.origins : '',
        distance: typeof saved.brief.distance === 'string' ? saved.brief.distance : '5000',
      });
    }
  }
  const review = mountPlanReview(planHost, {
    plan: researchPlan,
    mode: 'explore',
    onTimeline: (jobId) => {
      if (jobId) selectedJob = jobId;
      refresh();
      jobs.scrollIntoView?.({ block: 'start' });
      const heading = jobs.querySelector?.('h2');
      heading?.setAttribute?.('tabindex', '-1');
      heading?.focus?.({ preventScroll: true });
    },
    onCreated: (job) => {
      selectedJob = job.id;
      refresh();
    },
  });
  pageScope.add(() => review.dispose());
  view.append(
    panel(
      'Aerion Research',
      el('p', t('根据历史航线记录查找候选行程，票价以购票时为准。'), 'muted'),
      planHost,
    ),
  );
  if (can && typeof nodeRequest === 'function') {
    const owner = archive, epoch = owner.epoch;
    const slot = el('div'), visit = pageScope;
    view.append(slot);
    import('./route-planner.mjs').then(({ mountRoutePlanner }) => {
      if (visit.signal.aborted || !slot.isConnected || archive !== owner) return;
      const discovery = mountRoutePlanner({
        request: nodeRequest, airports, airportNames, locale, canResearch,
        hasWish: code => !!findWish(owner.state.wishes, 'airport', code),
        saveWish: owner.preview ? null : async (code, note) => {
          if (owner !== archive || !canResearch() || owner.preview || owner.epoch !== epoch) return;
          try {
            await owner.addWish({ kind: 'airport', code, note }, epoch);
            if (owner === archive && getRoute().name === 'explore') location.hash = '/favorites';
          } catch {
            if (owner === archive) status(say('未能收藏，请刷新后重试。', 'Could not save. Refresh and try again.'), true);
          }
        },
      });
      slot.replaceWith(discovery.root);
      visit.add(discovery.dispose);
    }).catch(() => {
      if (!visit.signal.aborted) slot.textContent = say('请刷新以加载航线规划。', 'Reload to load the route planner.');
    });
    view.append(historyPanel(false));
  }
  view.append(append(el('div', undefined, 'section'), jobs), inspectorHost);
  let previous = '', pendingRefresh = false;
  let active = true,
    busy = false;
  pageScope.add(() => (active = false));
  function renderInspector({ focus = false } = {}) {
    if (!active) return false;
    inspectorHost.replaceChildren();
    if (!inspector || !lastJob || typeof renderInspectorPanel !== 'function') return false;
    const built = renderInspectorPanel(lastJob, { factId: inspector.factId, onClose: () => closeInspector() });
    if (!built || !built.root) return false;
    inspectorHost.append(built.root);
    if (focus || inspectorFocusPending) {
      inspectorFocusPending = false;
      built.heading.focus?.({ preventScroll: true });
    }
    return true;
  }
  function focusFact(factId) {
    if (!factId) return;
    const buttons = [...jobs.querySelectorAll('.fact-inspect')];
    for (const item of buttons) item.removeAttribute?.('aria-current');
    const match = buttons.find(item => item.dataset.factId === factId);
    if (!match) return;
    const card = match.closest?.('details');
    if (card) card.open = true;
    match.focus?.({ preventScroll: true });
  }
  function closeInspector({ restoreFocus = true } = {}) {
    const factId = inspector?.factId || '';
    if (history.state?.atelierExploreInspector) {
      history.back();
      return;
    }
    inspector = null;
    inspectorHost.replaceChildren();
    if (restoreFocus) focusFact(factId);
  }
  function openInspector(factId, candidateCode = '') {
    if (!selectedJob || !factId) return;
    const state = {
      jobId: selectedJob,
      factId,
      candidateCode,
      brief: { title: researchPlan.title, origins: researchPlan.origins, distance: researchPlan.distance },
    };
    const current = history.state && typeof history.state === 'object' ? history.state : {};
    if (current.atelierExploreInspector) history.replaceState({ ...current, atelierExploreInspector: state }, '', location.href);
    else history.pushState({ ...current, atelierExploreInspector: state }, '', location.href);
    inspector = state;
    inspectorFocusPending = true;
    renderInspector({ focus: true });
  }
  pageScope.listen(window, 'popstate', () => {
    const previousFact = inspector?.factId || '';
    const next = history.state?.atelierExploreInspector;
    if (next && typeof next.jobId === 'string' && typeof next.factId === 'string' && next.jobId === selectedJob) {
      inspector = {
        jobId: next.jobId,
        factId: next.factId,
        candidateCode: typeof next.candidateCode === 'string' ? next.candidateCode : '',
      };
      inspectorFocusPending = true;
      if (!renderInspector({ focus: true })) refresh();
    } else {
      inspector = null;
      inspectorFocusPending = false;
      inspectorHost.replaceChildren();
      if (previousFact) focusFact(previousFact);
    }
  });
  async function refresh() {
    if (!active || document.hidden) return;
    if (busy) { pendingRefresh = true; return; }
    busy = true;
    try {
      const rows = await research.list();
      if (!active) return;
      const id = selectedJob;
      const [job, eventResult] = id ? await Promise.all([research.get(id), research.events(id)]) : [];
      if (!active || id !== selectedJob) return;
      lastJob = id ? job : null;
      // Preserve comparison state, disclosure focus and scroll on idle polls.
      const signature = JSON.stringify([rows, id, job, eventResult]);
      if (signature === previous) return;
      const body = el('div'), timeline = el('div');
      for (const job of rows.slice(0, 30))
        body.append(
          append(
            el('div', undefined, 'row'),
            append(el('div'), el('strong', job.title), el('small', job.status)),
            button(t('查看事件'), () => {
              selectedJob = job.id;
              refresh();
            }),
          ),
        );
      if (id) {
        body.append(el('h3', job.title + ' · ' + researchStatusText(job.status)));
        if (job.result || job.evidence?.length) {
          const { renderDecision, renderClaimInspector } = await import('./decisions.mjs');
          renderInspectorPanel = renderClaimInspector;
          if (!active || id !== selectedJob) return;
          body.append(
            renderDecision(job, {
              inspectedFactId: inspector?.factId || '',
              onInspect: openInspector,
              canWrite: can,
              // A select action goes through the allowlisted controller; the
              // server stays the authority on state and may refuse with 409.
              onCandidateAction: can
                ? async ({ airport }) => {
                    try {
                      await research.action(job.id, 'select', { airport });
                    } catch (e) {
                      status(e.message, true);
                      return;
                    }
                    // The server pauses a schedule when a candidate is
                    // selected; a refresh shows that outcome instead of
                    // silently dropping it.
                    refresh();
                  }
                : null,
            }),
          );
        }
        timeline.append(await renderResearchRuntime(job, { can, onRefresh: refresh }));
        for (const event of dedupeEvents(eventResult.events || [])) {
          const badge = EVENT_BADGES[event.kind];
          const row = append(
            el('div', undefined, 'row'),
            el('span', badge ? t(badge[0]) : event.kind, 'event-kind'),
            el('small', stampText(event.at)),
          );
          const detail = eventDetail(event);
          if (detail) row.append(el('small', detail));
          timeline.append(row);
        }
      }
      if (!active || id !== selectedJob) return;
      if (id) jobs.dataset.jobId = id;
      else delete jobs.dataset.jobId;
      if (!rows.length) body.append(el('p', t('尚无研究任务。'), 'empty'));
      syncEditors(job);
      reportHost.replaceChildren(body);
      timelineHost.replaceChildren(timeline);
      if (editors.parentNode !== jobs)
        jobs.replaceChildren(el('h2', t('研究任务及执行事件')), reportHost, editors, timelineHost);
      previous = signature;
      if (inspector) {
        if (!renderInspector()) {
          inspector = null;
          inspectorHost.replaceChildren();
        }
      } else inspectorHost.replaceChildren();
    } catch (e) {
      previous = '';
      if (active) {
        if (e.status === 401 || e.status === 403 || e.status === 404 || !canResearch()) syncEditors(null);
        delete jobs.dataset.jobId;
        jobs.replaceChildren(el('h2', t('研究任务及执行事件')), el('p', e.message, 'muted'));
      }
    } finally {
      busy = false;
      if (active && pendingRefresh) {
        pendingRefresh = false;
        refresh();
      }
    }
  }
  refresh();
  const interval = setInterval(refresh, 6000);
  pageScope.add(() => clearInterval(interval));
  // A hidden tab pauses polling (the document.hidden early return in
  // refresh); becoming visible again resumes at once with a fresh fetch.
  // Event rows are deduplicated on the server's event seq, so an overlapping
  // or repeated response cannot double a row, and a response for a job the
  // user has already left is dropped by the selectedJob check in refresh.
  pageScope.listen(document, 'visibilitychange', () => {
    if (!document.hidden) refresh();
  });
}
function archiveTools(state) {
  const say = (zh, en) => locale === 'en' ? en : zh;
  const local = session.mode === 'static';
  const confirmed = state.flights.filter(isConfirmed).length;
  const summary = [
    number(state.flights.length) + say(' 个航段', ' flights'),
    number(confirmed) + say(' 段已确认乘坐', ' confirmed experiences'),
    number(state.wishes.length) + say(' 项心愿', ' wishes'),
  ].join(' · ');
  const root = panel(local ? t('浏览器档案') : t('工作区与设置'), el('p', summary),
    append(el('div', undefined, 'action-row'), link(t('飞行档案'), '#/flights'),
      link(t('收藏夹'), '#/favorites'),
      ...(!local && session.mode !== 'mirror' ? [link(say('航空圈子', 'Travel circle'), '#/circle')] : []),
      ...(session.mode !== 'mirror' ? [link(t('知识库'), '#/knowledge')] : []), link(t('航空护照'), '#/passport')));
  if (session.mode === 'mirror') return root;
  if (getRoute().name !== 'sync') root.append(link(t('同步与设备'), '#/sync'));
  if (writable()) root.append(append(el('p'), link(t('录入与复核'), '#/capture')));
  if (local) root.append(el('p', say('记录仅保存在当前浏览器，不会自动同步到其他设备。清除网站数据前请先备份。',
    'Records stay in this browser. There is no automatic device sync. Back up before clearing site data.')));
  const backup = async () => {
    const data = local ? state : await nodeRequest('backup');
    if (!root.isConnected) return;
    downloadText(local ? 'aerion.private.json' : 'aerion-workspace.private.json', JSON.stringify(data, null, 2));
  };
  if (!local && archive.canManageFiles() && state.artifacts.some(a => a.origin?.startsWith('leg:'))) {
    root.append(button(say('导出私人档案及附件 ZIP', 'Export private archive and files ZIP'), async () => {
      const { exportFiles } = await import('./device-files.mjs');
      if (root.isConnected) await exportFiles(archive, root, say, status);
    }));
  }
  root.append(el('h3', say('导出私人档案', 'Export private archive')),
    el('p', local ? say('JSON 包含备注和档案记录，不含附件原件。CSV 仅含航段。请妥善保管下载文件。',
      'JSON includes notes and records, excluding attachment files. CSV contains flights only. Keep both files private.')
      : say('工作区备份包含私人档案和研究记录，不含附件原件。CSV 仅含航段。请妥善保管下载文件。',
        'Workspace backups include private records and research, excluding attachment files. CSV contains flights only. Keep both files private.'), 'muted'),
    append(el('div', undefined, 'action-row'),
      button(say('备份 JSON', 'Back up JSON'), backup),
      button(say('导出航段 CSV', 'Export flights CSV'), () =>
        downloadText('aerion-flights.csv', toCSV(state.flights), 'text/csv;charset=utf-8'), { disabled: !state.flights.length })));
  return root;
}

// Settings fetches account information only on demand. A response from an
// earlier session cannot populate a newly mounted panel.
function workspaceControls(kind, title, open) {
  const root = el('details', undefined, 'panel workspace-controls');
  const body = el('div');
  root.append(el('summary', title), body);
  const request = nodeRequest;
  const say = (zh, en) => locale === 'en' ? en : zh;
  const load = async () => {
    body.textContent = say('正在加载…', 'Loading…');
    try {
      if (kind === 'memory') {
        const { mountMemory } = await import('./memory.mjs');
        if (!root.isConnected || request !== nodeRequest) return;
        body.replaceChildren();
        return mountMemory(body, { archive, say, status, download: downloadText, shared: session.mode === 'workspace',
          edit: writable() && !archive.preview && session.role !== 'viewer' });
      }
      const { mountTools } = await import('./workspace-tools.mjs');
      if (!root.isConnected || request !== nodeRequest) return;
      body.replaceChildren();
      const edit = writable() && !archive.preview && session.role !== 'viewer';
      mountTools(body, { kind, request, say, edit, download: downloadText, flights: archive.state.flights,
        owner: edit && (session.mode === 'local-single-user' || session.role === 'owner') });
    } catch {
      body.replaceChildren(button(say('重新加载', 'Retry'), load));
    }
  };
  root.ontoggle = () => { if (root.open && !body.childNodes.length) load(); };
  root.open = open;
  return root;
}

function workspaceInsights(say) {
  const root = panel(say('工作区信息', 'Workspace information'));
  function add(name, title, path, paint) {
    const body = el('div');
    const detail = append(el('details'), el('summary', title), body);
    const load = async () => {
      body.replaceChildren(el('p', say('正在加载…', 'Loading…')));
      try {
        const result = await nodeRequest(path);
        if (root.isConnected) body.replaceChildren(...paint(result));
      } catch {
        if (root.isConnected) body.replaceChildren(button(say('加载失败，重试', 'Could not load. Retry'), load));
      }
    };
    detail.ontoggle = () => { if (detail.open && !body.childNodes.length) load(); };
    detail.open = location.hash === '#/' + name;
    root.append(detail);
  }
  add('billing', say('订阅与用量', 'Plan and usage'), 'billing/status', ({ deployment, subscription, usage }) => {
    const summary = el('div');
    const render = current => {
      summary.replaceChildren(el('p', [subscription.name, current.month].filter(Boolean).join(' · ')));
      for (const [label, value] of [[say('研究任务', 'Research tasks'), current.researchBriefs],
        [say('研究草稿', 'Research drafts'), current.modelDrafts],
        [say('套餐月额度', 'Monthly plan limit'), current.planLimit],
        [say('自设月上限', 'Custom monthly limit'), current.budget],
        [say('剩余任务额度', 'Remaining tasks'), current.remaining]]) {
        if (Number.isSafeInteger(value)) summary.append(el('p', label + ' · ' + number(value)));
      }
    };
    render(usage);
    if (deployment !== 'cloud' || !writable() ||
        (session.mode !== 'local-single-user' && session.role !== 'owner')) return [summary];
    const form = el('form', undefined, 'passport-identity');
    const input = el('input');
    Object.assign(input, { type: 'number', min: '0', max: '10000', step: '1', required: true,
      name: 'researchBriefsPerMonth', value: usage.budget ?? '' });
    const label = append(el('label', say('每月新增研究任务上限', 'Monthly limit for new research tasks')), input);
    const note = el('p');
    note.setAttribute('role', 'status');
    const save = el('button', say('保存上限', 'Save limit'), 'primary');
    save.type = 'submit';
    const clear = button(say('取消自设上限', 'Remove custom limit'), () => update(null));
    clear.hidden = usage.budget == null;
    const request = nodeRequest;
    async function update(value) {
      if (input.disabled || !form.isConnected || request !== nodeRequest || !writable()) return;
      input.disabled = save.disabled = clear.disabled = true;
      note.textContent = say('正在保存…', 'Saving…');
      try {
        const current = await request('billing/budget', { researchBriefsPerMonth: value });
        if (!form.isConnected || request !== nodeRequest) return;
        render(current);
        input.value = current.budget ?? '';
        clear.hidden = current.budget == null;
        note.textContent = current.budget == null ? say('已恢复套餐额度。', 'Plan limit restored.')
          : say('已保存上限。', 'Limit saved.');
      } catch {
        note.textContent = say('未能确认更改，请刷新核对后重试。', 'Could not confirm the change. Reload to check before retrying.');
      } finally {
        input.disabled = save.disabled = clear.disabled = false;
      }
    }
    form.onsubmit = event => {
      event.preventDefault();
      if (input.checkValidity()) update(input.valueAsNumber);
    };
    return [summary, el('p', say('设为 0 可暂停新增任务。自设上限不能提高套餐额度。',
      'Set 0 to pause new tasks. A custom limit cannot increase your plan allowance.')),
      append(form, label, save, clear), note];
  });
  root.append(workspaceControls('billing', say('用量账单与模型密钥', 'Statements and model key'), location.hash === '#/billing'));
  add('coverage', t('数据覆盖'), 'coverage', ({ regions, datasets }) => {
    const assets = { entities: say('航空图鉴', 'Catalogue'), observed: say('历史航线', 'Past routes'),
      scheduled: say('班期', 'Schedules'), price: say('票价', 'Fares') };
    const areas = regions.map(({ region, cells }) => {
      const label = region === 'global' ? say('全球', 'Global') : region === 'United States' ? say('美国', 'United States') : region;
      const rows = Object.entries(assets).map(([key, title]) => {
        const status = cells[key]?.status;
        const value = status === 'covered' ? say('有数据', 'Available')
          : status === 'not_covered' ? say('未覆盖', 'Unavailable') : say('待核实', 'Unknown');
        return el('li', title + ' · ' + value);
      });
      return append(el('section'), el('h3', label), append(el('ul'), ...rows));
    });
    const sources = append(el('details'), el('summary', say('数据来源与更新时间', 'Sources and updates')));
    for (const data of datasets || []) {
      const item = el('section');
      item.append(el('h3', data.attribution || data.id), el('p', [data.updatedAt?.slice(0, 10), data.licence, data.version]
        .filter(value => typeof value === 'string').join(' · ')));
      if (/^https:\/\//.test(data.sourceUrl)) item.append(link(say('查看来源', 'View source'), data.sourceUrl));
      sources.append(item);
    }
    return [...areas, sources, link(say('查询历史航线', 'Explore past routes'), '#/explore')];
  });
  root.append(workspaceControls('observations', say('历史航班月报', 'Monthly flight reports'), false));
  return root;
}

function wishPanel(state) {
  const say = (zh, en) => locale === 'en' ? en : zh;
  const root = panel(t('我的心愿'));
  const epoch = archive.epoch;
  const labels = {
    airline: say('航司', 'Airline'), aircraft: say('机型', 'Aircraft'),
    airport: say('机场', 'Airport'), cabin: say('舱位', 'Cabin'),
  };
  const list = el('div', undefined, 'rows');
  const editable = writable() && !archive.preview;
  const draw = () => {
    list.replaceChildren();
    for (const wish of state.wishes) {
      const result = wishState(wish, state.flights);
      const progress = result.state === 'achieved' ? say('已达成', 'Achieved') + ' · ' + result.achievedAt
        : result.state === 'pending' ? say('待确认', 'Pending') : say('未达成', 'Open');
      const info = append(el('div'), el('strong', labels[wish.kind] + ' · ' + wish.code),
        el('small', progress), el('small', wish.note || ''));
      const actions = el('div', undefined, 'action-row');
      if (canResearch()) actions.append(button(t('研究这个目标'), () => {
        researchPlan.setTitle(wish.code);
        researchPlan.discardPreview();
        location.hash = '/explore';
      }));
      if (editable) actions.append(button(say('移除', 'Remove'), async () => {
        if (confirm(say('移除此心愿？', 'Remove this wish? ') + wish.code))
          await archive.removeWish(wish.id, epoch);
      }));
      list.append(append(el('div', undefined, 'row'), info, actions));
    }
    if (!state.wishes.length) list.append(el('p', t('还没有收藏的心愿。')));
  };
  draw();
  root.append(list);
  if (!editable) {
    if (archive.preview) root.append(link(say('先处理待复核的行程', 'Finish the current itinerary review first'), '#/capture'));
    return root;
  }
  const form = el('form', undefined, 'form wish-form');
  form.autocomplete = 'off';
  const kind = el('select');
  for (const value of WISH_KINDS) kind.append(new Option(labels[value], value));
  const code = el('input');
  code.required = true;
  code.maxLength = 12;
  const note = el('input');
  note.maxLength = 500;
  const message = el('p', '', 'muted');
  message.setAttribute('role', 'status');
  const examples = { aircraft: 'B789', airline: 'CX', airport: 'HKG', cabin: 'F / J / W / Y' };
  kind.onchange = () => {
    code.value = '';
    code.placeholder = examples[kind.value];
    code.pattern = kind.value === 'cabin' ? '[FJWYfjwy]' : '[A-Za-z0-9]{1,12}';
  };
  kind.onchange();
  const submit = el('button', say('添加心愿', 'Add wish'), 'primary');
  submit.type = 'submit';
  form.append(append(el('label', say('类别', 'Category')), kind),
    append(el('label', say('代码', 'Code')), code),
    append(el('label', say('备注（选填）', 'Note (optional)')), note), submit, message);
  form.onsubmit = async event => {
    event.preventDefault();
    if (!form.isConnected || !writable() || archive.preview || epoch !== archive.epoch) return;
    if (findWish(state.wishes, kind.value, code.value)) {
      message.textContent = say('这项心愿已在列表中。', 'This wish is already on the list.');
      return;
    }
    try {
      await archive.addWish({ kind: kind.value, code: code.value, note: note.value }, epoch);
    } catch (error) { status(error.message, true); }
  };
  root.append(toolDisclosure('wish-editor', say('添加心愿', 'Add a wish'), form));
  loadRegistries().then(() => { if (root.isConnected) draw(); });
  return root;
}

let flightAlerts, alertRequest;
function stopFlightAlerts() {
  flightAlerts?.scope.close();
  flightAlerts = null;
}
function syncFlightAlerts() {
  const state = archive?.state;
  if (!writable() || recoveryVisible || archive.preview || !nodeRequest || alertRequest !== nodeRequest || archiveResolution?.stale ||
      !['workspace', 'local-single-user'].includes(session.mode)) return stopFlightAlerts();
  if (flightAlerts?.state === state && flightAlerts.request === nodeRequest && flightAlerts.locale === locale) return;
  stopFlightAlerts();
  if (!state.flights.some(f => f.status === 'scheduled' && f.flightNumber)) return;
  const scope = new Scope(), request = nodeRequest;
  flightAlerts = { scope, state, request, locale };
  const active = () => !scope.signal.aborted && state === archive?.state && request === nodeRequest && writable();
  const host = el('aside', undefined, 'archive-banner');
  host.hidden = true;
  host.id = 'flight-alerts';
  host.setAttribute('aria-live', 'polite');
  view.before(host);
  scope.add(() => host.remove());
  import('./flight-alerts.mjs').then(({ watchScheduled }) => {
    if (active()) watchScheduled({ scope, flights: state.flights, active, request, host, button, link, el,
      say: (zh, en) => locale === 'en' ? en : zh, edit: leg => flightEditor(leg) });
  }).catch(() => { if (active()) stopFlightAlerts(); });
}

function render() {
  if (rendering || recoveryVisible) return;
  rendering = true;
  try {
    dismissSheet();
    pageScope.close();
    pageScope = new Scope();
    todayLive = null;
    nav();
    const route = getRoute();
    if (verification && (route.name !== 'capture' || verification.archive !== archive || !archive?.state)) {
      verification.active = false;
      verification = null;
    }
    if (route.name !== 'today' && researchPlan?.reviewOpen) researchPlan.reviewOpen = false;
    if (route.name !== 'today' || !archive?.state) disposeSelection();
    const stale = archiveResolution?.stale === true;
    document.body.dataset.route = archive?.state ? route.name || 'legacy' : 'connect';
    view.replaceChildren();
    syncFlightAlerts();
    view.setAttribute('aria-busy', String(!!archive?.busy));
    const title = route.name === 'annual' ? ['annual', t('年度回顾'), 'Year in review'] : routes().find((r) => r[0] === route.name);
    $('heading').textContent = title?.[1] || t('页面导航');
    if (stale) {
      showMirrorBanner();
      document.documentElement.dataset.stale = 'true';
    } else {
      $('archive-banner').hidden = true;
      delete document.documentElement.dataset.stale;
    }
    if (!archive?.state) {
      view.append(panel(t('正在连接…')));
      return;
    }
    if (archiveResolution?.mode === 'mirror' && ['capture', 'explore', 'sync'].includes(route.name)) {
      view.append(
        panel(
          t('离线只读'),
          el('p', t('离线只读 · 显示缓存档案；恢复连接后重新载入。'), 'muted'),
          el('p', t('恢复连接后可使用此功能。')),
        ),
      );
      return;
    }
    const s = archive.state;
    if (archiveResolution?.mode === 'static' && route.name === 'explore') {
      view.append(historyPanel(true), compareBookings(s));
      return;
    }
    switch (route.name) {
      case 'today':
        todayLive = today(s);
        break;
      case 'flights':
        if (route.leg) flightDetailRoute(s, route.leg);
        else flights(s);
        break;
      case 'atlas':
        view.append(atlasPanel(s));
        break;
      case 'hangar':
        hangar(s);
        if (route.detail) inspect(route.detail);
        break;
      case 'capture':
        capture(s);
        break;
      case 'explore':
        explore();
        break;
      case 'passport': {
        const say = (zh, en) => locale === 'en' ? en : zh;
        const body = el('div', say('正在读取护照…', 'Loading passport…'));
        const signedHost = el('div', undefined, 'passport-signed-host');
        const load = () => import('./passport.mjs')
          .then(({ passport }) => {
            if (body.isConnected) return passport(body, s.flights, airports,
              { el, append, say, number, link, glyph, button });
          })
          .catch(() => {
            if (body.isConnected) body.append(el('p', say('护照预览暂不可用。', 'Passport preview unavailable.')),
              button(say('重试', 'Retry'), load));
          });
        const canEdit = writable() && session?.role !== 'viewer' && session?.mode !== 'mirror' && !archiveResolution?.stale;
        const request = session && session.mode !== 'mirror' && !archiveResolution?.stale && typeof nodeRequest === 'function'
          ? nodeRequest : null;
        const loadSigned = () => import('./circle-passport.mjs')
          .then(({ circlePassport }) => {
            if (signedHost.isConnected) return circlePassport(signedHost,
              { el, append, say, link, request, role: session?.role || '', canEdit,
                flights: s.flights, airports, ensureRegistries: loadRegistries, download: downloadText,
              });
          })
          .catch(() => {
            if (signedHost.isConnected) signedHost.append(el('p', say('签名护照管理暂不可用。', 'Signed passport management unavailable.')),
              button(say('重试', 'Retry'), loadSigned));
          });
        view.append(panel(t('个人航空护照'), body, el('p', t('发布前请核对公开内容。')),
          append(el('div', undefined, 'action-row'),
            link(t('年度回顾'), '#/annual'))));
        load();
        if (session.mode !== 'static') {
          view.append(append(el('section', undefined, 'panel'), el('h2', say('签名公开护照', 'Signed public passport')), signedHost));
          loadSigned();
          if (request) view.append(workspaceControls('circle', say('航空圈子', 'Travel circle'), location.hash === '#/circle'));
        }
        break;
      }
      case 'annual': {
        const say = (zh, en) => locale === 'en' ? en : zh;
        const body = el('div', undefined, 'annual-review');
        body.append(el('p', say('正在读取年度回顾…', 'Loading annual review…'), 'muted'));
        const load = () => import('./annual.mjs')
          .then(({ mountAnnual }) => {
            if (body.isConnected) return mountAnnual(body, { flights: s.flights, airports, locale, el, append, say, number });
          })
          .catch(() => {
            if (body.isConnected) body.replaceChildren(el('p', say('年度回顾暂不可用。', 'Annual review unavailable.')),
              button(say('重试', 'Retry'), load));
          });
        view.append(panel(t('年度回顾'), body));
        load();
        break;
      }
      case 'favorites': {
        view.append(wishPanel(s), compareBookings(s));
        break;
      }
      case 'sync': {
        if (session.mode === 'static') {
          view.append(archiveTools(s));
          break;
        }
        const summary = el('p', t('正在读取同步状态…'));
        const sync = panel(t('设备同步'), summary);
        view.append(sync);
        if (session.mode === 'mirror' || !nodeRequest) {
          summary.textContent = t('暂时无法读取同步状态，请检查连接。');
          break;
        }
        view.append(workspaceControls('sync', locale === 'en' ? 'Devices and conflicts' : '设备与冲突处理', false));
        nodeRequest('sync/status')
          .then((data) => {
            if (!sync.isConnected) return;
            summary.textContent =
              data.flights +
              t(' 条记录 · ') +
              data.ops +
              t(' 次变更 · ') +
              data.conflicts.length +
              t(' 项冲突');

          })
          .catch(() => {
            summary.textContent = t('暂时无法读取同步状态，请检查连接。');
          });
        break;
      }
      case 'settings': {
        if (writable() && !archive.preview) view.append(importAction());
        const say = (zh, en) => locale === 'en' ? en : zh;
        const host = session.mode === 'workspace' ? el('div', undefined, 'settings-host') : null;
        view.append(archiveTools(s));
        if (host) {
          view.append(host);
          if (session.role === 'owner' || session.github?.configured) view.append(workspaceControls('account',
            say('登录方式与工作区管理', 'Sign-in and workspace management'), false));
        }
        if (session.mode === 'mirror') break;
        view.append(workspaceControls('memory', say('出行偏好', 'Travel preferences'), false));
        if (session.mode !== 'static') view.append(workspaceInsights(say));
        if (nodeRequest && writable() && (session.mode === 'local-single-user' || session.role === 'owner')) {
          const alerts = el('details', undefined, 'panel workspace-controls');
          const request = nodeRequest;
          alerts.append(el('summary', say('关注与推送', 'Watches and alerts')));
          view.append(alerts);
          // Opening settings must not fetch a workspace's private alert history.
          alerts.ontoggle = async () => {
            if (!alerts.open) return;
            alerts.ontoggle = null;
            try {
              const { mountWatches } = await import('../sentinel-panel.mjs');
              if (alerts.isConnected && request === nodeRequest) mountWatches(alerts, request, airports, say);
            } catch {
              alerts.append(el('p', say('无法加载关注，请刷新重试。', 'Reload to retry loading watches.')));
            }
          };
        }
        const guide = panel(t('知识库'));
        const query = el('input');
        query.type = 'search';
        query.placeholder = say('搜索航空知识', 'Search aviation notes');
        query.setAttribute('aria-label', query.placeholder);
        const empty = el('p', say('没有匹配内容。', 'No matches.'));
        empty.hidden = true;
        query.oninput = () => {
          const term = query.value.trim().toLowerCase();
          const notes = [...guide.querySelectorAll('details')];
          for (const note of notes) {
            note.hidden = !note.textContent.toLowerCase().includes(term);
            note.open = !!term && !note.hidden;
          }
          empty.hidden = notes.some(note => !note.hidden);
        };
        guide.append(query, empty);
        for (const [title, text, source, url] of [
          [say('机型与系列', 'Aircraft variants'), say('同属波音 787 系列的 787-8 和 787-9 是不同型号。请按实际乘坐的型号记录。', 'The 787-8 and 787-9 are distinct variants. Record the one you flew.'), 'Boeing', 'https://www.boeing.com/commercial'],
          [say('航班信息来源', 'Flight sources'), say('出行前请向实际承运航司和机场核对班次，出行后可用登机牌和行程单核对记录。', 'Check with the operator and airport before flying. Use your boarding pass and itinerary to review past flights.')],
          [say('机场数据', 'Airport data'), say('开放机场目录用于查询和回顾，不能用于飞行导航。', 'The public airport directory is for reference. Never use it for navigation.'), 'OurAirports', 'https://ourairports.com/data/'],
          [say('航班身份', 'Flight identity'), say('航班号标识销售航班，实际承运航司负责执飞，注册号标识一架具体飞机。', 'The flight number identifies the marketed service, the operator flies it and the registration identifies the individual aircraft.'), 'ICAO', 'https://www.icao.int/'],
          [say('机场代码', 'Airport codes'), say('航段使用三字 IATA 机场代码，四字 ICAO 代码用于航空运行。',
            'Use three-letter IATA airport codes for flights. Four-letter ICAO codes are used in operations.'), 'IATA', 'https://www.iata.org/en/publications/directories/code-search/'],
          [say('航班与机型', 'Flight and aircraft'), say('航班号可能来自销售航司。请分开记录实际承运航司和实际机型，计划机型不会点亮收藏。',
            'The flight number may belong to a marketing carrier. Record the operator and actual aircraft separately. Planned types do not unlock a collection.')],
          [t('航空地图'), say('地图连接的是两座机场之间的大圆航线，不代表实际飞行轨迹。',
            'Map arcs show great-circle routes between airports, not recorded flight tracks.'), 'FAA', 'https://www.faa.gov/air_traffic'],
        ]) guide.append(append(el('details'), el('summary', title), el('p', text), ...(source ? [link(source, url)] : [])));
        guide.append(link(t('航空图鉴'), '#/hangar'));
        view.append(guide);
        if (location.hash === '#/knowledge') query.focus();
        if (host) {
          import('./settings.mjs')
            .then(({ mountSettings }) => mountSettings(host, { session, reload: () => location.reload() }))
            .catch(() => {
              if (host.isConnected) {
                host.replaceChildren(el('p', say('账户设置加载失败。', 'Could not load account settings.')),
                  button(t('重试连接'), () => render()));
              }
            });
        }
        break;
      }
      default:
        view.append(panel(t('未找到页面'), link(t('返回总览'), '#/today')));
    }
  } finally {
    rendering = false;
  }
}
function onArchiveChange() {
  const route = getRoute();
  if (!rendering && route.name === 'today' && todayLive && archive?.state) {
    view.setAttribute('aria-busy', String(!!archive.busy));
    syncFlightAlerts();
    todayLive.refresh(archive.state);
    // The rule that blocks the home disclosure reads the controller, which
    // can change while this page stays as it is.
    homeReview?.refresh();
    return;
  }
  render();
}
function connectedStatus() {
  if (recoveryVisible) return;
  if (archiveResolution?.mode === 'mirror') {
    status(t('离线只读 · 显示缓存档案；恢复连接后重新载入。'));
    return;
  }
  status(session?.mode === 'static' ? t('在此浏览器中查看档案') : t('档案已连接。'));
}
function applyResolution(resolution) {
  archiveResolution = resolution;
  setCapabilities(resolution.capabilities);
  document.documentElement.dataset.archiveMode = resolution.mode;
  if (resolution.stale) document.documentElement.dataset.stale = 'true';
  else delete document.documentElement.dataset.stale;
}
const ERROR_RESOLUTION = Object.freeze({
  mode: 'error',
  source: 'none',
  stale: false,
  retryable: true,
  writable: false,
  capabilities: NO_CAPABILITIES,
  reason: 'archive-unavailable',
  recovery: null,
});
function showRecovery(resolution, boundary = null) {
  endBoot();
  applyResolution(resolution);
  translateShell();
  mountRecovery(resolution, { boundary });
}
async function start() {
  // A boot that never answers must not keep the connecting sentence for ever.
  const startup = new AbortController();
  const optional = new AbortController();
  const stop = () => { startup.abort(); optional.abort(); };
  armBootWatchdog(stop);
  // Consume once, before authentication. Never carry a share across sign-in.
  const sharing = location.pathname === '/share';
  const incoming = $('incoming-share');
  const sharedText = sharing ? incoming?.value : '';
  incoming?.remove();
  if (sharing) history.replaceState(null, '', '/next.html#/capture');
  const atNext = location.pathname.endsWith('/next.html');
  const target = entryTarget({ hash: location.hash, search: location.search, atNext });
  const callback = new URLSearchParams(location.search);
  if (!atNext && githubSignInReturn(location.search)) {
    let returnTarget = '';
    try { returnTarget = takeAtelierReturn(sessionStorage); } catch {}
    if (returnTarget) {
      location.replace(returnTarget);
      return;
    }
  }
  // A callback the node sent back is consumed once: the query leaves the
  // address bar here, and only its meaning is carried on.
  if (target.callback || (!atNext && (target.stripHome || target.stripGithub))) {
    callback.delete('github');
    callback.delete('github_error');
    history.replaceState(
      null,
      '',
      location.pathname + (callback.size ? '?' + callback : '') + (target.stripHome ? '' : location.hash),
    );
  }
  let note = '';
  if (target.callback) {
    try {
      const { callbackMessage } = await import('./account-gate.mjs');
      note = callbackMessage(target.callback);
    } catch { /* the sentence is optional; the query is already consumed */ }
  }
  // An invitation link opens the gate in this document. The token is read into
  // the form once and removed from the address bar; no archive is loaded
  // behind it, and a sign-in reloads the shell, which re-bootstraps and
  // re-validates the session binding before it shows anything.
  if (startup.signal.aborted) return;
  if (target.join) {
    await requireAccount(null, { joinToken: target.join, note });
    return;
  }
  const optionalDeadline = setTimeout(() => optional.abort(), 8000);
  const cancel = button(locale === 'en' ? 'Stop waiting' : '停止等待', stop);
  const slow = setTimeout(() => {
    if (!accountGateOpen && !recoveryVisible && !archive?.state) $('status').after(cancel);
  }, 5000);
  try {
    status(t('正在连接…'));
    const serverFlag = readServerFlag();
    let mirror = null;
    try {
      const stored = readMirror();
      if (stored?.state && stored.session?.mode === 'local-single-user') mirror = stored;
    } catch {}
    // Overlap public reference data with connection setup. Do not open
    // a private archive until session and workspace binding checks succeed.
    const healthRequest = probeHealth(startup.signal);
    const references = Promise.all([
      fetchJSON('data/airports.json', startup.signal),
      fetchJSON('data/world.json', optional.signal).catch(() => null),
      fetchJSON('data/search-index.json', optional.signal).catch(() => ({})),
      fetchJSON('data/airports.retired.json', startup.signal).catch(() => []),
    ]).catch(error => ({ error }));
    const health = await healthRequest;
    // A cancelled health probe cannot establish a writable static archive.
    if (startup.signal.aborted) return showRecovery(ERROR_RESOLUTION);
    const online = navigator.onLine !== false;
    let resolution = resolveArchiveMode({ health, serverFlag, online, mirror });
    let binding = null;
    const bound = (path, body) => api(path, body, { binding });
    if (resolution.mode === 'connecting') {
      try {
        session = await bootstrap(startup.signal);
      } catch (e) {
        if (['auth_required', 'workspace_suspended'].includes(e.code)) {
          await requireAccount(e, { note });
          return;
        }
        showRecovery(resolveArchiveMode({ health, sessionStatus: 'error' }));
        return;
      }
      resolution = resolveArchiveMode({ health, sessionStatus: 'authenticated', session });
      if (resolution.mode === 'error') {
        session = null;
        showRecovery(resolution);
        return;
      }
      binding =
        session.mode === 'workspace'
          ? { workspace: session.workspace?.id, session: session.session?.id }
          : null;
      if (session.mode === 'workspace' && (!binding.workspace || !binding.session)) {
        showRecovery(ERROR_RESOLUTION);
        return;
      }
      writeServerFlag(session);
      nodeRequest = bound;
      try {
        const check = await api('next/session-check', undefined, { binding, signal: startup.signal });
        alertRequest = check.datedAlerts === true ? bound : null;
        if (check.bindingVersion !== 1) throw Error('Node does not support the production integration contract.');
      } catch (e) {
        if (['auth_required', 'workspace_suspended'].includes(e.code)) {
          await requireAccount(e, { note });
          return;
        }
        showRecovery(ERROR_RESOLUTION);
        return;
      }
      let checking = false;
      async function verifySession() {
        if (document.hidden || checking || !session) return;
        checking = true;
        try {
          await bound('next/session-check');
        } catch (e) {
          if (session) invalidate(t('连接或会话失效，请重新载入。'));
        } finally {
          checking = false;
        }
      }
      scope.listen(document, 'visibilitychange', verifySession);
      const sessionTimer = setInterval(verifySession, 30000);
      scope.add(() => clearInterval(sessionTimer));
    } else if (resolution.mode === 'static' || resolution.mode === 'mirror') {
      session = resolution.mode === 'mirror' ? { mode: 'mirror', role: 'viewer' } : { mode: 'static' };
    } else {
      session = null;
      showRecovery(resolution);
      return;
    }
    applyResolution(resolution);
    status(locale === 'en' ? 'Loading airports and routes…' : '正在加载机场和航线…');
    const data = await references;
    if (data.error || startup.signal.aborted) return showRecovery(ERROR_RESOLUTION);
    const [rows, w, index, retired] = data;
    if (!session || scope.signal.aborted) throw Error('Session changed during startup.');
    airportNames = index.airports || [];
    airports = new Map(rows.map((x) => [x[0], x]));
    for (const item of retired) {
      const row = item.row || item;
      if (!airports.has(row[0])) airports.set(row[0], row);
    }
    world = w;
    const validate = (s) => restore(s, airports);
    let store, boundary;
    if (resolution.mode === 'static') {
      store = new StateStore(localStorage, 'aerion.v1', validate);
      staticStore = store;
      staticBoundary = new ArchiveWriteBoundary({
        store,
        capabilities: resolution.capabilities,
        allowRecovery: true,
      });
      boundary = staticBoundary;
    } else if (resolution.mode === 'mirror') {
      store = {
        load: async () => restore(mirror.state, airports),
        saveLocked: async () => {
          throw Error('Read-only cached archive.');
        },
      };
      boundary = new ArchiveWriteBoundary({ store, capabilities: resolution.capabilities });
    } else {
      store = new ServerStore(validate, { binding, initialSignal: startup.signal });
      boundary = new ArchiveWriteBoundary({
        store,
        capabilities: resolution.capabilities,
        binding,
        sessionProvider: () => session,
        onBindingLost: () => invalidate(t('连接或会话失效，请重新载入。')),
      });
    }
    const remember = (state) => {
      if (session?.mode === 'local-single-user') writeMirror(session, state);
      return state;
    };
    archive = new ArchiveController({
      repository: {
        files: capabilities.attachments && session.mode !== 'static' ? {
          binding, role: session.mode === 'local-single-user' ? 'local' : session.role,
          uploadBound: session.uploadMaxBytes,
        } : null,
        device: resolution.mode === 'static' ? {
          referenced(ids) {
            const raw = store.storage.getItem(store.key);
            if (!raw) return false;
            const staged = new Set(ids);
            return (JSON.parse(raw).artifacts || []).some(a => staged.has(a.id));
          },
        } : undefined,
        load: async () => remember((await boundary.load()) || blank()),
        saveLocked: async (state) => remember(await boundary.saveLocked(state)),
      },
      domain: createDomain(airports, index),
      canWrite: () => !!session && capabilities.edits === true,
      canRestore: () => resolution.mode === 'static' && session?.mode === 'static' && boundary === staticBoundary,
      onChange: onArchiveChange,
    });
    research = new ResearchController(bound, () => canResearch());
    researchPlan = new ResearchPlan({ controller: research, airports, canWrite: () => canResearch() });
    translateShell();
    try {
      status(locale === 'en' ? 'Opening your archive…' : '正在打开飞行档案…');
      await archive.load();
      if (getRoute().action === 'add' && (writable() || session.mode === 'mirror') && !archive.preview)
        flightEditor();
      if (sharing && getRoute().name === 'capture') {
        if (writable() && sharedText && !captureText && !archive.preview) {
          captureText = sharedText;
          render();
          note = locale === 'en' ? 'Shared text received. Review before saving.' : '已接收分享文字，请先复核，尚未写入档案。';
        } else note = locale === 'en' ? 'Share not imported. Check access and paste again.' : '未导入分享，请检查权限并重新粘贴。';
      }
    } catch (e) {
      if (resolution.mode === 'static') {
        let hasPrevious = false;
        try {
          hasPrevious = localStorage.getItem('aerion.v1.previous') !== null;
        } catch {}
        showRecovery(
          resolveArchiveMode({ health, serverFlag, online, mirror, storageError: true, hasPrevious }),
          boundary,
        );
        return;
      }
      if (resolution.mode === 'mirror') {
        showRecovery(Object.freeze({ ...resolution, mode: 'mirror-empty', source: 'none', reason: 'single-user-no-mirror' }));
        return;
      }
      if (['auth_required', 'workspace_suspended'].includes(e.code)) {
        await requireAccount(e, { note });
        return;
      }
      showRecovery(ERROR_RESOLUTION);
      return;
    }
    // Give subsequent hash navigation an unambiguous, reloadable URL.
    if (!atNext) history.replaceState(history.state ?? null, '', './next.html' + location.search + location.hash);
    connectedStatus();
    endBoot();
    // A callback that came back with a session open, such as a linked account
    // or a cancelled link, is said once on the shell's own status line.
    if (note) status(note);
  } catch (e) {
    if (['auth_required', 'workspace_suspended'].includes(e.code)) {
      await requireAccount(e, { note });
      return;
    }
    invalidate(e.message);
    // A boot that threw has answered, with the reason on the status line; the
    // watchdog is for a boot that never answers at all.
    endBoot();
  } finally {
    clearTimeout(slow);
    clearTimeout(optionalDeadline);
    cancel.remove();
    stop();
  }
}
scope.listen(window, 'hashchange', () => {
  if (accountGateOpen) return;
  const route = getRoute();
  if (archive?.state && document.body.dataset.route === 'hangar' && route.name === 'hangar') {
    if (route.detail) inspect(route.detail);
    else dismissSheet();
    return;
  }
  render();
  window.scrollTo(0, 0);
});
scope.listen(window, 'aerion-auth-required', (e) => invalidate(e.detail?.message || t('会话失效。')));
window.addEventListener('pagehide', () => {
  question = '';
  clearCaptureDraft();
  disposeSelection();
  session = null;
  dismissSheet();
  archive?.invalidate();
  if (researchPlan) researchPlan.reset();
  else research?.invalidate();
  stopFlightAlerts();
  pageScope.close();
  scope.close();
  view.replaceChildren();
});
window.addEventListener('pageshow', (e) => {
  if (e.persisted) location.reload();
});
$('reload').onclick = () => location.reload();
const archiveRetry = $('archive-retry');
if (archiveRetry) archiveRetry.onclick = () => location.reload();
const picker = $('language');
function translateShell() {
  document.documentElement.lang = locale;
  picker.value = preference;
  picker.setAttribute('aria-label', t('语言'));
  $('nav').setAttribute('aria-label', t('主导航'));
  view.setAttribute('aria-label', t('当前页面'));
  $('skip').textContent = t('跳到主要内容');
  picker.options[0].textContent = t('跟随浏览器');
  picker.options[1].textContent = locale === 'en' ? 'Chinese' : '中文';
  picker.options[2].textContent = locale === 'en' ? 'English' : '英语';
  for (const [i, key] of ['自动', '日间', '晨昏', '夜航'].entries())
    $('scene').options[i].textContent = t(key);
  document.querySelector('label[for=scene]').textContent = t('场景');
  document.querySelector('.identity a').textContent = t('账户');
  document.querySelector('.notice a').textContent = t('同步与设备');
  $('reload').textContent = t('重新载入');
  if (archiveResolution?.mode === 'mirror') {
    $('identity').textContent = t('只读缓存');
    $('role').textContent = t('离线只读');
    return;
  }
  if (session?.mode === 'static') {
    $('identity').textContent = t('浏览器档案');
    $('role').textContent = t('本地浏览');
    return;
  }
  $('identity').textContent = session
    ? session.member?.name || session.workspace?.name || t('本机飞行档案')
    : t('未连接');
  $('role').textContent = session ? session.role || t('本机用户') : t('工作区');
}
const refreshPreferences = preferences(scope);
let clock = () => {};
function changeLocale() {
  translateShell();
  clock();
  refreshPreferences();
  if (recoveryVisible) renderRecovery();
  else if (archive?.state) connectedStatus();
  render();
}
picker.onchange = () => {
  selectLanguage(picker.value);
  changeLocale();
};
scope.listen(window, 'languagechange', () => {
  if (preference === 'auto') {
    selectLanguage('auto');
    changeLocale();
  }
});
translateShell();
clock = environmentClock(document.body, $('clock'), $('scene'), scope);
refreshPreferences();
nav();
// Install the full offline shell after the initial view has finished loading.
start().finally(registerServiceWorker);
