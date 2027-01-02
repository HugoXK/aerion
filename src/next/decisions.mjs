// Read-only presentation of the node's report. Comparing two options never
// selects either airport or creates a job.
import { AVAILABILITY_LEVELS, AVAILABILITY_VERSION, EXPLORATION_ONLY_LEVEL, validateAgentResult } from '../agent-result.mjs';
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
  observed: ['观测记录', 'Observed'], scheduled: ['计划', 'Scheduled'],
  announced: ['已公布', 'Announced'], high: ['高', 'High'], medium: ['中', 'Medium'], low: ['低', 'Low'],
  observed_target_departures: ['历史目标起飞次数', 'Historical matching departures'],
  current_schedule: ['当前班表', 'Current schedule'],
  // Route evidence levels of a candidate's availability assessment (issue #229).
  published_schedule: ['已发布班表，在有效期内', 'Published schedule, valid for the date'],
  historical_observation: ['历史观测到该航线', 'Route observed historically'],
  unknown_or_conflicting: ['服务情况不明或相互冲突', 'Service unknown or conflicting'],
  geographic_candidate: ['仅探索 · 没有航线证据', 'Exploration only · no route evidence'],
};
// What the evidence says about the pair; shown as the reason a suggestion is exploration only.
const evidenceWords = {
  scheduled: ['班表覆盖所请求的日期', 'The schedule covers the requested date'],
  observed_in_window: ['观测窗口内见过客运航段', 'Passenger segments were observed in the window'],
  operation_without_passenger_service: ['只见非客运运营', 'Only non-passenger operation was observed'],
  conflicting: ['有效证据相互冲突', 'Valid evidence disagrees'],
  scheduled_not_operated: ['有效班表显示所请求的日期不运营', 'A valid schedule shows no operation on the requested date'],
  no_operation_observed: ['出发地在观测覆盖内，窗口内未见该航段', 'The origin is covered and no segment was observed in the window'],
  not_covered: ['本次研究没有支持该航段对的观测', 'No observation of this pair supports a route for this research'],
  no_evidence: ['未能读取观测数据', 'No observation dataset could be read'],
};
const label = key => Object.hasOwn(words, key) ? say(...words[key]) : key;
// Route evidence (issue #229).  Candidates are grouped by the level of their
// availability assessment, strongest first; a report written before the
// assessment existed keeps one group without a heading.
const understood = c => c.availability?.version === AVAILABILITY_VERSION;

export function evidenceGroups(candidates) {
  const groups = new Map([...AVAILABILITY_LEVELS, null].map(level => [level, []]));
  for (const c of candidates) {
    // Another version of the field is not understood: no grouping, no labels.
    const level = understood(c) && AVAILABILITY_LEVELS.includes(c.availability.level) ? c.availability.level : null;
    groups.get(level).push(c);
  }
  return [...groups].filter(([, members]) => members.length);
}

const evidenceReason = c => {
  const a = c.availability;
  if (!understood(c)) return null;
  const parts = [];
  if (evidenceWords[a.evidence]) parts.push(say(...evidenceWords[a.evidence]));
  if (a.sameCityAsOrigin?.status === 'unknown') {
    parts.push(say('与出发地是否同城：未知（机场登记表没有城市或都市圈关系）',
      'Same city as the origin: unknown (the airport registry holds no city or metro relation)'));
  }
  return parts.join(' · ') || null;
};

