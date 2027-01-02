// AgentResult v1 contract.
//
// The workspace renders only from this object. Prose is never parsed: every
// candidate, constraint, claim, map layer and suggested action is a typed
// field. Validation is deliberately strict so a malformed result becomes an
// explicit error state instead of a partially rendered page.

export const AGENT_RESULT_VERSION = 1;
export const VERDICTS = ['eligible', 'needs_verification', 'ineligible'];
export const CHECK_STATUSES = ['satisfied', 'violated', 'unknown'];
export const CLAIM_VERDICTS = ['user_confirmed', 'source_verified', 'historical', 'inferred',
  'unsupported', 'stale', 'conflicted', 'unknown'];
export const SEMANTICS = ['observed', 'scheduled', 'announced', 'inferred', 'unknown'];
export const CLAIM_SEMANTICS = ['observed', 'scheduled', 'announced', 'inferred', 'historical', 'unknown'];
export const CONFIDENCES = ['high', 'medium', 'low'];
export const ACTION_KINDS = ['select', 'exclude', 'research', 'edit'];
// Availability (issue #229): optional on a candidate and checked when present.
export const AVAILABILITY_VERSION = 1;
export const AVAILABILITY_LEVELS = ['published_schedule', 'historical_observation',
  'unknown_or_conflicting', 'geographic_candidate'];
export const EVIDENCE_STATES = ['scheduled', 'observed_in_window', 'operation_without_passenger_service',
  'conflicting', 'scheduled_not_operated', 'no_operation_observed', 'not_covered', 'no_evidence'];
export const EXPLORATION_ONLY_LEVEL = 'geographic_candidate';
export const CURRENT_SERVICE_VALUES = ['scheduled', 'unknown'];
export const EXECUTION_STATES = ['queued', 'running', 'ready', 'selected', 'reviewed', 'failed',
  'cancelled', 'no_covered_path', 'budget_exhausted'];

