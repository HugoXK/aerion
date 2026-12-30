// The verification workbench reads persisted or supplied ADR-0027 reports and
// existing change sets. It never calls the verification engine, never performs
// network egress and never writes on load: every function here is pure and the
// only writes go through the archive's own proposeChangeSet / approveAndCommit
// path, with the leg revision, the evidence ids and an audit entry.
import { auditEntry } from './schema.mjs';
import { approveAndCommit, changeSetKey, proposeChangeSet, rejectChangeSet } from './changes.mjs';

export const REPORT_VERSION = 1;
export const OUTCOMES = Object.freeze(['complete', 'partial', 'unresolved', 'abstained', 'rejected']);
export const DIMENSIONS = Object.freeze([
  'flight_exists',
  'flight_operated',
  'traveller_flew',
  'operating_carrier',
  'registration',
  'actual_type'
]);
export const ARTIFACT_KINDS = Object.freeze([
  'image',
  'barcode',
  'pdf',
  'text',
  'audio',
  'email',
  'file',
  'link'
]);
export const CONFIRMED_EXPERIENCE = 'confirmed_by_traveller';
export const PAGE_SIZE = 10;

// The four groups of the room, in the order of the issue (#70). The field is
// the ledger field the traveller decides.
export const KINDS = Object.freeze([
  Object.freeze({ id: 'missing_date', field: 'date', label: '缺少日期', hint: '航段没有可确认的日期' }),
  Object.freeze({ id: 'unknown_type', field: 'aircraftActual', label: '机型未知', hint: '实际执飞机型未知或有冲突' }),
  Object.freeze({ id: 'codeshare_conflict', field: 'operatingCarrier', label: '代码共享冲突', hint: '票面航司与实际承运航司不一致或有冲突' }),
  Object.freeze({ id: 'unconfirmed_experience', field: 'experience', label: '经历未确认', hint: '还无法证明旅客本人在这段航班上' })
]);

export const FIELD_LABELS = Object.freeze({
  date: '日期',
  aircraftActual: '实际机型',
  operatingCarrier: '实际承运航司',
  experience: '乘客经历'
});

export const EXPERIENCE_LABELS = Object.freeze({
  confirmed_by_traveller: '乘客已确认',
  evidenced: '有证据表明乘客在场',
  unconfirmed: '未确认',
  disputed: '有争议'
});

export class WorkbenchError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'WorkbenchError';
    this.code = code;
  }
}

const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const present = value => value !== undefined && value !== null && String(value).trim() !== '';
const text = (value, max = 500) => (present(value) ? String(value).trim().slice(0, max) : '');
const unique = values => [...new Set(values.filter(present).map(String))];

// A supplied report is untrusted JSON. Refuse what ADR-0027 itself refuses:
// no version, no subject, duplicate artefacts, or a conclusion that cites an
// artefact the report does not carry. A report that fails never writes.
export function validateReport(report) {
  if (!isObject(report)) throw new WorkbenchError('report_invalid', '核验报告必须是一个 JSON 对象。');
  if (report.version !== REPORT_VERSION) throw new WorkbenchError('report_invalid', '核验报告不是 ADR-0027 版本 1。');
  if (!OUTCOMES.includes(report.outcome)) throw new WorkbenchError('report_invalid', '核验报告的结果不在引擎定义内。');
  const subject = report.subject;
  if (!isObject(subject) || !present(subject.id) || !['leg', 'draft'].includes(subject.kind)) {
    throw new WorkbenchError('report_invalid', '核验报告没有可识别的主体。');
  }
  if (report.artifacts !== undefined && !Array.isArray(report.artifacts)) {
    throw new WorkbenchError('report_invalid', '核验报告的 artefacts 不是数组。');
  }
  const ids = new Set();
  for (const artifact of report.artifacts || []) {
    if (!isObject(artifact) || !present(artifact.id) || !ARTIFACT_KINDS.includes(artifact.kind)) {
      throw new WorkbenchError('report_invalid', '核验报告含有无效的证据条目。');
    }
    if (ids.has(artifact.id)) throw new WorkbenchError('report_invalid', '核验报告的证据条目 ID 重复。');
    ids.add(artifact.id);
  }
  const cite = (list, where) => {
    for (const id of list || []) {
      if (!ids.has(id)) throw new WorkbenchError('report_invalid', `${where} 引用了报告里不存在的证据记录。`);
    }
  };
  for (const key of ['conflicts', 'proposals', 'assertions']) {
    if (report[key] !== undefined && !Array.isArray(report[key])) {
      throw new WorkbenchError('report_invalid', `核验报告的 ${key} 不是数组。`);
    }
  }
  for (const conflict of report.conflicts || []) cite(conflict?.evidenceIds, '冲突');
  for (const proposal of report.proposals || []) cite(proposal?.evidenceIds, '建议');
  for (const assertion of report.assertions || []) cite(assertion?.evidenceIds, '断言');
  for (const item of report.changeSet?.items || []) cite(item?.evidenceIds, '报告的变更提案');
  if (isObject(report.dimensions)) {
    for (const [name, row] of Object.entries(report.dimensions)) cite(row?.evidenceIds, `维度 ${name}`);
  }
  return true;
}

