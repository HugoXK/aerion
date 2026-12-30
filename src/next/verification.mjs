import { mountDatedReview } from './dated-review.mjs';
import { buildWorkbench, validateReport, attachReport, PAGE_SIZE, EXPERIENCE_LABELS } from '../verification-workbench.mjs';

import { flightKey, LIMITS } from '../schema.mjs';
import { blank, restore } from '../core.mjs';

function requireValid(condition) {
  if (!condition) throw Error('Invalid verification report');
}

// Never let a report bind an existing upload or replace evidence under a known ID.
export async function readReports(state, files, current = () => true) {
  requireValid(files.length && files.length <= 20 && files.reduce((sum, f) => sum + f.size, 0) <= 2 * 1024 * 1024);
  const flights = new Map(state.flights.map(leg => [leg.id, leg]));
  const artifacts = new Map(state.artifacts.map(a => [a.id, a]));
  const assertions = new Map(state.assertions.map(a => [a.id, a]));
  const ids = new Set(), reports = [];
  let candidate = state;
  for (const file of files) {
    const report = JSON.parse(await file.text());
    requireValid(current());
    validateReport(report);
    const id = report.subject.id, leg = flights.get(id);
    requireValid(report.subject.kind === 'leg' && leg && !ids.has(id));
    requireValid(!report.subject.key || report.subject.key === flightKey(leg));
    requireValid(!report.stated?.kind || report.stated.kind === 'leg');
    ids.add(id);
    for (const [key, field] of [['origin','from'], ['destination','to'], ['date','date'], ['id','id'],
      ['flightNumber','flightNumber'], ['marketingCarrier','marketingCarrier']]) {
      const stated = report.stated?.[key];
      if (stated && leg[field]) requireValid(stated === leg[field]);
    }
    requireValid(!report.assertions?.some(a => a.legId && a.legId !== id));
    const records = restore({ ...blank(), artifacts: report.artifacts || [], assertions: report.assertions || [] });
    for (const a of records.artifacts) {
      requireValid(!a.origin?.startsWith('leg:'));
      const old = artifacts.get(a.id);
      if (old) requireValid(['kind', 'origin', 'contentSha256', 'excerpt'].every(key => a[key] === old[key]));
      artifacts.set(a.id, a);
    }
    for (const a of records.assertions) {
      requireValid(a.subject === id);
      const old = assertions.get(a.id);
      if (old) requireValid(JSON.stringify(old) === JSON.stringify(a));
      assertions.set(a.id, a);
    }
    for (const row of [...(report.conflicts || []), ...(report.proposals || []), ...Object.values(report.dimensions || {})]) {
      requireValid(row && typeof row === 'object' && !Array.isArray(row));
      if (row.evidenceIds != null) requireValid(Array.isArray(row.evidenceIds));
      if (row.sources != null) requireValid(Array.isArray(row.sources));
      for (const key of ['basis', 'reason', 'field', 'to']) {
        if (row[key] != null) requireValid(typeof row[key] === 'string');
      }
    }
    report.artifacts = records.artifacts;
    report.assertions = records.assertions;
    candidate = attachReport(candidate, report);
    reports.push(report);
  }
  requireValid(candidate.artifacts.length <= LIMITS.artifacts && candidate.assertions.length <= LIMITS.assertions);
  return reports;
}

const eligible = item => !['abstained', 'rejected'].includes(item.report?.outcome) && item.field !== 'experience' && item.report && item.evidenceKind &&
  !['mixed', 'unknown'].includes(item.evidenceKind) && item.suggested && item.suggested !== item.current &&
  !item.report.conflicts?.some(c => c.field === item.field);

export function compatible(items) {
  return items.length > 1 && items.length <= PAGE_SIZE && items.every(item => eligible(item) &&
    item.field === items[0].field && item.evidenceKind === items[0].evidenceKind);
}

