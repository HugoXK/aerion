import {catalogueAirlines, catalogueState, loadCatalogue} from '../domain/catalogue.mjs';
import {libraryAddresses, libraryByCode, libraryLabel, libraryState, loadLibrary, searchLibrary} from '../domain/library.mjs';
// ⌘K / Ctrl+K command palette.
//
// It searches what the product can name honestly: the airport catalogue
// (IATA, English name) plus the CC0 Wikidata name index (ICAO, Chinese and
// English names), the curated airline and aircraft taxonomy, flight numbers and
// the user's own flights. It never invents an entity. A code that no local
// catalogue knows is shown as a reference row with its source and without an
// action; a carrier or type that appears in the user's own flights but is not
// in the taxonomy offers exactly one honest action — start a research task.
// The passenger library is searched too: its rows are addressed by Wikidata id,
// so a shared code opens every candidate's own page and never picks one.
import { types, carriers } from '../discovery.mjs';
import { FLIGHT_STATUS_LABELS, WORLDS, worldHref } from './worlds.mjs';
import { byId } from './dom.mjs';

const MAX_RESULTS = 24;
const KIND_ORDER = ['flight', 'airport', 'airline', 'aircraft', 'library', 'command'];
const KIND_LABEL = { flight: '我的飞行', airport: '机场', airline: '航司', aircraft: '机型', library: '客运库', command: '前往' };
const node = (tag, text, cls) => {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (cls) element.className = cls;
  return element;
};

const ownFlights = () => window.aerionState?.()?.flights || [];

function buildCorpus() {
  const airports = new Map();
  for (const row of window.aerionAirports?.values() || []) {
    const code = row[0], name = String(row[1] || '');
    airports.set(code, { code, name, icao: '', zh: '', en: name, haystack: (code + ' ' + name).toLowerCase(), action: 'detail' });
  }
  const airlines = new Map(Object.entries(carriers).map(([code, name]) => [code, {
    code, name, haystack: (code + ' ' + name).toLowerCase(), action: 'detail'
  }]));
  const aircraft = new Map(Object.entries(types).map(([code, [manufacturer, family, name]]) => [code, {
    code, name, meta: manufacturer + ' / ' + family, haystack: (code + ' ' + name + ' ' + manufacturer + ' ' + family).toLowerCase(), action: 'detail'
  }]));
  const flights = ownFlights().map(flight => ({
    id: flight.id,
    date: flight.date || '',
    from: flight.from || '',
    to: flight.to || '',
    number: flight.flightNumber || '',
    status: flight.status || 'unknown',
    aircraft: flight.aircraftActual || '',
    carrier: flight.operatingCarrier || flight.marketingCarrier || '',
    haystack: [flight.flightNumber, flight.from, flight.to, flight.date].filter(Boolean).join(' ').toLowerCase()
  }));
  // Codes the user's own archive contains but no catalogue knows. They are
  // stated as such; nothing is guessed about the company or the type.
  const usedCarriers = new Set(ownFlights().flatMap(flight => [flight.operatingCarrier, flight.marketingCarrier].filter(Boolean)));
  for (const code of usedCarriers) {
    if (!airlines.has(code)) airlines.set(code, { code, name: '', haystack: code.toLowerCase(), action: 'explore', note: '你的档案中出现 · 航司目录未收录' });
  }
  for (const flight of flights) {
    if (flight.aircraft && !aircraft.has(flight.aircraft)) {
      aircraft.set(flight.aircraft, { code: flight.aircraft, name: '', haystack: flight.aircraft.toLowerCase(), action: 'explore', note: '你的档案中出现 · 机型目录未收录' });
    }
  }
  return { airports, airlines, aircraft, flights, reference: [] };
}

function score(code, haystack, query) {
  const upper = String(code || '').toUpperCase(), needle = query.toUpperCase();
  if (upper && upper === needle) return 100;
  if (upper && upper.startsWith(needle)) return 80;
  const index = haystack.indexOf(query);
  if (index === 0) return 60;
  return index > 0 ? 40 : 0;
}