// What the archive already holds from a report: its artefacts and its
// assertions. Evidence ids in a change item must resolve against the archive's
// artefacts, so an action files these first and then proposes through the same
// path every import and agent uses. Identical artefacts already held are not
// duplicated; a different artefact under the same id is refused, exactly as
// server/verification.py's file_report refuses it.
export function attachReport(state, report) {
  validateReport(report);
  const artifacts = state.artifacts || [];
  const artifactsById = new Map(artifacts.map(artifact => [artifact.id, artifact]));
  const addedArtifacts = [];
  for (const artifact of report.artifacts || []) {
    const held = artifactsById.get(artifact.id);
    if (held) {
      if ((held.contentSha256 && artifact.contentSha256 && held.contentSha256 !== artifact.contentSha256)
        || (held.origin && artifact.origin && held.origin !== artifact.origin)) {
        throw new WorkbenchError('artifact_conflict', `档案里已有的证据 ${artifact.id} 与报告中的内容不一致。`);
      }
      continue;
    }
    addedArtifacts.push(artifact);
    artifactsById.set(artifact.id, artifact);
  }
  const assertions = state.assertions || [];
  const knownAssertions = new Set(assertions.map(assertion => assertion.id));
  const addedAssertions = [];
  for (const assertion of report.assertions || []) {
    if (isObject(assertion) && present(assertion.id) && !knownAssertions.has(assertion.id)) {
      addedAssertions.push(assertion);
      knownAssertions.add(assertion.id);
    }
  }
  if (!addedArtifacts.length && !addedAssertions.length) return state;
  return {
    ...state,
    artifacts: [...artifacts, ...addedArtifacts],
    assertions: [...assertions, ...addedAssertions]
  };
}

function artifactsIndex(state, reports) {
  const map = new Map();
  for (const artifact of state.artifacts || []) map.set(artifact.id, artifact);
  for (const report of reports) {
    for (const artifact of report.artifacts || []) if (!map.has(artifact.id)) map.set(artifact.id, artifact);
  }
  return map;
}

function evidenceIdsOf(report, sources, field) {
  const ids = [];
  const proposal = (report.proposals || []).find(item => item?.field === field && item?.writable && present(item?.to));
  if (proposal) ids.push(...(proposal.evidenceIds || []));
  const conflict = (report.conflicts || []).find(item => item?.field === field);
  if (conflict) ids.push(...(conflict.evidenceIds || []));
  const row = (report.dimensions || {})[sources];
  if (row) ids.push(...(row.evidenceIds || []));
  const filed = (report.changeSet?.items || []).find(item => item?.legId === report.subject?.id);
  if (filed) ids.push(...(filed.evidenceIds || []));
  const uniqueIds = unique(ids);
  if (uniqueIds.length) return uniqueIds.slice(0, 20);
  // The report's own artefacts are what the engine kept for this subject; they
  // are cited when a field has no narrower evidence of its own.
  return unique((report.artifacts || []).map(artifact => artifact.id)).slice(0, 20);
}

