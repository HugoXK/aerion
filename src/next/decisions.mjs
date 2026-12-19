// Read-only presentation of the node's report. Comparing two options never
// selects either airport or creates a job.
import { validateAgentResult } from '../agent-result.mjs';
import { formatNumber, formatDateTime } from '../i18n.mjs';
import { locale } from './messages.mjs';

const say = (zh, en) => locale === 'en' ? en : zh;
const words = {
  eligible: ['符合研究条件', 'Meets research criteria'],
  needs_verification: ['待核实', 'Check required'],
  ineligible: ['不符合条件', 'Does not qualify'],
  satisfied: ['满足', 'Met'], violated: ['不满足', 'Not met'], unknown: ['未知', 'Unknown'],
  origin: ['出发地', 'Origin'], destination: ['目的地', 'Destination'],
  distance: ['距离', 'Distance'], aircraft: ['机型', 'Aircraft'], airline: ['航司', 'Airline'],
  date: ['日期', 'Date'], budget: ['预算', 'Budget'],
  cabin: ['客舱', 'Cabin'], historical: ['历史观测', 'Historical'],
  inferred: ['推断', 'Inferred'], conflicted: ['来源冲突', 'Conflicting sources'],
  stale: ['已过期', 'Out of date'], unsupported: ['缺少依据', 'Unsupported'],
  user_confirmed: ['用户确认', 'User confirmed'], source_verified: ['来源记录', 'Source record'],
  observed_target_departures: ['历史目标起飞次数', 'Historical matching departures'],
  current_schedule: ['当前班表', 'Current schedule'],
};
const label = key => Object.hasOwn(words, key) ? say(...words[key]) : key;
const printable = v => typeof v === 'string' && v.trim() ? v :
  Number.isFinite(v) ? formatNumber(v, locale) : label('unknown');

export function decisionModel(result) {
  if (!result || !Object.hasOwn(result, 'agentResult')) return { state: 'legacy' };
  try {
    const report = validateAgentResult(result.agentResult);
    const claims = new Map(report.claims.map(c => [c.id, c]));
    if (claims.size !== report.claims.length) return { state: 'invalid' };
    const candidates = report.candidates.map(candidate => {
      if (new Set(candidate.constraints.map(k => k.id)).size !== candidate.constraints.length)
        throw Error('Duplicate constraint');
      const facts = candidate.claims.map(ref => claims.get(ref.id));
      if (facts.some(f => !f)) throw Error('Unresolved claim');
      const verdict = candidate.verdict.verdict;
      if (verdict === 'eligible' && candidate.constraints.some(c => c.hard && c.status !== 'satisfied'))
        throw Error('Contradictory verdict');
      return { ...candidate, facts, qualification: verdict };
    });
    return { state: 'ready', candidates, questions: report.unresolvedQuestions, claims: report.claims };
  } catch {
    return { state: 'invalid' };
  }
}

// Missing evidence and different time windows must survive the difference filter.
export function comparableRows(candidates) {
  const rows = [
    [label('current_schedule'), candidates.map(c => {
      const fact = c.facts.find(f => f.predicate === 'current_schedule');
      return fact && fact.value != null ? label(fact.verdict) : label('unknown');
    })],
    [say('研究结论', 'Assessment'), candidates.map(c => label(c.qualification))],
    [say('大圆距离', 'Great-circle distance'), candidates.map(c => printable(c.km) + ' km')],
  ];
  const ids = new Set(candidates.flatMap(c => c.constraints.map(k => k.id)));
  for (const id of ids) {
    const checks = candidates.map(c => c.constraints.find(k => k.id === id));
    const kind = checks.find(Boolean).kind;
    rows.push([label(kind) + say('要求', ' criterion'), checks.map(k => k ? label(k.status) : say('未评估', 'Not assessed'))]);
  }
  rows.push([say('观测月份', 'Observation months'), candidates.map(c =>
    Array.isArray(c.observed?.months) && c.observed.months.length
      ? c.observed.months.map(printable).join(', ') : label('unknown'))]);
  return rows.map(([name, values]) => ({ name, values, differs: new Set(values).size > 1 }));
}