export function createPalette() {
  const dialog = byId('command-palette');
  const trigger = byId('palette-open');
  const input = byId('palette-input');
  const list = byId('palette-results');
  const status = byId('palette-status');
  if (!dialog || !input || !list || !status) return null;

  let corpus = null;
  let indexState = 'idle';
  let rendered = [];

  const close = () => {
    if (typeof dialog.close === 'function' && dialog.open) dialog.close();
    else dialog.removeAttribute('open');
    // `close` is fired as a queued task, so waiting for it leaves a moment in
    // which the focus still sits in the closed dialog. Return the focus to the
    // trigger here as well; the listener below stays as the safety net for a
    // close that did not go through this function.
    trigger?.focus();
  };
  const isOpen = () => dialog.open;

  async function loadIndex() {
    if (indexState !== 'idle') return;
    indexState = 'loading';
    try {
      const response = await fetch('data/search-index.json');
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const data = await response.json();
      for (const [iata, icao, zh, en, flag] of data.airports || []) {
        const row = corpus.airports.get(iata);
        if (flag === 1) {
          corpus.reference.push({ code: iata, icao, zh, en, note: 'IATA 代码重复 · 仅名称与代码' });
        } else if (row) {
          row.icao = icao;
          row.zh = zh;
          row.en = en;
          row.haystack = [iata, icao, zh, en, row.name].join(' ').toLowerCase();
        } else {
          corpus.reference.push({ code: iata, icao, zh, en, note: '仅提供名称与代码' });
        }
      }
      indexState = 'ready';
    } catch {
      indexState = 'unavailable';
    }
    render();
  }

  function collect(query) {
    const hits = [];
    const push = (kind, value, points) => {
      if (points > 0) hits.push({ kind, value, points });
    };
    for (const flight of corpus.flights) {
      const number = flight.number.toUpperCase(), needle = query.toUpperCase();
      const points = number && number === needle ? 100
        : number && number.startsWith(needle) ? 80
        : flight.from.toUpperCase() === needle || flight.to.toUpperCase() === needle ? 70
        : score('', flight.haystack, query);
      push('flight', flight, points);
    }
    for (const row of corpus.airports.values()) push('airport', row, score(row.code, row.haystack, query));
    for (const row of corpus.reference) push('airport', row, score(row.code, [row.icao, row.zh, row.en].join(' ').toLowerCase(), query));
    for (const row of corpus.airlines.values()) push('airline', row, score(row.code, row.haystack, query));
    for (const row of corpus.aircraft.values()) push('aircraft', row, score(row.code, row.haystack, query));
    // The library is searched, not indexed. A row the product's own catalogues
    // already show under its addressing code is not repeated here.
    if (libraryState().state === 'ready') {
      for (const kind of ['airline', 'aircraft']) {
        const exact = libraryByCode(kind, query);
        const known = corpus[kind === 'airline' ? 'airlines' : 'aircraft'];
        for (const row of searchLibrary(kind, query, 4)) {
          if (libraryAddresses(kind, row).some(code => known.has(code.toUpperCase()))) continue;
          const meta = kind === 'airline' ? [...row.iata, ...row.icao].join(' · ') : row.designator || row.designators.join('、') || '无代号';
          push('library', { kind, id: row.id, name: libraryLabel(row), meta, action: 'library', href: '#/detail/' + kind + '/' + row.id }, exact.includes(row) ? 75 : 35);
        }
      }
    }
    hits.sort((a, b) => b.points - a.points || KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
    return hits;
  }

  function commands() {
    return [...WORLDS.map(world => ({ kind: 'command', title: world.label, meta: world.labelEn + ' · ' + worldHref(world), href: worldHref(world) })),
      { kind: 'command', title: '记录一段飞行', meta: '打开档案的新增表单 · #/add', href: '#/add' }];
  }

  function go(href) {
    location.hash = href;
  }

  function openDetail(kind, code) {
    go('#/detail/' + kind + '/' + encodeURIComponent(code));
  }

  function openExplore(kind, code) {
    go('#/explore');
    const form = byId('research-form');
    if (!form) return;
    const field = kind === 'airline' ? 'targetAirline' : 'targetVariant';
    if (form.elements[field]) form.elements[field].value = code;
    if (form.elements.title && !form.elements.title.value) form.elements.title.value = '研究 ' + code + ' 的可体验航段';
  }

  function openFlight(flight) {
    const text = flight.number || (flight.from + ' ' + flight.to);
    const apply = () => {
      const search = byId('search');
      if (!search) return;
      search.value = text;
      search.dispatchEvent(new Event('input', { bubbles: true }));
      search.focus();
    };
    if (location.hash === '#/logbook') apply();
    else {
      window.addEventListener('hashchange', apply, { once: true });
      go('#/logbook');
    }
  }

  function activate(entry) {
    close();
    if (entry.kind === 'command') go(entry.href);
    else if (entry.kind === 'flight') openFlight(entry.value);
    else if (entry.value.action === 'library') go(entry.value.href);
    else if (entry.value.action === 'detail') openDetail(entry.kind, entry.value.code);
    else if (entry.value.action === 'explore') openExplore(entry.kind, entry.value.code);
  }

  function describe(entry) {
    const row = entry.value;
    if (entry.kind === 'flight') {
      const meta = [row.number, row.date, FLIGHT_STATUS_LABELS[row.status] || FLIGHT_STATUS_LABELS.unknown, row.carrier, row.aircraft].filter(Boolean).join(' · ');
      return { title: row.from + ' → ' + row.to, meta, note: '' };
    }
    if (entry.kind === 'command' || entry.kind === 'library') return { title: row.name || row.title, meta: row.meta, note: '' };
    if (entry.kind === 'airport') {
      const title = row.zh || row.name || row.en;
      const meta = [row.code, row.icao, row.zh ? row.en : ''].filter(Boolean).join(' · ');
      return { title, meta, note: row.note || '' };
    }
    if (entry.kind === 'airline') return { title: row.name || row.code, meta: row.name ? row.code : '未收录名称', note: row.note || '' };
    return { title: row.name || row.code, meta: row.name ? [row.code, row.meta].join(' · ') : '未收录名称', note: row.note || '' };
  }

  function render() {
    if (!corpus) return;
    const query = input.value.trim().toLowerCase();
    const list_ = [];
    let truncated = false;
    if (!query) {
      list_.push(...commands().map(entry => ({ ...entry, value: entry })));
    } else {
      const hits = collect(query);
      truncated = hits.length > MAX_RESULTS;
      for (const hit of hits.slice(0, MAX_RESULTS)) list_.push({ ...hit, ...describe(hit) });
    }
    rendered = list_;
    list.replaceChildren(...rendered.map((entry, index) => {
      const item = node('li', undefined, 'palette-row');
      item.dataset.kind = entry.kind;
      const kind = node('span', KIND_LABEL[entry.kind] + (entry.note ? ' · 仅检索' : ''), 'palette-kind');
      const body = node('span', undefined, 'palette-body');
      body.append(node('span', entry.title, 'palette-title'), node('span', [entry.meta, entry.note].filter(Boolean).join(' · '), 'palette-meta'));
      const actionable = entry.kind === 'command' || entry.kind === 'flight' || entry.value?.action;
      if (actionable) {
        const hit = node('button', undefined, 'palette-hit');
        hit.type = 'button';
        hit.dataset.index = String(index);
        hit.append(body, kind);
        hit.addEventListener('click', () => activate(rendered[index]));
        item.append(hit);
      } else {
        item.classList.add('is-reference');
        item.append(body, kind);
      }
      return item;
    }));
    const suffix = indexState === 'unavailable' ? ' · 中文机场名索引不可用' : '';
    if (!query) status.textContent = '输入代码、名称或航班号开始搜索；也可以直接前往一个世界。' + suffix;
    else if (!rendered.length) status.textContent = '没有匹配项。Aerion 不会推断未收录的条目。' + suffix;
    else status.textContent = '找到 ' + (truncated ? '超过 ' + MAX_RESULTS : rendered.length) + ' 条结果' + (truncated ? '，仅显示前 ' + MAX_RESULTS + ' 条' : '') + '。' + suffix;
  }

  function open() {
    if (!corpus) corpus = buildCorpus();
    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) dialog.showModal();
    } else dialog.setAttribute('open', '');
    input.value = '';
    render();
    loadIndex();
    const addAirlines = () => {
      for(const {code,name,icao} of catalogueAirlines()){
        corpus.airlines.set(code,{code,name,haystack:[code,name,icao].filter(Boolean).join(' ').toLowerCase(),action:'detail'});
      }
      if(dialog.open)render();
    };
    if(catalogueState().state==='ready')addAirlines();
    else loadCatalogue().then(addAirlines,()=>{});
    if(libraryState().state==='idle')loadLibrary().then(()=>{if(dialog.open)render()},()=>{});
    input.focus();
  }

  const focusHit = delta => {
    const hits = [...list.querySelectorAll('button')];
    if (!hits.length) return;
    const current = hits.indexOf(document.activeElement);
    const next = current < 0 ? 0 : Math.min(Math.max(current + delta, 0), hits.length - 1);
    hits[next].focus();
  };

  input.addEventListener('input', render);
  // A search field consumes the first Escape to clear itself, so the palette
  // would need two presses to close. The footer promises one: Escape closes
  // the palette wherever the focus is inside it.
  dialog.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    close();
  });
  input.addEventListener('keydown', event => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      focusHit(1);
    } else if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      const first = rendered.find(entry => entry.kind === 'command' || entry.kind === 'flight' || entry.value?.action);
      if (first) activate(first);
    }
  });
  list.addEventListener('keydown', event => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      focusHit(1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (document.activeElement === list.querySelector('button')) input.focus();
      else focusHit(-1);
    }
  });
  byId('palette-close')?.addEventListener('click', close);
  trigger?.addEventListener('click', open);
  document.addEventListener('keydown', event => {
    if (!(event.metaKey || event.ctrlKey) || event.altKey || event.key.toLowerCase() !== 'k') return;
    event.preventDefault();
    if (isOpen()) close();
    else open();
  });
  dialog.addEventListener('close', () => trigger?.focus());

  const shortcut = /Mac|iPhone|iPad/i.test(navigator.userAgentData?.platform || navigator.platform || '') ? '⌘K' : 'Ctrl K';
  const label = trigger?.querySelector('kbd');
  if (label) label.textContent = shortcut;

  return { open, close };
}