function suggestionsFor(report, field) {
  const found = [];
  const proposal = (report.proposals || []).find(item => item?.field === field && item?.writable && present(item?.to));
  if (proposal) found.push({ value: String(proposal.to), source: 'proposal', basis: proposal.reason || '' });
  const dimension = field === 'aircraftActual' ? 'actual_type' : field === 'operatingCarrier' ? 'operating_carrier' : field === 'registration' ? 'registration' : null;
  const row = dimension ? report.dimensions?.[dimension] : null;
  if (!found.length && row?.state === 'verified' && present(row.value)) {
    found.push({ value: String(row.value), source: 'dimension', basis: row.basis || '' });
  }
  const conflict = (report.conflicts || []).find(item => item?.field === field);
  if (!found.length && present(conflict?.proposed?.to)) {
    found.push({ value: String(conflict.proposed.to), source: 'conflict', basis: conflict.proposed.reason || conflict.reason || '' });
  }
  if (field === 'operatingCarrier' && !found.length && present(report.codeshare?.operatedBy)) {
    found.push({
      value: String(report.codeshare.operatedBy),
      source: 'codeshare',
      basis: report.codeshare.label?.zh || report.codeshare.label?.en || ''
    });
  }
  if (field === 'date' && !found.length && present(report.stated?.date)) {
    found.push({ value: String(report.stated.date), source: 'stated', basis: '报告记录了这个日期' });
  }
  return found;
}

function makeItem({ kind, leg, report, field, current, suggestion, evidenceIds, basis, artifacts, reason }) {
  const ids = unique(evidenceIds).slice(0, 20);
  const kinds = new Set(ids.map(id => artifacts.get(id)?.kind || 'unknown'));
  const evidenceKind = ids.length ? (kinds.size === 1 ? [...kinds][0] : 'mixed') : null;
  const evidence = ids.map(id => {
    const artifact = artifacts.get(id) || {};
    return {
      id,
      kind: artifact.kind || 'unknown',
      origin: text(artifact.origin, 500),
      excerpt: text(artifact.excerpt, 500),
      receivedAt: text(artifact.receivedAt, 40),
      contentSha256: text(artifact.contentSha256, 64)
    };
  });
  return {
    id: `${kind}:${leg.id}:${field}`,
    kind,
    field,
    label: KINDS.find(entry => entry.id === kind)?.label || kind,
    legId: leg.id,
    base: Number(leg.revision || 1),
    leg: {
      id: leg.id,
      date: leg.date || '',
      from: leg.from || '',
      to: leg.to || '',
      marketingCarrier: leg.marketingCarrier || '',
      operatingCarrier: leg.operatingCarrier || '',
      flightNumber: leg.flightNumber || '',
      aircraftActual: leg.aircraftActual || '',
      status: leg.status || 'unknown',
      experience: leg.experience || 'unconfirmed',
      revision: Number(leg.revision || 1)
    },
    current: current == null ? '' : String(current),
    suggested: suggestion ? suggestion.value : null,
    suggestionSource: suggestion ? suggestion.source : null,
    basis: text(basis || suggestion?.basis || '', 500),
    reason: text(reason || '', 500),
    evidenceIds: ids,
    evidence,
    evidenceKind,
    report: report || null,
    reportSubject: report?.subject?.id || null,
    reportOutcome: report?.outcome || null
  };
}

function bulkKindFor(items) {
  if (!items.length) return null;
  const kinds = items.map(item => item.evidenceKind);
  if (kinds.some(kind => !kind || kind === 'mixed')) return null;
  return kinds.every(kind => kind === kinds[0]) ? kinds[0] : null;
}