function node(tag, text, cls) {
  const item = document.createElement(tag);
  if (text !== undefined) item.textContent = text;
  if (cls) item.className = cls;
  return item;
}
function disclosure(title) {
  const item = node('details');
  item.append(node('summary', title));
  return item;
}
function explanation(check, c) {
  if (locale === 'en') return typeof check.reason === 'string' ? check.reason : '';
  const translations = {
    'no current schedule source is loaded': '尚未接入当前班表数据',
    'no stored evidence can decide this constraint': '现有资料不足以判断',
    'the observation pack has no cabin product data': '观测记录不含客舱产品信息',
    'no fare data is available': '缺少票价数据',
    'no current schedule dataset covers this date window': '缺少该时段的班表',
    'the target aircraft appears in the observed window': '观测期内曾出现目标机型',
    'the target airline appears in the observed window': '观测期内曾出现目标航司',
    'historical absence of the target aircraft does not prove future operation': '历史记录无法确定未来执飞机型',
    'historical absence of the target airline does not prove future operation': '历史记录无法确定未来承运航司',
  };
  if (c && check.kind === 'origin') return c.origin;
  if (c && check.kind === 'destination') return c.code;
  if (c && check.kind === 'distance') return printable(c.km) + ' km';
  return Object.hasOwn(translations, check.reason) ? translations[check.reason] :
    typeof check.reason === 'string' ? check.reason : '';
}
function factRow(fact) {
  const box = node('article', undefined, 'decision-fact');
  box.append(node('strong', [fact.subject.id, label(fact.predicate), printable(fact.value)].join(' · ')),
    node('p', [label(fact.verdict), say('数据集 ', 'Dataset ') + printable(fact.source?.id)].join(' · ')));
  for (const [name, value] of [
    [say('观测期起', 'From'), fact.validFrom], [say('观测期止', 'To'), fact.validTo],
    [say('观测时间', 'Observed'), fact.observedAt], [say('检索时间', 'Retrieved'), fact.retrievedAt && Number.isFinite(Date.parse(fact.retrievedAt)) ? formatDateTime(fact.retrievedAt, locale) : fact.retrievedAt],
    [say('核验说明', 'Check notes'), explanation(fact.verification)],
  ]) if (typeof value === 'string' && value) box.append(node('small', name + ' · ' + value));
  return box;
}
function renderComparison(root, candidates) {
  if (candidates.length < 2) return;
  const section = node('section', undefined, 'decision-compare');
  const selectors = [0, 1].map(index => {
    const control = node('select');
    control.setAttribute('aria-label', say('比较方案 ', 'Compare option ') + (index+1));
    for (const [i, c] of candidates.entries()) control.add(new Option(c.origin + ' / ' + c.code, String(i)));
    control.selectedIndex = index;
    section.append(control);
    return control;
  });
  const toggle = node('button', say('只看差异', 'Differences only'));
  toggle.type = 'button';
  toggle.setAttribute('aria-pressed','false');
  const table = node('table');
  function update() {
    const pair = selectors.map(s => candidates[s.selectedIndex]);
    for (const [i, select] of selectors.entries())
      for (const option of select.options) option.disabled = option.index === selectors[1-i].selectedIndex;
    table.setAttribute('aria-label', say('候选机场比较', 'Airport comparison'));
    const head = table.createTHead();
    const row = head.insertRow();
    for (const text of [say('条件', 'Criteria'), ...pair.map(c => c.origin + ' / ' + c.code)]) {
      const cell = node('th', text);
      cell.scope = 'col';
      row.append(cell);
    }
    const body = table.createTBody();
    for (const {name, values, differs} of comparableRows(pair)) {
      if (!differs && toggle.getAttribute('aria-pressed') === 'true') continue;
      const tr = body.insertRow();
      const key = node('th', name);
      key.scope = 'row';
      tr.append(key, ...values.map(value => node('td', value)));
    }
    if (!body.rows.length) {
      const cell = body.insertRow().insertCell();
      cell.colSpan = 3;
      cell.textContent = say('所列条件相同', 'No differences in the listed criteria');
    }
  }
  const redraw = () => { table.replaceChildren(); update(); };
  for (const select of selectors) select.onchange = redraw;
  toggle.onclick = () => {
    toggle.setAttribute('aria-pressed', String(toggle.getAttribute('aria-pressed') !== 'true'));
    redraw();
  };
  section.append(toggle, table);
  root.append(section);
  update();
}

export function renderDecision(job) {
  const root = node('section', undefined, 'decision');
  const model = decisionModel(job.result);
  root.dataset.state = model.state;
  if (job.result && model.state !== 'ready') {
    root.append(node('p', model.state === 'invalid'
      ? say('结果校验失败，无法比较。请重新研究。', 'Invalid report. Run a new study before comparing.')
      : say('旧版报告缺少结构化判定，请重新研究。', 'This older report requires a new study for comparison.')));
  }
  if (model.state === 'ready') {
    const {candidates, questions} = model;
    const eligible = candidates.filter(c => c.qualification === 'eligible').length;
    root.append(node('h3', say('方案比较', 'Compare options')),
      node('p', candidates.length ? say(eligible + ' / ' + candidates.length + ' 个方案符合研究条件',
        eligible + ' of ' + candidates.length + ' options meet the research criteria')
        : say('暂无候选，请调整研究条件。', 'No options. Try changing the constraints.')),
      node('p', say('以下是候选机场。距离按大圆计算，实际航线、班表、余票和价格仍需核实。', 'These are airport pairs. Check service, schedules, seats and fares before planning a flight.'), 'muted'));
    renderComparison(root, candidates);
    const referenced = new Set();
    for (const c of candidates) {
      const status = c.qualification === 'eligible' && !c.observed?.segments
        ? say('仅匹配条件，航线待核实', 'Criteria match, service unconfirmed') : label(c.qualification);
      const card = disclosure(c.origin + ' / ' + c.code + ' · ' + c.name + ' · ' + status);
      card.className = 'decision-option';
      for (const check of c.constraints) {
        card.append(node('p', [label(check.kind), check.hard ? say('必要', 'Required') : say('偏好', 'Preference'),
          label(check.status), explanation(check, c)].filter(Boolean).join(' · ')));
      }
      for (const fact of c.facts) {
        referenced.add(fact.id);
        card.append(factRow(fact));
      }
      if (!c.facts.length) card.append(node('p', say('暂无关联证据', 'No linked evidence')));
      root.append(card);
    }
    for (const fact of model.claims) if (!referenced.has(fact.id)) root.append(factRow(fact));
    if (questions.length) {
      const pending = disclosure(say('仍需核实', 'Still to check') + ' · ' + questions.length);
      for (const q of questions) pending.append(node('p', q.question));
      root.append(pending);
    }
  }
  if (Array.isArray(job.evidence) && job.evidence.length) {
    const notes = disclosure(say('用户提供的资料', 'User-provided evidence'));
    for (const e of job.evidence) notes.append(node('p', [e?.claim,e?.url,e?.observed].map(printable).join(' · ')));
    root.append(notes);
  }
  return root;
}