export class AgentResultError extends Error {
  constructor(errors) {
    super('invalid AgentResult: ' + errors.join('; '));
    this.name = 'AgentResultError';
    this.errors = errors;
  }
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const finite = value => typeof value === 'number' && Number.isFinite(value);
const nonEmpty = value => typeof value === 'string' && value.length > 0;

// Blocker explanation (#230): optional on a candidate and checked when present.
// A proposal is three fields together: blocker.adjustment, proposedBrief and
// changed. They are all present or all absent.
const validateExplanation = (explanation, candidate, where, fail) => {
  const at = where + '.explanation';
  if (!isObject(explanation)) { fail(at + ' must be an object'); return; }
  if (explanation.candidateCode !== candidate.code) fail(at + '.candidateCode must equal the candidate code');
  if (!VERDICTS.includes(explanation.verdict)) fail(at + '.verdict is invalid');
  else if (isObject(candidate.verdict) && VERDICTS.includes(candidate.verdict.verdict) &&
      explanation.verdict !== candidate.verdict.verdict) {
    fail(at + '.verdict must equal the candidate verdict');
  }
  const strings = (object, fields, label) => {
    for (const field of fields) if (!nonEmpty(object[field])) fail(label + '.' + field + ' must be a non-empty string');
  };
  const { blocker, verification, proposedBrief, changed, conflict } = explanation;
  let adjustment = null;
  if (blocker != null) {
    const label = at + '.blocker';
    if (!isObject(blocker)) fail(label + ' must be an object or null');
    else {
      strings(blocker, ['constraintId', 'kind', 'op', 'provenance', 'reason'], label);
      if (!CHECK_STATUSES.includes(blocker.status)) fail(label + '.status is invalid');
      if (typeof blocker.hard !== 'boolean') fail(label + '.hard must be a boolean');
      if (!finite(blocker.value) && !nonEmpty(blocker.value) && !Array.isArray(blocker.value)) {
        fail(label + '.value must be a number, a non-empty string or an array');
      }
      adjustment = blocker.adjustment;
      if (adjustment != null) {
        const spot = label + '.adjustment';
        if (!isObject(adjustment)) fail(spot + ' must be an object or null');
        else {
          strings(adjustment, ['field', 'unit'], spot);
          if (!finite(adjustment.from) || adjustment.from < 0) fail(spot + '.from must be a non-negative number');
          if (!Number.isInteger(adjustment.to) || adjustment.to < 1 || !(adjustment.to > adjustment.from)) {
            fail(spot + '.to must be an integer above from');
          }
          if (adjustment.boundary !== 'inclusive') fail(spot + '.boundary must be inclusive');
        }
      }
    }
  }
  if (verification != null) {
    const label = at + '.verification';
    if (!isObject(verification)) fail(label + ' must be an object or null');
    else strings(verification, ['constraintId', 'kind', 'reason'], label);
  }
  if ((blocker != null && verification != null) ||
      (explanation.verdict === 'ineligible') !== (blocker != null) ||
      (explanation.verdict === 'needs_verification') !== (verification != null)) {
    fail(at + ' must name one blocker for an ineligible candidate, or one missing proof for a candidate that needs ' +
      'verification, and nothing for an eligible one');
  }
  const remaining = explanation.remainingBlockers;
  if (!Array.isArray(remaining)) fail(at + '.remainingBlockers must be an array');
  else remaining.forEach((item, i) => {
    const label = at + '.remainingBlockers[' + i + ']';
    if (!isObject(item)) { fail(label + ' must be an object'); return; }
    strings(item, ['constraintId', 'kind'], label);
    if (!CHECK_STATUSES.includes(item.status)) fail(label + '.status is invalid');
  });
  if (!Number.isInteger(explanation.remainingCount) ||
      explanation.remainingCount !== (Array.isArray(remaining) ? remaining.length : 0)) {
    fail(at + '.remainingCount must equal the number of remaining blockers');
  }
  if (proposedBrief != null) {
    const label = at + '.proposedBrief';
    if (!isObject(proposedBrief)) fail(label + ' must be an object or null');
    else {
      if (!nonEmpty(proposedBrief.title)) fail(label + '.title must be a non-empty string');
      if (!Array.isArray(proposedBrief.origins)) fail(label + '.origins must be an array');
      else proposedBrief.origins.forEach((origin, i) => {
        if (!nonEmpty(origin)) fail(label + '.origins[' + i + '] must be a non-empty string');
      });
      if (!finite(proposedBrief.maxKm) || proposedBrief.maxKm <= 0) fail(label + '.maxKm must be a positive number');
    }
  }
  if (changed != null) {
    const label = at + '.changed';
    if (!isObject(changed)) fail(label + ' must be an object or null');
    else strings(changed, ['field', 'constraintId'], label);
  }
  if (conflict != null) {
    const label = at + '.conflict';
    if (!isObject(conflict)) fail(label + ' must be an object or null');
    else {
      strings(conflict, ['field'], label);
      if (conflict.briefValue !== null && !finite(conflict.briefValue)) fail(label + '.briefValue must be a number or null');
      if (conflict.missionValue !== null && !finite(conflict.missionValue)) fail(label + '.missionValue must be a number or null');
    }
  }
  const proposed = proposedBrief != null || changed != null || adjustment != null;
  if (proposed && (proposedBrief == null || changed == null || adjustment == null || conflict != null)) {
    fail(at + ' must carry adjustment, proposedBrief and changed together, and no conflict');
  } else if (proposed && isObject(blocker) && isObject(changed)) {
    if (changed.constraintId !== blocker.constraintId) fail(at + '.changed.constraintId must equal the blocker constraint');
    if (isObject(proposedBrief) && isObject(adjustment) && proposedBrief.maxKm !== adjustment.to) {
      fail(at + '.proposedBrief.maxKm must equal the adjustment target');
    }
  }
};

// Re-plan comparison (#230): optional on a result and checked when present.
// `after` is null exactly when the outcome is not_in_new_plan: the candidate
// is then absent from the new plan, or the keyed constraint is gone. `total`
// counts the entries of the result's candidates list as stored, and
// `eligible` those of them whose verdict is eligible.
export const REPLAN_OUTCOMES = ['qualifies', 'still_blocked', 'needs_verification', 'not_in_new_plan'];
const REPLAN_COMPARISON_FIELDS = ['after', 'before', 'candidateCode', 'constraintId', 'eligible', 'outcome', 'total'];
const count = value => Number.isInteger(value) && value >= 0;

const validateReplanComparison = (comparison, fail) => {
  const at = 'replanComparison';
  if (!isObject(comparison)) { fail(at + ' must be an object'); return; }
  const keys = Object.keys(comparison);
  if (keys.length !== REPLAN_COMPARISON_FIELDS.length || REPLAN_COMPARISON_FIELDS.some(field => !Object.hasOwn(comparison, field))) {
    fail(at + ' must hold exactly ' + REPLAN_COMPARISON_FIELDS.join(', '));
  }
  if (!nonEmpty(comparison.candidateCode)) fail(at + '.candidateCode must be a non-empty string');
  if (!nonEmpty(comparison.constraintId)) fail(at + '.constraintId must be a non-empty string');
  const outcome = comparison.outcome;
  if (!REPLAN_OUTCOMES.includes(outcome)) fail(at + '.outcome is invalid');
  for (const field of ['before', 'after']) {
    const label = at + '.' + field;
    const check = comparison[field];
    if (check === null || check === undefined) {
      if (field === 'before' || outcome !== 'not_in_new_plan') fail(label + ' must be an object');
      continue;
    }
    if (!isObject(check)) { fail(label + ' must be an object or null'); continue; }
    if (Object.keys(check).length !== 2 || !Object.hasOwn(check, 'status') || !Object.hasOwn(check, 'reason')) {
      fail(label + ' must hold exactly status and reason');
    }
    if (!CHECK_STATUSES.includes(check.status)) fail(label + '.status is invalid');
    if (!nonEmpty(check.reason)) fail(label + '.reason must be a non-empty string');
  }
  if (outcome === 'not_in_new_plan' && comparison.after != null) {
    fail(at + '.after must be null exactly when the outcome is not_in_new_plan');
  }
  if (!count(comparison.eligible)) fail(at + '.eligible must be a non-negative integer');
  if (!count(comparison.total)) fail(at + '.total must be a non-negative integer');
  if (count(comparison.eligible) && count(comparison.total) && comparison.eligible > comparison.total) {
    fail(at + '.eligible must not exceed total');
  }
};

export function validateAgentResult(value) {
  const errors = [];
  const fail = message => errors.push(message);
  const text = (object, field, where) => {
    if (typeof object[field] !== 'string' || !object[field]) fail(where + '.' + field + ' must be a non-empty string');
  };
  const list = (object, field, where) => {
    if (!Array.isArray(object[field])) {
      fail(where + '.' + field + ' must be an array');
      return [];
    }
    return object[field];
  };
  if (!isObject(value)) throw new AgentResultError(['result must be an object']);
  if (value.schemaVersion !== AGENT_RESULT_VERSION) fail('schemaVersion must be ' + AGENT_RESULT_VERSION);
  text(value, 'missionId', 'result');
  text(value, 'runId', 'result');
  if (!Number.isInteger(value.missionRevision) || value.missionRevision < 1) fail('missionRevision must be a positive integer');
  text(value, 'summary', 'result');

  const brief = value.brief;
  if (!isObject(brief)) fail('brief must be an object');
  else {
    text(brief, 'title', 'brief');
    list(brief, 'origins', 'brief').forEach((origin, index) => {
      if (typeof origin !== 'string' || !origin) fail('brief.origins[' + index + '] must be a non-empty string');
    });
    if (!finite(brief.maxKm) || brief.maxKm <= 0) fail('brief.maxKm must be a positive number');
  }

  for (const [index, candidate] of list(value, 'candidates', 'result').entries()) {
    const where = 'candidates[' + index + ']';
    if (!isObject(candidate)) { fail(where + ' must be an object'); continue; }
    text(candidate, 'code', where);
    text(candidate, 'name', where);
    text(candidate, 'origin', where);
    if (!finite(candidate.km) || candidate.km < 0) fail(where + '.km must be a non-negative number');
    const verdict = candidate.verdict;
    if (!isObject(verdict) || !VERDICTS.includes(verdict.verdict)) fail(where + '.verdict.verdict is invalid');
    else if (!Array.isArray(verdict.reasons)) fail(where + '.verdict.reasons must be an array');
    if (typeof candidate.selectable !== 'boolean') fail(where + '.selectable must be a boolean');
    else if (verdict && VERDICTS.includes(verdict.verdict) && candidate.selectable !== (verdict.verdict === 'eligible')) {
      fail(where + '.selectable must be true exactly when the verdict is eligible');
    }
    for (const [i, check] of list(candidate, 'constraints', where).entries()) {
      const at = where + '.constraints[' + i + ']';
      if (!isObject(check)) { fail(at + ' must be an object'); continue; }
      text(check, 'id', at); text(check, 'kind', at);
      if (!CHECK_STATUSES.includes(check.status)) fail(at + '.status is invalid');
      if (typeof check.hard !== 'boolean') fail(at + '.hard must be a boolean');
    }
    const badge = candidate.evidenceBadge;
    if (!isObject(badge) || typeof badge.status !== 'string' || typeof badge.label !== 'string') {
      fail(where + '.evidenceBadge must carry status and label strings');
    }
    if (candidate.explanation !== undefined) validateExplanation(candidate.explanation, candidate, where, fail);
    list(candidate, 'claims', where).forEach((claim, i) => {
      if (!isObject(claim) || typeof claim.id !== 'string' || !claim.id) fail(where + '.claims[' + i + '] must carry an id');
    });
    if (candidate.availability !== undefined) {
      const at = where + '.availability';
      const a = candidate.availability;
      if (!isObject(a)) fail(at + ' must be an object');
      else if (a.version === AVAILABILITY_VERSION) {
        if (!AVAILABILITY_LEVELS.includes(a.level)) fail(at + '.level is invalid');
        if (!EVIDENCE_STATES.includes(a.evidence)) fail(at + '.evidence is invalid');
        if (typeof a.explorationOnly !== 'boolean' || a.explorationOnly !== (a.level === EXPLORATION_ONLY_LEVEL)) {
          fail(at + '.explorationOnly must be true exactly when the level is the exploration-only level');
        }
        if (!Array.isArray(a.reasons) || a.reasons.some(reason => typeof reason !== 'string')) fail(at + '.reasons must be an array of strings');
        if (!CURRENT_SERVICE_VALUES.includes(a.currentService) || (a.currentService === 'scheduled') !== (a.evidence === 'scheduled')) {
          fail(at + '.currentService is scheduled exactly when the evidence is a valid schedule');
        }
      }
      // A version this build does not understand is skipped, never rejected.
    }
  }

  for (const [index, claim] of list(value, 'claims', 'result').entries()) {
    const where = 'claims[' + index + ']';
    if (!isObject(claim)) { fail(where + ' must be an object'); continue; }
    text(claim, 'id', where);
    if (!CLAIM_VERDICTS.includes(claim.verdict)) fail(where + '.verdict is invalid');
    if (!isObject(claim.subject) || typeof claim.subject.kind !== 'string' || typeof claim.subject.id !== 'string') {
      fail(where + '.subject must carry kind and id');
    }
    text(claim, 'predicate', where);
    if (!isObject(claim.verification) || typeof claim.verification.status !== 'string') {
      fail(where + '.verification must carry a status');
    } else {
      if (claim.verification.supported !== undefined && typeof claim.verification.supported !== 'boolean') {
        fail(where + '.verification.supported must be a boolean');
      }
      for (const field of ['claimId', 'reason', 'status']) {
        if (field !== 'status' && claim.verification[field] !== undefined) text(claim.verification, field, where + '.verification');
      }
    }
    for (const field of ['retrievedAt', 'observedAt', 'validFrom', 'validTo', 'staleAfter', 'conflictGroup']) {
      if (claim[field] !== undefined) text(claim, field, where);
    }
    if (claim.confidence !== undefined && !CONFIDENCES.includes(claim.confidence)) {
      fail(where + '.confidence is invalid');
    }
    if (claim.semantics !== undefined && !CLAIM_SEMANTICS.includes(claim.semantics)) {
      fail(where + '.semantics is invalid');
    }
    if (claim.source !== undefined) {
      if (!isObject(claim.source)) fail(where + '.source must be an object');
      else {
        text(claim.source, 'kind', where + '.source');
        text(claim.source, 'id', where + '.source');
        for (const field of ['url', 'datasetId', 'datasetVersion', 'contentSha256']) {
          if (claim.source[field] !== undefined) text(claim.source, field, where + '.source');
        }
      }
    }
    if (claim.span !== undefined) {
      if (!isObject(claim.span)) fail(where + '.span must be an object');
      else {
        if (!Number.isInteger(claim.span.start) || claim.span.start < 0) {
          fail(where + '.span.start must be a non-negative integer');
        }
        if (!Number.isInteger(claim.span.end) || claim.span.end < 0) {
          fail(where + '.span.end must be a non-negative integer');
        } else if (Number.isInteger(claim.span.start) && claim.span.end <= claim.span.start) {
          fail(where + '.span.end must be greater than start');
        }
        text(claim.span, 'quote', where + '.span');
      }
    }
    if (claim.conflict !== undefined) {
      if (!isObject(claim.conflict)) fail(where + '.conflict must be an object');
      else {
        text(claim.conflict, 'group', where + '.conflict');
        if (claim.conflict.note !== undefined) text(claim.conflict, 'note', where + '.conflict');
      }
    }
  }

  for (const [index, check] of list(value, 'constraintChecks', 'result').entries()) {
    const where = 'constraintChecks[' + index + ']';
    if (!isObject(check)) { fail(where + ' must be an object'); continue; }
    text(check, 'candidateCode', where);
    text(check, 'kind', where);
    if (!CHECK_STATUSES.includes(check.status)) fail(where + '.status is invalid');
  }

  for (const [index, layer] of list(value, 'mapLayers', 'result').entries()) {
    const where = 'mapLayers[' + index + ']';
    if (!isObject(layer)) { fail(where + ' must be an object'); continue; }
    text(layer, 'id', where); text(layer, 'label', where);
    if (!SEMANTICS.includes(layer.semantics)) fail(where + '.semantics is invalid');
    for (const [i, point] of list(layer, 'points', where).entries()) {
      const at = where + '.points[' + i + ']';
      if (!isObject(point)) { fail(at + ' must be an object'); continue; }
      text(point, 'id', at); text(point, 'label', at);
      if (!finite(point.lat) || !finite(point.lon)) fail(at + ' must carry finite coordinates');
      if (!SEMANTICS.includes(point.semantics)) fail(at + '.semantics is invalid');
    }
  }

  for (const [index, action] of list(value, 'suggestedActions', 'result').entries()) {
    const where = 'suggestedActions[' + index + ']';
    if (!isObject(action)) { fail(where + ' must be an object'); continue; }
    text(action, 'id', where); text(action, 'label', where);
    if (!ACTION_KINDS.includes(action.kind)) fail(where + '.kind is invalid');
  }

  for (const [index, question] of list(value, 'unresolvedQuestions', 'result').entries()) {
    const where = 'unresolvedQuestions[' + index + ']';
    if (!isObject(question)) { fail(where + ' must be an object'); continue; }
    text(question, 'id', where); text(question, 'question', where);
  }

  const status = value.executionStatus;
  if (!isObject(status)) fail('executionStatus must be an object');
  else {
    if (!EXECUTION_STATES.includes(status.state)) fail('executionStatus.state is invalid');
    text(status, 'planStatus', 'executionStatus');
    if (!Number.isInteger(status.toolCalls) || status.toolCalls < 0) fail('executionStatus.toolCalls must be a non-negative integer');
    list(status, 'coverage', 'executionStatus').forEach((capability, index) => {
      if (typeof capability !== 'string') fail('executionStatus.coverage[' + index + '] must be a string');
    });
    for (const [index, tool] of list(status, 'toolResults', 'executionStatus').entries()) {
      const where = 'executionStatus.toolResults[' + index + ']';
      if (!isObject(tool)) { fail(where + ' must be an object'); continue; }
      text(tool, 'tool', where); text(tool, 'outcome', where);
    }
    const plan = status.plan;
    if (!isObject(plan)) fail('executionStatus.plan must be an object');
    else {
      text(plan, 'status', 'executionStatus.plan');
      for (const [index, step] of list(plan, 'steps', 'executionStatus.plan').entries()) {
        const where = 'executionStatus.plan.steps[' + index + ']';
        if (!isObject(step)) { fail(where + ' must be an object'); continue; }
        text(step, 'tool', where); text(step, 'reason', where);
      }
      list(plan, 'reasons', 'executionStatus.plan').forEach((reason, index) => {
        if (typeof reason !== 'string') fail('executionStatus.plan.reasons[' + index + '] must be a string');
      });
    }
  }

  const observations = value.observations;
  if (!isObject(observations)) fail('observations must be an object');
  else {
    if (typeof observations.available !== 'boolean') fail('observations.available must be a boolean');
    text(observations, 'datasetId', 'observations');
    text(observations, 'scope', 'observations');
    if (!SEMANTICS.includes(observations.semantics)) fail('observations.semantics is invalid');
    if (typeof observations.originsObserved !== 'boolean') fail('observations.originsObserved must be a boolean');
    for (const [index, month] of list(observations, 'months', 'observations').entries()) {
      if (typeof month !== 'string' || !/^\d{4}-\d{2}$/.test(month)) fail('observations.months[' + index + '] must be YYYY-MM');
    }
    if (observations.eligibility !== null && !isObject(observations.eligibility)) {
      fail('observations.eligibility must be an object or null');
    }
    for (const [index, route] of list(observations, 'routes', 'observations').entries()) {
      const where = 'observations.routes[' + index + ']';
      if (!isObject(route)) { fail(where + ' must be an object'); continue; }
      text(route, 'carrier', where); text(route, 'origin', where); text(route, 'destination', where);
    }
  }

  // Re-plan comparison (#230): optional on a result and checked when present.
  if (value.replanComparison != null) validateReplanComparison(value.replanComparison, fail);

  if (errors.length) throw new AgentResultError(errors);
  return value;
}

export function selectableFor(verdict) {
  return verdict === 'eligible';
}