// Build the room's queue from the ledger and the supplied reports. A report is
// matched to a leg by its subject id; a leg without a report still appears for
// the unknowns the ledger itself shows (unknown type, differing carriers,
// unconfirmed experience, missing date). Nothing is written.
export function buildWorkbench(state, reports = [], options = {}) {
  const flights = state?.flights || [];
  const supplied = Array.isArray(reports) ? reports : [];
  const reportsByLeg = new Map();
  const errors = [];
  const valid = [];
  for (const report of supplied) {
    try {
      validateReport(report);
    } catch (error) {
      errors.push({ subject: report?.subject?.id || '', message: error.message });
      continue;
    }
    valid.push(report);
    const id = report.subject.id;
    if (!reportsByLeg.has(id)) reportsByLeg.set(id, []);
    reportsByLeg.get(id).push(report);
  }
  const artifacts = artifactsIndex(state, valid);
  const items = [];

  for (const leg of flights) {
    const legReports = reportsByLeg.get(leg.id) || [];
    const first = legReports[0] || null;

    // Missing date: the ledger cannot hold a leg without a date, but a report
    // can carry one whose stated date is unknown, and a raw record may lack it.
    const dateMissing = !present(leg.date) || legReports.some(report => report.stated && report.stated.date == null);
    if (dateMissing) {
      const suggestion = suggestionsFor(first || { stated: {} }, 'date')[0] || null;
      items.push(makeItem({
        kind: 'missing_date', leg, report: first, field: 'date',
        current: leg.date || '',
        suggestion,
        evidenceIds: first ? evidenceIdsOf(first, 'flight_exists', 'date') : [],
        basis: first ? (first.stated?.date == null ? '报告没有可确认的航班日期' : '') : '航段缺少日期',
        artifacts
      }));
    }

    // Unknown actual type: either the leg has no actual type, or a report says
    // the actual type is unknown/conflicted or carries a proposal/conflict.
    const typeReport = legReports.find(report =>
      report.proposals?.some(proposal => proposal?.field === 'aircraftActual')
      || report.conflicts?.some(conflict => conflict?.field === 'aircraftActual')
      || report.dimensions?.actual_type?.state === 'unknown'
      || report.dimensions?.actual_type?.state === 'conflict'
      || report.equipmentChange);
    if (!present(leg.aircraftActual) || typeReport) {
      const report = typeReport || first;
      const suggestion = report ? suggestionsFor(report, 'aircraftActual')[0] || null : null;
      const row = report?.dimensions?.actual_type;
      const conflict = report?.conflicts?.find(entry => entry?.field === 'aircraftActual');
      items.push(makeItem({
        kind: 'unknown_type', leg, report, field: 'aircraftActual',
        current: leg.aircraftActual || '',
        suggestion,
        evidenceIds: report ? evidenceIdsOf(report, 'actual_type', 'aircraftActual') : [],
        basis: row?.basis || conflict?.reason || suggestion?.basis || '',
        reason: conflict?.reason || '',
        artifacts
      }));
    }

    // Codeshare conflict: the ticket and the operator differ, or a report
    // carries a codeshare row or an operator conflict.
    const operatorReport = legReports.find(report =>
      report.codeshare
      || report.conflicts?.some(conflict => conflict?.field === 'operatingCarrier')
      || report.proposals?.some(proposal => proposal?.field === 'operatingCarrier')
      || report.dimensions?.operating_carrier?.state === 'conflict');
    const carriersDiffer = present(leg.marketingCarrier) && present(leg.operatingCarrier)
      && String(leg.marketingCarrier).toUpperCase() !== String(leg.operatingCarrier).toUpperCase();
    if (operatorReport || carriersDiffer) {
      const report = operatorReport || first;
      const suggestion = report ? suggestionsFor(report, 'operatingCarrier')[0] || null : null;
      const row = report?.dimensions?.operating_carrier;
      const conflict = report?.conflicts?.find(entry => entry?.field === 'operatingCarrier');
      items.push(makeItem({
        kind: 'codeshare_conflict', leg, report, field: 'operatingCarrier',
        current: leg.operatingCarrier || '',
        suggestion,
        evidenceIds: report ? evidenceIdsOf(report, 'operating_carrier', 'operatingCarrier') : [],
        basis: report?.codeshare?.label?.zh || row?.basis || conflict?.reason || suggestion?.basis || '',
        reason: conflict?.reason || '',
        artifacts
      }));
    }

    // The native report reader also reviews registration evidence. Do not
    // create an extra task for every flight whose registration is unknown.
    const registration = options.registration && legReports.find(report =>
      report.proposals?.some(p => p.field === 'registration') ||
      report.conflicts?.some(c => c.field === 'registration') ||
      ['verified', 'conflict'].includes(report.dimensions?.registration?.state));
    if (registration) {
      const suggestion = suggestionsFor(registration, 'registration')[0] || null;
      const conflict = registration.conflicts?.find(c => c.field === 'registration');
      if (conflict || suggestion?.value !== leg.registration) items.push(makeItem({
        kind: 'registration', leg, report: registration, field: 'registration',
        current: leg.registration || '', suggestion, artifacts,
        evidenceIds: evidenceIdsOf(registration, 'registration', 'registration'),
        reason: conflict?.reason, basis: registration.dimensions?.registration?.basis
      }));
    }

    // Unconfirmed experience: only the traveller can confirm they were on the
    // leg. The engine never proposes status, occurrence or experience.
    const experience = leg.experience || 'unconfirmed';
    const statusUnconfirmed = ['scheduled', 'unknown', 'cancelled'].includes(leg.status || 'unknown');
    if (!['confirmed_by_traveller', 'evidenced'].includes(experience) || statusUnconfirmed) {
      const report = legReports.find(entry => entry.dimensions?.traveller_flew) || first;
      const basis = report?.dimensions?.traveller_flew?.basis
        || '只有旅客本人可以确认乘客经历。';
      items.push(makeItem({
        kind: 'unconfirmed_experience', leg, report, field: 'experience',
        current: experience,
        suggestion: { value: CONFIRMED_EXPERIENCE, source: 'traveller', basis },
        evidenceIds: report ? evidenceIdsOf(report, 'traveller_flew', 'experience') : [],
        basis,
        artifacts
      }));
    }
  }

  // A leg whose report subject is not in the archive is not silently dropped.
  const legIds = new Set(flights.map(leg => leg.id));
  for (const [id] of reportsByLeg) {
    if (!legIds.has(id)) errors.push({ subject: id, message: '核验报告对应的航段不在当前档案里。' });
  }

  const kinds = options.registration ? [...KINDS, { id: 'registration', field: 'registration', label: '注册号' }] : KINDS;
  const groups = kinds.map(kind => {
    const groupItems = items.filter(item => item.kind === kind.id);
    const bulkKind = bulkKindFor(groupItems);
    return {
      ...kind,
      items: groupItems,
      bulkKind,
      canBulkAccept: Boolean(bulkKind) && groupItems.every(item => present(item.suggested)),
      canBulkReject: Boolean(bulkKind)
    };
  });

  const decisions = (state?.changeSets || [])
    .filter(set => String(set.source?.ref || '').startsWith('verification:'))
    .slice(-10)
    .reverse();

  return {
    reports: valid.length,
    reportErrors: errors,
    total: items.length,
    items,
    groups,
    decisions,
    // Kept for callers that inspect the parsed set without re-validating.
    artifacts
  };
}