// Files stay in this Capture visit. Only explicit decisions attach evidence.
export function mountVerification(host, { archive, edit, say, status, visit, request, flightEditor, downloadText }) {
  const state = archive.state, epoch = archive.epoch;
  const active = () => visit.active && host.isConnected && archive.epoch === epoch && !archive.busy;
  const labels = {
    registration: say('飞机注册号', 'Aircraft registration'),
    missing_date: say('缺少日期', 'Missing dates'), unknown_type: say('机型待核实', 'Aircraft to check'),
    codeshare_conflict: say('承运航司待核实', 'Operating carrier to check'),
    unconfirmed_experience: say('乘坐经历待确认', 'Passenger confirmation'),
  };
  function el(tag, value) {
    const node = document.createElement(tag);
    if (value != null) node.textContent = value;
    return node;
  }
  function button(label, run) {
    const node = el('button', label);
    node.type = 'button';
    node.onclick = run;
    return node;
  }
  if (edit && flightEditor && state.flights.length) mountDatedReview(host, {
    archive, state, epoch, active, request, say, status, button, el, flightEditor, downloadText,
  });
  const info = el('p');
  info.setAttribute('role', 'status');
  const file = el('input');
  file.type = 'file';
  file.accept = '.json,application/json';
  file.multiple = true;
  file.setAttribute('aria-label', say('选择核验报告', 'Choose verification reports'));
  const filters = el('select');
  filters.setAttribute('aria-label', say('核验分类', 'Review category'));
  filters.add(new Option(say('全部待核实航段', 'All review items'), ''));
  for (const [key, label] of Object.entries(labels)) filters.add(new Option(label, key));
  filters.value = visit.kind;
  const list = el('div');
  const overview = el('div');
  const search = el('input');
  search.type = 'search';
  search.placeholder = say('按航班号、机场或日期查找', 'Flight number, airport or date');
  search.setAttribute('aria-label', search.placeholder);
  search.value = visit.search || '';
  search.oninput = () => { visit.page = 0; visit.search = search.value; draw(); };
  const clear = button(say('清除报告', 'Clear reports'), () => {
    generation++;
    visit.reports = [];
    visit.decided = new Set();
    visit.page = 0;
    refresh();
  });
  host.append(el('p', say('可直接核实档案，也可选择本地 JSON 报告（最多 20 份，合计 2 MiB）。请核对来源。采纳、修正或拒绝时会保存关联证据。',
    'Review flights directly or load up to 20 local JSON reports, 2 MiB total. Check the sources. Decisions, including rejections, save related evidence.')),
    file, clear, overview, filters, search, info, list);
  let generation = 0, queue;
  function showReports() {
    overview.replaceChildren();
    const names = new Map([
      ['flight_exists', say('航班信息', 'Flight identity')],
      ['flight_operated', say('航班执行', 'Operation')],
      ['traveller_flew', say('乘坐经历', 'Passenger experience')],
      ['actual_type', say('实际机型', 'Aircraft type')],
      ['registration', say('注册号', 'Registration')],
      ['operating_carrier', say('实际承运航司', 'Operating carrier')],
    ]);
    for (const report of visit.reports) {
      const leg = state.flights.find(f => f.id === report.subject.id);
      if (!leg) continue;
      const details = el('details');
      details.className = 'workspace-item';
      details.append(el('summary', [leg.date, leg.flightNumber, leg.from + ' → ' + leg.to,
        say('报告详情', 'Report details')].filter(Boolean).join(' · ')));
      for (const [key, label] of names) {
        const dim = report.dimensions?.[key];
        const value = key === 'traveller_flew' ? say('由本人确认', 'Traveller confirmation only')
          : dim?.state === 'conflict' ? say('来源有冲突', 'Sources disagree')
          : dim?.state === 'verified' && dim.value ? String(dim.value) : say('待核实', 'Unknown');
        details.append(el('p', label + ' · ' + value));
      }
      for (const c of (report.conflicts || []).slice(0, 20)) {
        if (c.reason) details.append(el('p', c.reason));
      }
      overview.append(details);
    }
  }
  function refresh() {
    queue = buildWorkbench(state, visit.reports, { registration: true });
    showReports();
    draw();
  }
  file.onchange = async () => {
    const files = [...file.files];
    file.value = '';
    const current = ++generation;
    if (!files.length) return;
    try {
      const reports = await readReports(state, files, () => active() && current === generation);
      if (!active() || current !== generation) return;
      const next = buildWorkbench(state, reports, { registration: true });
      if (next.reportErrors.length) throw Error();
      queue = next;
      visit.reports = reports;
      showReports();
      visit.decided = new Set();
      visit.page = 0;
      filters.value = visit.kind = search.value = visit.search = '';
      draw();
    } catch {
      if (current === generation && active()) info.textContent = say(
        '未载入新报告。请检查大小、格式和航段信息，每个航段限一份。原有列表已保留。',
        'New reports were not loaded. Check size, format and flight identity. Use one report per flight. The previous list is unchanged.');
    }
  };
  async function decide(action, items, value) {
    if (!active() || !edit || archive.preview) return;
    if (items.some(item => !queue.items.includes(item))) return;
    const passenger = items.some(item => item.field === 'experience');
    const question = passenger && action === 'accept'
      ? say('确认你本人乘坐了这个航班？', 'Confirm that you personally travelled on this flight?')
      : say('保存这次核验决定及关联证据？涉及 ' + items.length + ' 项。', 'Save this decision and linked evidence for ' + items.length + ' items?');
    if (!confirm(question)) return;
    try {
      const decided = visit.decided ??= new Set();
      for (const item of items) decided.add(item.id);
      const result = await archive.verify(action, items, value, epoch);
      if (!visit.active) return;
      const message = result.outcome === 'conflicted' ? say('记录已变化，请在提案中核对冲突。', 'Flight changed. Review conflicts in proposals.')
        : result.duplicate ? say('此决定已记录。', 'Already recorded.') : say('核验决定已保存。', 'Decision saved.');
      status(message);
    } catch {
      for (const item of items) visit.decided?.delete(item.id);
      if (visit.active) status(say('未能确认保存，请检查内容或刷新档案。', 'Save not confirmed. Check the value or refresh the archive.'), true);
    }
  }
  function card(item) {
    const row = el('article');
    const { leg } = item;
    const heading = [leg.date, leg.flightNumber, leg.from + ' → ' + leg.to].filter(Boolean).join(' · ');
    row.className = 'workspace-item';
    row.append(el('h3', heading), el('strong', labels[item.kind]));
    const show = value => !value ? say('未知', 'Unknown')
      : item.field === 'experience' ? say(EXPERIENCE_LABELS[value], value.replaceAll('_', ' ')) : value;
    row.append(el('p', say('当前', 'Current') + ' · ' + show(item.current)));
    if (item.field !== 'experience' && item.suggested) row.append(el('p', say('建议', 'Suggested') + ' · ' + item.suggested));
    if (item.field === 'operatingCarrier' && leg.marketingCarrier)
      row.append(el('p', say('票面航司', 'Marketing carrier') + ' · ' + leg.marketingCarrier));
    if (item.field === 'experience') row.append(el('p', say('航班执行记录无法证明你实际乘坐。', 'Operating records cannot establish that you were on board.')));
    else if (item.report && (item.reason || item.basis)) row.append(el('p', item.reason || item.basis));
    if (item.report?.dimensions?.flight_operated) {
      const operated = item.report.dimensions.flight_operated;
      row.append(el('p', say('航班执行证据', 'Flight operation evidence') + ' · ' +
        (operated.basis || say('待核实', 'Unverified'))));
    }
    for (const conflict of item.report?.conflicts || []) {
      if (conflict.field !== item.field) continue;
      for (const src of (conflict.sources || []).slice(0, 20)) {
        const origin = queue.artifacts.get(src?.evidenceId)?.origin;
        if (src?.value) row.append(el('p', (origin || say('来源记录', 'Source')) + ' · ' + src.value));
      }
    }
    for (const source of item.evidence) {
      const evidence = el('details');
      evidence.append(el('summary', source.origin || say('查看来源', 'View source')),
        el('p', source.excerpt || say('没有可用摘录', 'No excerpt available')), el('small', source.receivedAt));
      row.append(evidence);
    }
    if (!edit) return row;
    if (item.suggested && item.suggested !== item.current &&
        (item.field === 'experience' || (item.evidence.length && !['abstained', 'rejected'].includes(item.report?.outcome)))) {
      const label = item.field === 'experience' ? say('确认本人乘坐', 'Confirm I travelled') : say('采纳建议', 'Accept suggestion');
      row.append(button(label, () => decide('accept', [item])));
    }
    if (item.field !== 'experience') {
      const input = el('input');
      input.type = item.field === 'date' ? 'date' : 'text';
      input.setAttribute('aria-label', labels[item.kind] + ' · ' + heading);
      input.maxLength = item.field === 'operatingCarrier' ? 3 : 12;
      input.placeholder = say('填写核实值', 'Enter checked value');
      row.append(input, button(say('保存修正', 'Save correction'), () => {
        const value = input.value.trim().toUpperCase();
        const valid = item.field === 'date' ? !!value : item.field === 'operatingCarrier'
          ? /^[A-Z0-9]{2,3}$/.test(value) : /^[A-Z0-9-]{2,12}$/.test(value);
        if (!valid) { input.focus(); info.textContent = say('请核对修正值。', 'Check your correction.'); return; }
        decide('edit', [item], value);
      }));
    }
    if (item.report && item.suggested && item.suggested !== item.current && item.field !== 'experience') row.append(button(say('拒绝建议', 'Reject suggestion'), () => decide('reject', [item])));
    return row;
  }
  function draw() {
    clear.hidden = !visit.reports.length;
    const term = search.value.trim().toUpperCase();
    const items = queue.items.filter(item => {
      if (visit.decided?.has(item.id)) return false;
      if (visit.kind && item.kind !== visit.kind) return false;
      if (item.field === 'experience' && ['confirmed_by_traveller', 'evidenced'].includes(item.current)) return false;
      const { date, from, to, flightNumber } = item.leg;
      return !term || [date, from, to, flightNumber].join(' ').toUpperCase().includes(term);
    });
    if (visit.reports.length) items.sort((a, b) => Number(!!b.report) - Number(!!a.report));
    const pages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
    visit.page = Math.min(visit.page, pages - 1);
    const start = visit.page * PAGE_SIZE;
    const shown = items.slice(start, start + PAGE_SIZE);
    info.textContent = say('报告 ' + queue.reports + ' 份 · 待核实 ' + items.length + ' 项',
      queue.reports + ' reports · ' + items.length + ' items to review');
    list.replaceChildren(...shown.map(card));
    if (!shown.length) list.append(el('p', term || visit.kind ? say('没有符合条件的项目。', 'No matching items.')
      : say('当前没有需要核实的项目。', 'No items need review.')));
    if (edit && compatible(shown)) {
      list.append(button(say('采纳本页建议', 'Accept this page'), () => decide('bulkAccept', shown)));
      list.append(button(say('拒绝本页建议', 'Reject this page'), () => decide('bulkReject', shown)));
    }
    if (pages > 1) {
      const go = step => { visit.page += step; draw(); filters.focus(); };
      const prev = button(say('上一页', 'Previous'), () => go(-1));
      const next = button(say('下一页', 'Next'), () => go(1));
      prev.disabled = !visit.page;
      next.disabled = visit.page + 1 >= pages;
      list.append(prev, el('span', (visit.page + 1) + ' / ' + pages), next);
    }
  }
  filters.onchange = () => { visit.page = 0; visit.kind = filters.value; draw(); };
  refresh();
}