const printable = v => typeof v === 'string' && v.trim() ? v :
  typeof v === 'boolean' ? (v ? say('是', 'Yes') : say('否', 'No')) : Number.isFinite(v) ? formatNumber(v, locale) : label('unknown');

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
const nonEmpty = value => (typeof value === 'string' && value.trim() ? value : '');
const isText = value => typeof value === 'string' && value.trim().length > 0;
const valueKey = value => {
  try { return JSON.stringify(value); } catch { return String(value); }
};
function safeSource(claim) {
  const source = claim?.source && typeof claim.source === 'object' ? claim.source : {};
  return {
    kind: nonEmpty(source.kind),
    id: nonEmpty(source.id),
    url: nonEmpty(source.url),
    datasetId: nonEmpty(source.datasetId),
    datasetVersion: nonEmpty(source.datasetVersion),
    contentSha256: nonEmpty(source.contentSha256) || nonEmpty(claim?.contentSha256),
  };
}
function safeSpan(claim) {
  const span = claim?.span;
  if (!span || typeof span !== 'object') return null;
  if (!Number.isInteger(span.start) || !Number.isInteger(span.end) || span.end <= span.start) return null;
  if (!isText(span.quote)) return null;
  return { start: span.start, end: span.end, quote: span.quote };
}
function rawConflictGroup(claim) {
  if (claim?.conflict && typeof claim.conflict === 'object' && isText(claim.conflict.group)) return claim.conflict.group;
  return isText(claim?.conflictGroup) ? claim.conflictGroup : '';
}
// A source_verified verdict may use verified wording only with the evidence the
// ADR requires: dataset id + version + digest, or a user-supplied URL with time.
export function hasVerificationEvidence(claim) {
  const source = safeSource(claim);
  if (source.kind === 'user_supplied') return !!source.url && !!nonEmpty(claim?.retrievedAt);
  const datasetId = source.datasetId || (source.kind === 'open_dataset' ? source.id : '');
  return !!datasetId && !!source.datasetVersion && !!source.contentSha256;
}
export function isVerifiedClaim(claim) {
  return claim?.verdict === 'source_verified' && claim?.verification?.status === 'verified' && hasVerificationEvidence(claim);
}
function verificationLabel(claim) {
  if (isVerifiedClaim(claim)) return say('已核验', 'Verified');
  if (claim?.verdict === 'source_verified') return say('核验依据不完整', 'Verification evidence incomplete');
  const status = claim?.verification?.status;
  if (status === 'verified') return say('存储数据支持', 'Stored rows support');
  if (status === 'unsupported') return say('无支持来源', 'No supporting source');
  if (status === 'stale') return label('stale');
  if (status === 'conflicted') return label('conflicted');
  if (status === 'unknown') return label('unknown');
  return printable(status);
}
function claimSemanticsValue(claim) {
  if (['observed', 'scheduled', 'announced', 'inferred', 'historical', 'unknown'].includes(claim?.semantics)) return claim.semantics;
  if (claim?.verdict === 'historical') return 'historical';
  if (claim?.verdict === 'inferred') return 'inferred';
  if (claim?.predicate === 'current_schedule') return 'scheduled';
  if (typeof claim?.predicate === 'string' && /announce/i.test(claim.predicate)) return 'announced';
  return ['user_confirmed', 'source_verified'].includes(claim?.verdict) ? 'observed' : 'unknown';
}
// Conflicts are visible by explicit conflict group, or by same subject and
// predicate with different values. No winner is hidden.
export function claimConflicts(claims = []) {
  const result = [];
  const explicit = new Map();
  const remaining = [];
  for (const claim of Array.isArray(claims) ? claims : []) {
    const group = rawConflictGroup(claim);
    if (group) {
      if (!explicit.has(group)) explicit.set(group, []);
      explicit.get(group).push(claim);
    } else remaining.push(claim);
  }
  for (const [group, list] of explicit) {
    if (list.length > 1 || list.some(claim => claim.verdict === 'conflicted')) {
      result.push({ group, note: list.map(claim => nonEmpty(claim.conflict?.note)).find(Boolean) || '', claims: list });
    }
  }
  const buckets = new Map();
  for (const claim of remaining) {
    if (!claim?.subject || !isText(claim.predicate)) continue;
    const key = [claim.subject.kind, claim.subject.id, claim.predicate].join('|');
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(claim);
  }
  for (const [key, list] of buckets) {
    const values = new Set(list.map(claim => valueKey(claim.value)));
    const conflicted = list.some(claim => claim.verdict === 'conflicted');
    if ((list.length > 1 && values.size > 1) || conflicted) {
      result.push({ group: key, note: list.map(claim => nonEmpty(claim.conflict?.note)).find(Boolean) || '', claims: list });
    }
  }
  return result;
}
export function claimModel(claim, allClaims = []) {
  if (!claim || typeof claim !== 'object') return null;
  const source = safeSource(claim);
  const conflictGroups = claimConflicts(allClaims).filter(group => group.claims.includes(claim));
  const group = conflictGroups[0];
  const conflict = group ? {
    group: group.group,
    note: group.note,
    others: group.claims.filter(other => other !== claim).map(other => ({
      id: other.id,
      verdict: other.verdict,
      verdictLabel: label(other.verdict),
      value: printable(other.value),
      sourceId: safeSource(other).id,
      span: safeSpan(other),
    })),
  } : null;
  return {
    id: claim.id,
    verdict: claim.verdict,
    verdictLabel: label(claim.verdict),
    semantics: claimSemanticsValue(claim),
    semanticsLabel: label(claimSemanticsValue(claim)),
    subjectKind: nonEmpty(claim.subject?.kind),
    subjectId: nonEmpty(claim.subject?.id),
    predicate: nonEmpty(claim.predicate),
    value: printable(claim.value),
    source,
    sourceIdentity: [source.kind, source.id].filter(Boolean).join(' · '),
    retrievedAt: nonEmpty(claim.retrievedAt),
    observedAt: nonEmpty(claim.observedAt),
    validFrom: nonEmpty(claim.validFrom),
    validTo: nonEmpty(claim.validTo),
    staleAfter: nonEmpty(claim.staleAfter),
    confidence: nonEmpty(claim.confidence),
    confidenceLabel: nonEmpty(claim.confidence) ? label(claim.confidence) : '',
    verification: {
      status: nonEmpty(claim.verification?.status),
      supported: claim.verification?.supported === true,
      reason: nonEmpty(claim.verification?.reason),
      verified: isVerifiedClaim(claim),
      label: verificationLabel(claim),
    },
    span: safeSpan(claim),
    conflict,
  };
}
function factRow(fact, { inspectedFactId = '', onInspect = null, candidateCode = '' } = {}) {
  const box = node('article', undefined, 'decision-fact');
  box.dataset.verdict = fact.verdict;
  box.append(node('strong', [fact.subject.id, label(fact.predicate), printable(fact.value)].join(' · ')),
    node('p', [label(fact.verdict), say('数据集 ', 'Dataset ') + printable(fact.source?.id)].join(' · ')));
  for (const [name, value] of [
    [say('观测期起', 'From'), fact.validFrom], [say('观测期止', 'To'), fact.validTo],
    [say('观测时间', 'Observed'), fact.observedAt], [say('检索时间', 'Retrieved'), fact.retrievedAt && Number.isFinite(Date.parse(fact.retrievedAt)) ? formatDateTime(fact.retrievedAt, locale) : fact.retrievedAt],
    [say('核验说明', 'Check notes'), explanation(fact.verification)],
  ]) if (typeof value === 'string' && value) box.append(node('small', name + ' · ' + value));
  if (typeof onInspect === 'function') {
    const inspect = node('button', say('查看证据', 'Inspect evidence'), 'fact-inspect');
    inspect.type = 'button';
    inspect.dataset.factId = fact.id;
    if (candidateCode) inspect.dataset.candidateCode = candidateCode;
    if (inspectedFactId === fact.id) inspect.setAttribute('aria-current', 'true');
    inspect.setAttribute('aria-label', say('打开证据检查器：', 'Open claim inspector: ') + fact.id);
    inspect.onclick = () => onInspect(fact.id, candidateCode);
    box.append(inspect);
  }
  return box;
}
function emptyView() {
  const view = node('section', undefined, 'decision-empty');
  view.dataset.view = 'empty';
  view.append(node('h4', say('暂无线索证据', 'No linked evidence')),
    node('p', say('报告中没有可核验的证据声明；未知字段保持未知。', 'This report has no verifiable evidence claims. Missing facts stay unknown.'), 'muted'));
  return view;
}
function staleView(claims, allClaims) {
  const view = node('section', undefined, 'decision-stale');
  view.dataset.view = 'stale';
  view.append(node('h4', say('过期的证据', 'Stale evidence')),
    node('p', say('过期证据仅用于追溯，不能支持当前事实。', 'Stale evidence is shown for provenance only and cannot support a current fact.'), 'muted'));
  for (const claim of claims) {
    const model = claimModel(claim, allClaims);
    const row = node('article', undefined, 'decision-stale-claim');
    row.dataset.claimId = model.id;
    row.append(node('strong', [model.subjectKind, model.subjectId, model.predicate, model.value].filter(Boolean).join(' · ')),
      node('small', [model.verdictLabel, model.verification.label,
        model.staleAfter ? say('过期时间 ', 'Stale after ') + model.staleAfter : ''].filter(Boolean).join(' · ')));
    if (model.span) row.append(node('blockquote', model.span.quote, 'claim-quote'));
    view.append(row);
  }
  return view;
}
function conflictView(groups, allClaims) {
  const view = node('section', undefined, 'decision-conflict');
  view.dataset.view = 'conflict';
  view.append(node('h4', say('来源冲突', 'Conflicting sources')),
    node('p', say('以下来源对同一事实给出不同值；系统不选择隐藏的胜者。', 'Sources disagree on the same fact; no hidden winner is chosen.'), 'muted'));
  for (const group of groups) {
    const item = node('article', undefined, 'decision-conflict-group');
    item.dataset.conflictGroup = group.group;
    item.append(node('strong', [group.group, group.note].filter(Boolean).join(' · ')));
    for (const claim of group.claims) {
      const model = claimModel(claim, allClaims);
      const row = node('article', undefined, 'decision-conflict-claim');
      row.dataset.claimId = model.id;
      row.append(node('strong', [model.verdictLabel, model.semanticsLabel, model.value].filter(Boolean).join(' · ')));
      if (model.sourceIdentity) row.append(node('small', model.sourceIdentity));
      if (model.span) row.append(node('blockquote', model.span.quote, 'claim-quote'));
      item.append(row);
    }
    view.append(item);
  }
  return view;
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

// Blocker explanation (#230), read-only. Everything shown is stated by the
// node in the explanation of one candidate: the constraint that keeps the
// option out, the one change it proposes, the stored reason, and the other
// required constraints that are not met, in the order the node lists them.
// That order is not a priority and is never presented as one. Nothing is
// recomputed, reordered or converted here, and the control has no handler:
// opening and closing it is a request to no one (D3).
const withUnit = (value, unit) => {
  if (value == null || (Array.isArray(value) && !value.length)) return label('unknown');
  return (Array.isArray(value) ? value.map(printable).join(', ') : printable(value)) + (unit ? ' ' + unit : '');
};
// MissionSpec v1 has no miles-valued constraint and no miles-valued maxKm, so
// the distance constraint and the maxKm field are stated in km. The unit is
// named and never converted.
const UNIT_BY_NAME = { distance: 'km', maxKm: 'km' };
function renderBlockerExplanation(e, c) {
  if (!e || typeof e !== 'object') return null;
  const { blocker, verification, conflict } = e;
  if (!blocker && !verification && !conflict) return null;
  // A proposal is three fields together; the node's validator guarantees it.
  const adjustment = blocker?.adjustment && e.proposedBrief && e.changed ? blocker.adjustment : null;
  const control = disclosure(say('该候选为什么不可选定', 'Why this option cannot be selected'));
  control.className = 'decision-option-explanation';
  if (blocker) {
    const unit = adjustment?.unit || UNIT_BY_NAME[blocker.kind];
    control.append(node('p', label(blocker.kind) + say('：', ': ') + withUnit(blocker.value, unit)));
    if (adjustment) {
      control.append(node('p', say('建议的改动：', 'Proposed change: ')
        + printable(adjustment.from) + ' ' + adjustment.unit + ' → ' + printable(adjustment.to) + ' ' + adjustment.unit));
    }
    control.append(node('p', say('依据：', 'Basis: ') + explanation(blocker, c)));
  }
  if (verification) {
    control.append(node('p', say(label(verification.kind) + '仍缺证明：', 'Missing proof for ' + label(verification.kind) + ': ')
      + explanation(verification, c)));
  }
  if (conflict) {
    const unit = UNIT_BY_NAME[conflict.field];
    control.append(node('p', say('研究条件与保存的任务不一致，因此不建议改动。条件：', 'The brief and the stored mission disagree, so no change is proposed. Brief: ')
      + withUnit(conflict.briefValue, unit)
      + say('；保存的任务：', '; stored mission: ') + withUnit(conflict.missionValue, unit)));
  }
  const remaining = Array.isArray(e.remainingBlockers) ? e.remainingBlockers : [];
  const count = Number.isInteger(e.remainingCount) ? e.remainingCount : remaining.length;
  if (!remaining.length) {
    control.append(node('p', say('没有其他未满足的必要条件。', 'No other required constraint is unmet.')));
  } else {
    control.append(node('p', count === 1 ? say('另有 1 项必要条件未满足：', 'One more required constraint is not met:')
      : say('另有 ' + count + ' 项必要条件未满足：', count + ' more required constraints are not met:')));
    // As received: an unordered list, no rank, no sorting.
    const list = node('ul', undefined, 'decision-option-remaining');
    for (const item of remaining) list.append(node('li', label(item.kind) + ' · ' + label(item.status)));
    control.append(list);
  }
  return control;
}

export function renderDecision(job, { inspectedFactId = '', onInspect = null, onCandidateAction = null, canWrite = false } = {}) {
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
    // The abstention path: when nothing is selectable the view says so and
    // offers the recorded next safe step instead of an empty list (issue
    // #210, absorbed from #209's deferral).
    const selectableCandidates = candidates.filter(c => c.selectable === true);
    root.append(node('h3', say('方案比较', 'Compare options')),
      node('p', candidates.length ? say(eligible + ' / ' + candidates.length + ' 个方案符合研究条件',
        eligible + ' of ' + candidates.length + ' options meet the research criteria')
        : say('暂无候选，请调整研究条件。', 'No options. Try changing the constraints.')),
      node('p', say('以下是候选机场。距离按大圆计算，实际航线、班表、余票和价格仍需核实。', 'These are airport pairs. Check service, schedules, seats and fares before planning a flight.'), 'muted'));
    if (candidates.length && !selectableCandidates.length) {
      root.append(node('p', say('当前没有可确定的候选：以下方案均未满足必要条件或证据不足。', 'No candidate can be selected yet: every option below fails a required condition or lacks evidence.'), 'decision-abstain'));
      const suggested = (job.result?.agentResult?.suggestedActions || []).filter(a => a && a.id && a.label);
      if (suggested.length) {
        const next = node('ul', undefined, 'decision-next-steps');
        for (const action of suggested) next.append(node('li', action.label));
        root.append(node('p', say('下一步', 'Next safe steps')), next);
      }
    }
    const staleClaims = model.claims.filter(c => c.verdict === 'stale' || c.verification?.status === 'stale');
    const conflicts = claimConflicts(model.claims);
    if (!model.claims.length) root.append(emptyView());
    if (staleClaims.length) root.append(staleView(staleClaims, model.claims));
    if (conflicts.length) root.append(conflictView(conflicts, model.claims));
    renderComparison(root, candidates);
    // Exploration-only suggestions stay visible by default, grouped and
    // labelled; the filter hides them for this view and can be undone.
    const groups = evidenceGroups(candidates);
    const exploration = groups.find(([level]) => level === EXPLORATION_ONLY_LEVEL)?.[1] || [];
    const section = node('div', undefined, 'decision-exploration');
    if (exploration.length) {
      const filter = node('button', say('隐藏仅探索建议', 'Hide exploration-only suggestions'), 'secondary');
      const note = node('span', '', 'muted');
      const count = exploration.length;
      filter.type = 'button';
      filter.setAttribute('aria-pressed', 'false');
      filter.onclick = () => {
        const hidden = section.hidden !== true;
        section.hidden = hidden;
        filter.textContent = hidden ? say('显示 ' + count + ' 个仅探索建议', 'Show ' + count + ' exploration-only suggestions')
          : say('隐藏仅探索建议', 'Hide exploration-only suggestions');
        filter.setAttribute('aria-pressed', String(hidden));
        note.textContent = hidden ? say('已隐藏 ' + count + ' 个仅探索建议：没有航线证据，不能当作直飞。',
          count + ' exploration-only suggestions are hidden: they have no route evidence and are not direct flights.') : '';
      };
      const bar = node('p', undefined, 'decision-filter');
      bar.append(filter, note);
      root.append(bar);
    }
    const referenced = new Set();
    for (const [level, members] of groups) {
      if (level !== null) root.append(node('h4', label(level) + ' · ' + members.length));
      for (const c of members) {
        const status = understood(c) ? label(c.availability.level)
          : c.qualification === 'eligible' && !c.observed?.segments
            ? say('仅匹配条件，航线待核实', 'Criteria match, service unconfirmed') : label(c.qualification);
        const card = disclosure(c.origin + ' / ' + c.code + ' · ' + c.name + ' · ' + status);
        card.className = 'decision-option';
        if (inspectedFactId && c.facts.some(f => f.id === inspectedFactId)) card.open = true;
        const reason = evidenceReason(c);
        if (reason) card.append(node('p', reason, 'decision-option-evidence'));
        for (const check of c.constraints) {
          card.append(node('p', [label(check.kind), check.hard ? say('必要', 'Required') : say('偏好', 'Preference'),
            label(check.status), explanation(check, c)].filter(Boolean).join(' · ')));
        }
        for (const fact of c.facts) {
          referenced.add(fact.id);
          card.append(factRow(fact, { inspectedFactId, onInspect, candidateCode: c.code }));
        }
        if (!c.facts.length) card.append(node('p', say('暂无关联证据', 'No linked evidence'), 'decision-option-empty'));
        // Candidate selection (issue #210, absorbed from #209): eligible
        // candidates carry a real select control reachable by click and by
        // keyboard; ineligible ones stay visible with their reason and carry
        // no control at all — never a disabled button. Selection requires the
        // server state (ready/selected) via the caller's action callback.
        const selectable = c.selectable === true && ['ready', 'selected'].includes(job.status);
        if (typeof onCandidateAction === 'function') {
          if (selectable) {
            const row = node('div', undefined, 'decision-option-action');
            const act = node('button', job.selected === c.code
              ? say('已选定', 'Selected') : say('选择候选', 'Select option'), 'primary');
            act.type = 'button';
            if (job.selected === c.code) {
              act.disabled = true;
            } else {
              // The callback receives exactly the select payload the allowlist
              // accepts: one airport code from this report's candidates.
              act.onclick = () => onCandidateAction({ airport: c.code });
              // Keyboard path: the button is a native control in tab order, so
              // Enter and Space reach it without extra handlers.
              act.setAttribute('aria-label', say('选择候选 ', 'Select option ') + c.code);
            }
            row.append(act);
            card.append(row);
          } else if (c.selectable !== true) {
            card.append(node('p', say('该候选暂不可选定：', 'This option cannot be selected: ')
              + (c.qualification === 'needs_verification'
                ? say('存在未知硬约束，补齐证据后才能选定。', 'a required constraint is unknown; supply the evidence first.')
                : say('硬约束不满足。', 'a required constraint is not met.')), 'decision-option-blocked'));
          }
        }
        // The node's explanation is shown to every reader of the report,
        // a viewer included (issue #230). It is read-only, so it does not
        // depend on the action callback.
        if (c.selectable !== true) {
          const control = renderBlockerExplanation(c.explanation, c);
          if (control) card.append(control);
        }
        (level === EXPLORATION_ONLY_LEVEL ? section : root).append(card);
      }
    }
    if (exploration.length) root.append(section);
    for (const fact of model.claims) if (!referenced.has(fact.id)) root.append(factRow(fact, { inspectedFactId, onInspect }));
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

// Inspector surface for one fact. It returns a DOM section; the caller owns
// history and focus. Only allow-listed fields are rendered and diagnostics stay
// inside a closed disclosure.
export function renderClaimInspector(job, { factId, onClose = () => {} } = {}) {
  const result = job?.result?.agentResult;
  const claims = Array.isArray(result?.claims) ? result.claims : [];
  const claim = claims.find(item => item.id === factId);
  if (!claim) return null;
  const model = claimModel(claim, claims);
  const root = node('section', undefined, 'claim-inspector');
  root.dataset.factId = factId;
  root.setAttribute('aria-labelledby', 'claim-inspector-title');
  const heading = node('h3', say('证据检查器', 'Claim inspector'), 'claim-inspector-heading');
  heading.id = 'claim-inspector-title';
  heading.tabIndex = -1;
  const back = node('button', say('返回证据列表', 'Back to evidence'), 'claim-inspector-back');
  back.type = 'button';
  back.onclick = () => onClose();
  const header = node('div', undefined, 'claim-inspector-header');
  header.append(heading, back);
  root.append(header);
  const dl = node('dl', undefined, 'claim-inspector-fields');
  const addRow = (name, value) => {
    if (value === undefined || value === null || value === '') return;
    dl.append(node('dt', name), node('dd', String(value)));
  };
  addRow(say('断言', 'Claim'), [model.subjectKind, model.subjectId, model.predicate, model.value].filter(Boolean).join(' · '));
  addRow(say('结论', 'Verdict'), model.verdictLabel);
  addRow(say('语义', 'Semantics'), model.semanticsLabel);
  addRow(say('来源类型', 'Source kind'), model.source.kind || label('unknown'));
  addRow(say('来源标识', 'Source id'), model.source.id || label('unknown'));
  if (model.source.datasetId && model.source.datasetId !== model.source.id) addRow(say('数据集', 'Dataset'), model.source.datasetId);
  if (model.source.datasetVersion) addRow(say('数据集版本', 'Dataset version'), model.source.datasetVersion);
  if (model.source.contentSha256) addRow(say('内容摘要', 'Content digest'), model.source.contentSha256);
  if (model.source.url) addRow(say('来源地址', 'Source URL'), model.source.url);
  addRow(say('观测时间', 'Observation time'), model.observedAt || label('unknown'));
  addRow(say('有效时段', 'Valid period'), model.validFrom || model.validTo
    ? [model.validFrom || label('unknown'), model.validTo || label('unknown')].join(' – ')
    : label('unknown'));
  if (model.retrievedAt) addRow(say('检索时间', 'Retrieved'), model.retrievedAt);
  if (model.staleAfter) addRow(say('过期时间', 'Stale after'), model.staleAfter);
  if (model.confidenceLabel) addRow(say('置信度', 'Confidence'), model.confidenceLabel);
  addRow(say('核验', 'Verification'), model.verification.label);
  if (model.verification.reason) addRow(say('核验说明', 'Verification reason'), model.verification.reason);
  root.append(dl);
  if (model.span) {
    const block = node('section', undefined, 'claim-span');
    block.append(node('h4', say('原文片段', 'Supporting span')),
      node('blockquote', model.span.quote, 'claim-quote'),
      node('small', say('字符范围 ', 'Offsets ') + model.span.start + '–' + model.span.end));
    root.append(block);
  }
  if (model.conflict) {
    const conflict = node('section', undefined, 'claim-conflict');
    conflict.append(node('h4', say('来源冲突', 'Conflict')),
      node('p', [model.conflict.group, model.conflict.note].filter(Boolean).join(' · ')));
    for (const other of model.conflict.others) {
      const row = node('article', undefined, 'claim-conflict-other');
      row.append(node('strong', [other.id, other.verdictLabel, other.value].filter(Boolean).join(' · ')));
      if (other.sourceId) row.append(node('small', other.sourceId));
      if (other.span) row.append(node('blockquote', other.span.quote, 'claim-quote'));
      conflict.append(row);
    }
    root.append(conflict);
  }
  const details = node('details', undefined, 'claim-diagnostics');
  const summary = node('summary', say('安全诊断', 'Safe diagnostics'));
  const diag = node('dl', undefined, 'claim-diagnostics-fields');
  const diagRow = (name, value) => {
    if (value === undefined || value === null || value === '') return;
    diag.append(node('dt', name), node('dd', String(value)));
  };
  diagRow('claim.id', model.id);
  diagRow('claim.subject.kind', model.subjectKind);
  diagRow('claim.subject.id', model.subjectId);
  diagRow('claim.predicate', model.predicate);
  diagRow('claim.verdict', model.verdict);
  diagRow('claim.semantics', model.semantics);
  if (model.confidence) diagRow('claim.confidence', model.confidence);
  diagRow('source.kind', model.source.kind);
  diagRow('source.id', model.source.id);
  if (model.source.datasetId) diagRow('source.datasetId', model.source.datasetId);
  if (model.source.datasetVersion) diagRow('source.datasetVersion', model.source.datasetVersion);
  if (model.source.contentSha256) diagRow('source.contentSha256', model.source.contentSha256);
  if (model.span) { diagRow('span.start', model.span.start); diagRow('span.end', model.span.end); }
  diagRow('verification.verified', String(model.verification.verified));
  diagRow('verification.label', model.verification.label);
  if (model.conflict) diagRow('conflict.group', model.conflict.group);
  details.append(summary, diag);
  root.append(details);
  return { root, heading, back };
}