function changeFor(item, value, edited) {
  const change = { field: item.field, to: String(value ?? '').trim() };
  if (present(item.current)) change.from = String(item.current);
  if (edited) change.edited = true;
  return change;
}

function sourceFor(items) {
  const cited = items.some(item => item.evidenceIds?.length);
  const legId = items[0]?.legId || 'unknown';
  return { kind: cited ? 'agent' : 'user', ref: `verification:${items.length > 1 ? 'bulk' : legId}` };
}

function mergeByLeg(items, changesFor) {
  const merged = new Map();
  for (const item of items) {
    const key = item.legId;
    if (!merged.has(key)) {
      merged.set(key, {
        legId: item.legId,
        base: Number(item.base || 1),
        changes: [],
        evidenceIds: [],
        fields: new Set()
      });
    }
    const row = merged.get(key);
    if (row.base !== Number(item.base || 1)) {
      throw new WorkbenchError('mixed_revision', '同一个航段的两项决定基于不同的修订版本。');
    }
    if (row.fields.has(item.field)) {
      throw new WorkbenchError('duplicate_field', '同一个航段的同一个字段不能在一次批量决定里出现两次。');
    }
    row.fields.add(item.field);
    row.changes.push(changesFor(item));
    row.evidenceIds.push(...(item.evidenceIds || []));
  }
  return [...merged.values()].map(row => ({
    legId: row.legId,
    base: row.base,
    changes: row.changes,
    evidenceIds: unique(row.evidenceIds).slice(0, 20)
  }));
}