export function showSources(host, state, say) {
  const fields = new Map([
    ['actual_type', say('实际机型', 'Actual aircraft type')],
    ['registration', say('注册号', 'Registration')],
    ['operating_carrier', say('实际承运航司', 'Operating carrier')],
    ['traveller_flew', say('乘坐经历', 'Passenger experience')],
    ['flight_exists', say('航班信息', 'Flight identity')],
    ['flight_operated', say('航班执行情况', 'Flight operation')],
  ]);
  const flights = new Map(state.flights.map(f => [f.id, f]));
  const sources = new Map(state.artifacts.map(a => [a.id, a]));
  for (const entry of state.assertions.slice(-20).reverse()) {
    const leg = flights.get(entry.subject);
    const row = document.createElement('details');
    row.className = 'workspace-item';
    const title = document.createElement('summary');
    title.textContent = [leg?.date, leg?.flightNumber, fields.get(entry.field) || entry.field, entry.value].filter(Boolean).join(' · ');
    row.append(title);
    const verdict = document.createElement('p');
    verdict.textContent = entry.verdict === 'source_verified' ? say('报告标注为已核实', 'Marked verified by the report')
      : entry.verdict === 'conflicted' ? say('来源有冲突', 'Sources disagree') : say('待核实', 'Unverified');
    row.append(verdict);
    for (const id of entry.evidenceIds) {
      const a = sources.get(id);
      const evidence = document.createElement('p');
      evidence.textContent = [a?.origin || entry.source?.ref || say('未记录来源', 'Source unavailable'),
        a?.excerpt, entry.retrievedAt || a?.receivedAt].filter(Boolean).join(' · ');
      row.append(evidence);
    }
    host.append(row);
  }
}