function submitDecision(state, items, decision, options = {}) {
  const now = options.now || new Date().toISOString();
  if (!items?.length) return { state, outcome: 'empty' };
  for (const item of items) {
    if (!item?.legId || !item?.field) throw new WorkbenchError('item_invalid', '核验项目缺少航段或字段。');
    if (!(state.flights || []).some(leg => leg.id === item.legId)) {
      throw new WorkbenchError('leg_missing', '核验项目对应的航段已不在档案里。');
    }
  }
  if (options.bulk) {
    const kinds = items.map(item => item.evidenceKind);
    if (kinds.some(kind => !kind || kind === 'mixed') || !kinds.every(kind => kind === kinds[0])) {
      throw new WorkbenchError('mixed_evidence', '批量决定只适用于证据类型完全相同的项目。');
    }
  }
  if (decision === 'accept' || decision === 'edit') {
    const missing = items.filter(item => !present(item.suggested) && decision === 'accept');
    if (missing.length) throw new WorkbenchError('no_suggestion', '这项没有可采纳的建议值，请先编辑。');
  }

  let next = state;
  for (const report of new Set(items.map(item => item.report).filter(Boolean))) next = attachReport(next, report);

  const changesFor = item => {
    if (decision === 'accept') return changeFor(item, item.suggested, true);
    if (decision === 'edit') return changeFor(item, options.value, true);
    // A rejected item is recorded so the decision itself is auditable; it is
    // never committed, and its changes are only what was on the table.
    return changeFor(item, present(item.suggested) ? item.suggested : item.current, true);
  };
  const rows = mergeByLeg(items, changesFor);
  const source = sourceFor(items);
  const input = {
    author: 'traveller',
    status: 'proposed',
    idempotencyKey: changeSetKey('traveller', source, rows),
    source,
    createdAt: now,
    items: rows
  };
  input.id = 'chs_' + input.idempotencyKey.slice(0, 24);
  let filed;
  try {
    filed = proposeChangeSet(next, input, { now });
  } catch (error) {
    if (error?.code === 'change_evidence_unknown') throw new WorkbenchError('evidence_unknown', error.message);
    throw error;
  }
  if (filed.duplicate) {
    return { state: next, changeSet: filed.changeSet, outcome: 'duplicate', duplicate: true };
  }
  next = filed.state;
  const id = filed.changeSet.id;
  const entries = [];
  if (decision === 'reject') {
    const rejected = rejectChangeSet(next, id, { now });
    next = rejected.state;
    entries.push(auditEntry('change.propose', id, now), auditEntry('change.reject', id, now));
    return { state: { ...next, audit: [...(next.audit || []), ...entries] }, changeSet: id, outcome: rejected.outcome };
  }
  if (decision === 'edit') entries.push(auditEntry('change.edit', id, now));
  const committed = approveAndCommit(next, id, { airports: options.airports, now });
  next = committed.state;
  entries.unshift(auditEntry('change.propose', id, now), auditEntry('change.approve', id, now));
  return {
    state: { ...next, audit: [...(next.audit || []), ...entries] },
    changeSet: id,
    outcome: committed.outcome,
    written: committed.written,
    conflicts: committed.conflicts
  };
}

/** Accept the engine's suggestion for one field and commit it through the queue. */
export function acceptItem(state, item, options = {}) {
  return submitDecision(state, [item], 'accept', options);
}

/** Write the traveller's own value for one field through the queue. */
export function editItem(state, item, value, options = {}) {
  if (!present(value)) throw new WorkbenchError('empty_value', '请输入要写入的值。');
  if (item?.field === 'experience' && !Object.hasOwn(EXPERIENCE_LABELS, String(value).trim())) {
    throw new WorkbenchError('invalid_value', '乘客经历只能是已确认、有证据、未确认或有争议。');
  }
  return submitDecision(state, [item], 'edit', { ...options, value });
}

/** Record that the traveller leaves this field unchanged. The set is persisted rejected. */
export function rejectItem(state, item, options = {}) {
  return submitDecision(state, [item], 'reject', options);
}

/** Bulk accept only when every item's evidence is identical in kind. */
export function bulkAccept(state, items, options = {}) {
  return submitDecision(state, items, 'accept', { ...options, bulk: true });
}

/** Bulk reject only when every item's evidence is identical in kind. */
export function bulkReject(state, items, options = {}) {
  return submitDecision(state, items, 'reject', { ...options, bulk: true });
}
