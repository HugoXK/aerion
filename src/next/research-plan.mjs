import { t } from './messages.mjs';

export const PLAN_TITLE_MAX = 160;
export const PLAN_ORIGIN_MAX = 5;
export const PLAN_MIN_KM = 100;
export const PLAN_MAX_KM = 20000;

export function splitOrigins(value) {
  return [
    ...new Set(
      String(value ?? '')
        .toUpperCase()
        .split(/[ ,，]+/)
        .filter(Boolean),
    ),
  ];
}

// Validate the editable brief before any network request. Missing or unknown
// airports are never replaced by a guess; the form points at the field instead.
export function validatePlanInput({ title, origins, distance, airports }) {
  const cleanTitle = String(title ?? '').trim();
  if (!cleanTitle) return { ok: false, field: 'title', key: '请输入研究目标。' };
  if (cleanTitle.length > PLAN_TITLE_MAX)
    return { ok: false, field: 'title', key: '研究目标不能超过 160 字符。' };
  const codes = Array.isArray(origins) ? origins : splitOrigins(origins);
  if (!codes.length) return { ok: false, field: 'origin', key: '请填写始发机场。' };
  if (codes.length > PLAN_ORIGIN_MAX || codes.some((code) => !airports?.has?.(code)))
    return { ok: false, field: 'origin', key: '请输入有效的始发机场代码。' };
  const maxKm = Number(distance);
  if (!Number.isInteger(maxKm) || maxKm < PLAN_MIN_KM || maxKm > PLAN_MAX_KM)
    return { ok: false, field: 'distance', key: '距离需为100–20000 km。' };
  return { ok: true, brief: { title: cleanTitle, origins: codes, maxKm } };
}

const list = (value) => (Array.isArray(value) ? value : []);

// Human-readable projection of a preview response. Raw structured data stays
// available as text for the disclosure but is never the primary summary.
export function draftModel(response, brief = {}) {
  const draft = response?.draft && typeof response.draft === 'object' ? response.draft : {};
  const origins = list(draft.origins);
  const destination = list(draft.destination);
  const fields = [
    { key: 'title', label: '研究目标', value: String(brief.title ?? '') },
    { key: 'origins', label: '始发机场', value: origins.join(', ') },
    { key: 'destination', label: '目的地', value: destination.join(', ') },
    { key: 'maxKm', label: '最大距离', value: Number.isFinite(draft.maxKm) ? draft.maxKm + ' km' : '' },
    { key: 'targetVariant', label: '目标机型', value: draft.targetVariant ? String(draft.targetVariant) : '' },
    { key: 'targetAirline', label: '目标航司', value: draft.targetAirline ? String(draft.targetAirline) : '' },
    { key: 'cabin', label: '客舱', value: draft.cabin ? String(draft.cabin) : '' },
    { key: 'category', label: '类别', value: draft.category ? String(draft.category) : '' },
    { key: 'target', label: '目标数量', value: Number.isFinite(draft.target) ? String(draft.target) : '' },
    { key: 'text', label: '文本', value: draft.text ? String(draft.text) : '' },
  ];
  if (brief.notes) fields.push({ key: 'notes', label: '补充要求', value: String(brief.notes) });
  return {
    fields,
    source: typeof response?.source === 'string' ? response.source : '',
    model: typeof response?.model === 'string' ? response.model : '',
    reason: typeof response?.reason === 'string' ? response.reason : '',
    ignored: list(response?.ignored).map(String),
    unknowns: list(response?.unknowns),
    unresolved: list(draft.unresolvedEntities),
    structured: {
      source: response?.source ?? null,
      model: response?.model ?? null,
      reason: response?.reason ?? null,
      ignored: list(response?.ignored),
      unknowns: list(response?.unknowns),
      draft,
    },
  };
}

// One owner for the brief fields and current preview generation, shared by the
// inline home editor and Explore. The ResearchController remains the sole
// owner of the server draft itself.
export class ResearchPlan {
  #listeners = new Set();
  #reset = 0;
  #reviewDraft = null;
  constructor({ controller, airports, canWrite }) {
    this.controller = controller;
    this.airports = airports;
    this.canWrite = canWrite;
    this.title = '';
    this.origins = '';
    this.distance = '5000';
    this.generation = 0;
    this.reviewGeneration = -1;
    this.reviewOpen = false;
    this.previewing = false;
    this.submitting = false;
    this.error = null;
    this.job = null;
    this.uncertain = false;
  }
  subscribe(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  #emit() {
    for (const listener of [...this.#listeners]) listener(this);
  }
  get busy() {
    return this.previewing || this.submitting || this.controller?.busy === true;
  }
  get draft() {
    return this.reviewGeneration === this.generation ? this.#reviewDraft : null;
  }
  get unresolved() {
    return list(this.draft?.response?.draft?.unresolvedEntities);
  }
  get ready() {
    return (
      this.canWrite() &&
      !this.busy &&
      !this.uncertain &&
      !!this.draft &&
      !!this.controller?.draft &&
      !this.unresolved.length
    );
  }
  validate() {
    return validatePlanInput({
      title: this.title,
      origins: this.origins,
      distance: this.distance,
      airports: this.airports,
    });
  }
  #clearDraft() {
    this.#reviewDraft = null;
    this.reviewGeneration = -1;
    this.controller?.discardDraft();
  }
  setField(key, value) {
    const field = key === 'origin' || key === 'origins' ? 'origins' : key;
    if (!['title', 'origins', 'distance'].includes(field)) return;
    const next = String(value ?? '');
    if (this[field] === next) return;
    this[field] = next;
    this.generation++;
    this.#clearDraft();
    this.error = null;
    this.job = null;
    this.uncertain = false;
    this.#emit();
  }
  setTitle(title) {
    this.setField('title', title);
  }
  setBrief({ title = '', origins = '', distance = '5000' } = {}) {
    if (this.title === title && this.origins === origins && this.distance === distance) return;
    this.title = title;
    this.origins = origins;
    this.distance = distance;
    this.generation++;
    this.#clearDraft();
    this.error = null;
    this.job = null;
    this.uncertain = false;
    this.#emit();
  }
  openReview() {
    this.reviewOpen = true;
    this.#emit();
  }
  // Home composer submit: open the inline plan editor with the submitted text
  // as the goal. Opening or cancelling never calls preview or submit.
  beginHomeReview(text) {
    this.title = String(text ?? '');
    this.generation++;
    this.#clearDraft();
    this.error = null;
    this.job = null;
    this.uncertain = false;
    this.reviewOpen = true;
    this.#emit();
  }
  closeReview() {
    this.reviewOpen = false;
    this.generation++;
    this.#clearDraft();
    this.error = null;
    this.job = null;
    this.uncertain = false;
    this.#emit();
  }
  discardPreview() {
    this.generation++;
    this.#clearDraft();
    this.error = null;
    this.job = null;
    this.uncertain = false;
    this.#emit();
  }
  // Revoked session, sign-out or pagehide: clear the brief and every draft.
  reset() {
    this.#reset++;
    this.title = '';
    this.origins = '';
    this.distance = '5000';
    this.generation++;
    this.#reviewDraft = null;
    this.reviewGeneration = -1;
    this.reviewOpen = false;
    this.previewing = false;
    this.submitting = false;
    this.error = null;
    this.job = null;
    this.uncertain = false;
    this.controller?.invalidate();
    this.#emit();
  }
  async preview() {
    if (this.previewing || this.submitting) return null;
    if (!this.canWrite()) {
      this.error = { kind: 'validation', field: '', key: '只读成员无法提交研究问题。' };
      this.#emit();
      return null;
    }
    const checked = this.validate();
    if (!checked.ok) {
      this.error = { kind: 'validation', field: checked.field, key: checked.key };
      this.#emit();
      return null;
    }
    if (this.busy) {
      this.error = { kind: 'preview', code: 'busy', message: '' };
      this.#emit();
      return null;
    }
    const reset = this.#reset;
    const generation = this.generation;
    this.error = null;
    this.job = null;
    this.uncertain = false;
    this.previewing = true;
    this.#emit();
    try {
      const draft = await this.controller.preview(checked.brief);
      if (reset !== this.#reset) return null;
      if (generation !== this.generation) {
        const error = Error('Plan changed; review the plan again.');
        error.code = 'superseded';
        throw error;
      }
      this.#reviewDraft = draft;
      this.reviewGeneration = generation;
      return this.draft;
    } catch (error) {
      if (reset !== this.#reset) return null;
      this.#reviewDraft = null;
      this.reviewGeneration = -1;
      this.error = { kind: 'preview', code: error?.code || '', message: error?.message || '' };
      return null;
    } finally {
      if (reset === this.#reset) {
        this.previewing = false;
        this.#emit();
      }
    }
  }
  async submit() {
    if (!this.ready) return null;
    const reset = this.#reset;
    this.submitting = true;
    this.error = null;
    this.uncertain = false;
    this.#emit();
    try {
      const job = await this.controller.submit();
      if (reset !== this.#reset) return null;
      if (!job || typeof job.id !== 'string' || !job.id) {
        const error = Error('Invalid research job response.');
        error.code = 'invalid-response';
        throw error;
      }
      this.#reviewDraft = null;
      this.reviewGeneration = -1;
      this.job = {
        id: job.id,
        status: typeof job.status === 'string' ? job.status : '',
      };
      return job;
    } catch (error) {
      if (reset !== this.#reset) return null;
      this.#reviewDraft = null;
      this.reviewGeneration = -1;
      const beforeRequest = ['read-only', 'busy', 'no-draft', 'unresolved'].includes(error?.code);
      const refused = [400, 401, 403, 409, 422, 429].includes(error?.status);
      this.uncertain = !beforeRequest && !refused;
      this.error = {
        kind: 'submit',
        code: error?.code || '',
        message: error?.message || '',
        uncertain: this.uncertain,
      };
      return null;
    } finally {
      if (reset === this.#reset) {
        this.submitting = false;
        this.#emit();
      }
    }
  }
}

const SOURCE_TEXT = {
  deterministic: '确定性规则',
  model: '本机模型',
  '': '未知',
};
const REASON_TEXT = {
  disabled: '本机模型已停用。',
  unavailable: '本机模型不可用。',
  invalid_draft: '本机模型草稿无效。',
  unresolved_entity: '本机模型引入了未解析实体。',
};
const ENTITY_KIND = {
  airport: '机场',
  aircraft: '机型',
  airline: '航司',
};
const STATUS_TEXT = {
  queued: '排队中',
  running: '运行中',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
  no_covered_path: '无覆盖路径',
  budget_exhausted: '预算用尽',
};
const CABIN_TEXT = {
  F: '头等舱',
  J: '商务舱',
  W: '超级经济舱',
  Y: '经济舱',
};
const ERROR_TEXT = {
  research_budget_exhausted: '本月研究预算已用尽，未创建新任务。',
  plan_quota_exhausted: '本月研究任务额度已用尽，未创建新任务。',
  'read-only': '只读成员无法提交研究问题。',
  busy: '研究操作正在进行，请稍候。',
  session: '会话已失效，请重新载入。',
  superseded: '计划已更改，请重新预览。',
  'invalid-draft': '无法生成有效的研究计划。',
  unresolved: '存在未解析实体，请先修正计划。',
  'no-draft': '请先预览研究计划。',
};

function displayValue(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value && typeof value === 'object') {
    if (typeof value.kind === 'string' && typeof value.code === 'string')
      return (ENTITY_KIND[value.kind] ? t(ENTITY_KIND[value.kind]) : value.kind) + ' · ' + value.code;
    if (typeof value.question === 'string') return value.question;
    if (typeof value.text === 'string') return value.text;
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return value === null || value === undefined ? '' : String(value);
}

export function planErrorText(error) {
  if (!error) return '';
  if (error.kind === 'validation') return t(error.key);
  if (error.kind === 'preview') {
    const key = ERROR_TEXT[error.code];
    return key ? t(key) : t('无法生成研究计划：') + (error.message || t('未知'));
  }
  if (error.kind === 'submit') {
    if (error.uncertain) return t('提交结果未确认。请先查看研究任务列表，确认没有创建任务后再重试。');
    const key = ERROR_TEXT[error.code];
    return key ? t(key) : t('无法提交研究任务：') + (error.message || t('未知'));
  }
  return '';
}

export function mountPlanReview(
  host,
  { plan, mode = 'explore', onTimeline = () => {}, onCreated = () => {}, onClose = null } = {},
) {
  const doc = host.ownerDocument || globalThis.document;
  const node = (tag, cls, text) => {
    const element = doc.createElement(tag);
    if (cls) element.className = cls;
    if (text !== undefined) element.textContent = text;
    return element;
  };
  const root = node('section', 'plan-review');
  root.dataset.mode = mode;
  root.setAttribute('role', 'region');
  root.setAttribute('aria-label', t('研究计划'));

  const heading = node('h3', 'plan-heading', t('研究计划'));
  heading.tabIndex = -1;
  const intro = node('p', 'plan-hint', t('先预览计划；只有明确确认后才会创建研究任务。'));
  const readOnly = node('p', 'plan-readonly', t('只读成员无法提交研究问题。'));

  const fields = node('div', 'plan-fields');
  const titleLabel = node('label', 'plan-field');
  const titleText = node('span', undefined, t('研究目标'));
  const titleInput = node('input');
  titleInput.type = 'text';
  titleInput.maxLength = PLAN_TITLE_MAX;
  titleInput.id = 'plan-title-' + mode;
  titleInput.name = 'title';
  titleInput.value = plan.title;
  titleLabel.append(titleText, titleInput);
  titleLabel.setAttribute('for', titleInput.id);

  const originLabel = node('label', 'plan-field');
  const originText = node('span', undefined, t('始发机场（最多5个）'));
  const originInput = node('input');
  originInput.type = 'text';
  originInput.id = 'plan-origins-' + mode;
  originInput.name = 'origins';
  originInput.placeholder = 'HGH, PVG';
  originInput.value = plan.origins;
  originLabel.append(originText, originInput);
  originLabel.setAttribute('for', originInput.id);

  const distanceLabel = node('label', 'plan-field');
  const distanceText = node('span', undefined, t('距离范围（km）'));
  const distanceInput = node('input');
  distanceInput.type = 'number';
  distanceInput.min = String(PLAN_MIN_KM);
  distanceInput.max = String(PLAN_MAX_KM);
  distanceInput.id = 'plan-distance-' + mode;
  distanceInput.name = 'distance';
  distanceInput.value = plan.distance;
  distanceLabel.append(distanceText, distanceInput);
  distanceLabel.setAttribute('for', distanceInput.id);
  fields.append(titleLabel, originLabel, distanceLabel);

  const fieldInputs = { title: titleInput, origin: originInput, distance: distanceInput };
  for (const [key, input] of Object.entries(fieldInputs)) {
    input.oninput = () => plan.setField(key, input.value);
  }

  const feedback = node('p', 'plan-feedback');
  feedback.setAttribute('role', 'status');
  feedback.setAttribute('aria-live', 'polite');

  const actions = node('div', 'plan-actions');
  const previewButton = node('button', 'primary plan-preview', t('生成计划草稿'));
  previewButton.type = 'button';
  const cancelButton = node('button', 'plan-cancel', t('取消'));
  cancelButton.type = 'button';
  if (mode === 'home') actions.append(previewButton, cancelButton);
  else actions.append(previewButton);

  const reviewStep = node('section', 'plan-review-step');
  const reviewHeading = node('h4', 'plan-review-heading', t('待确认研究计划'));
  const summaryList = node('dl', 'plan-summary');
  const sourceLine = node('p', 'plan-source');
  const reasonLine = node('p', 'plan-reason');
  const ignoredLine = node('p', 'plan-ignored');
  const unresolvedBox = node('div', 'plan-unresolved');
  const unresolvedHeading = node('h5', undefined, t('未解析实体'));
  const unresolvedNote = node('p', 'plan-warning', t('存在未解析实体时无法确认提交。'));
  const unresolvedList = node('ul');
  unresolvedBox.append(unresolvedHeading, unresolvedNote, unresolvedList);
  const unknownsBox = node('div', 'plan-unknowns');
  const unknownsHeading = node('h5', undefined, t('未知项'));
  const unknownsList = node('ul');
  unknownsBox.append(unknownsHeading, unknownsList);
  const details = node('details', 'plan-structured');
  const summary = node('summary', undefined, t('结构化详情'));
  const structuredBody = node('pre', 'plan-structured-body');
  details.append(summary, structuredBody);
  const reviewActions = node('div', 'plan-actions');
  const confirmButton = node('button', 'primary plan-confirm', t('确认提交研究任务'));
  confirmButton.type = 'button';
  const discardButton = node('button', 'plan-discard', t('清除预览'));
  discardButton.type = 'button';
  reviewActions.append(confirmButton, discardButton);
  reviewStep.append(
    reviewHeading,
    summaryList,
    sourceLine,
    reasonLine,
    ignoredLine,
    unresolvedBox,
    unknownsBox,
    details,
    reviewActions,
  );

  const errorActions = node('div', 'plan-error-actions');
  const uncertainLink = node('a', 'plan-timeline-link', t('查看研究任务列表'));
  uncertainLink.href = '#/explore';
  uncertainLink.onclick = (event) => {
    event?.preventDefault?.();
    onTimeline(null);
  };
  errorActions.append(uncertainLink);

  const jobBox = node('div', 'plan-success');
  jobBox.setAttribute('role', 'status');
  jobBox.tabIndex = -1;
  const jobLine = node('p', 'plan-job');
  const jobLink = node('a', 'plan-timeline-link', t('查看研究任务时间线'));
  jobLink.href = '#/explore';
  jobLink.onclick = (event) => {
    event?.preventDefault?.();
    onTimeline(plan.job?.id ?? null);
  };
  jobBox.append(jobLine, jobLink);

  root.append(
    heading,
    intro,
    readOnly,
    fields,
    feedback,
    actions,
    errorActions,
    reviewStep,
    jobBox,
  );
  host.append(root);

  let active = true;
  let wasOpen = mode === 'home' ? !!plan.reviewOpen : true;
  let renderedDraft = null;
  let unsubscribe = null;

  const errorText = () => planErrorText(plan.error);
  const renderDraft = (draft) => {
    const model = draftModel(draft.response, draft.body);
    summaryList.replaceChildren();
    for (const row of model.fields) {
      let value = row.value;
      if (row.key === 'cabin' && value) value = t(CABIN_TEXT[value] || '未知') + ' · ' + value;
      summaryList.append(
        node('dt', undefined, t(row.label)),
        node('dd', undefined, value || t('未指定')),
      );
    }
    const sourceKey = model.source === 'deterministic' || model.source === 'model' ? model.source : '';
    sourceLine.textContent =
      t('计划来源：') + t(SOURCE_TEXT[sourceKey || '']) + (model.model ? ' · ' + model.model : '');
    reasonLine.textContent = model.reason
      ? t('说明：') + (REASON_TEXT[model.reason] ? t(REASON_TEXT[model.reason]) : model.reason)
      : '';
    reasonLine.hidden = !model.reason;
    ignoredLine.textContent = model.ignored.length
      ? t('未采用的模型字段：') + model.ignored.join(', ')
      : '';
    ignoredLine.hidden = !model.ignored.length;
    unresolvedList.replaceChildren();
    for (const item of model.unresolved)
      unresolvedList.append(node('li', undefined, displayValue(item) || t('未知')));
    if (!model.unresolved.length) unresolvedList.append(node('li', undefined, t('无未解析实体')));
    unknownsList.replaceChildren();
    for (const item of model.unknowns)
      unknownsList.append(node('li', undefined, displayValue(item) || t('未知')));
    if (!model.unknowns.length) unknownsList.append(node('li', undefined, t('未报告未知项')));
    structuredBody.textContent = JSON.stringify(model.structured, null, 2);
    renderedDraft = draft;
  };
  const clearDraftView = () => {
    if (!renderedDraft && !summaryList.children.length) return;
    renderedDraft = null;
    summaryList.replaceChildren();
    sourceLine.textContent = '';
    reasonLine.textContent = '';
    reasonLine.hidden = true;
    ignoredLine.textContent = '';
    ignoredLine.hidden = true;
    unresolvedList.replaceChildren();
    unknownsList.replaceChildren();
    structuredBody.textContent = '';
  };

  const sync = () => {
    if (!active) return;
    const open = mode === 'home' ? !!plan.reviewOpen : true;
    host.hidden = !open;
    root.hidden = !open;
    if (!open) {
      wasOpen = false;
      return;
    }
    const canWrite = !!plan.canWrite();
    const busy = plan.busy;
    const submitting = plan.submitting;
    if (titleInput.value !== plan.title) titleInput.value = plan.title;
    if (originInput.value !== plan.origins) originInput.value = plan.origins;
    if (distanceInput.value !== plan.distance) distanceInput.value = plan.distance;
    const locked = !canWrite || busy;
    titleInput.disabled = locked;
    originInput.disabled = locked;
    distanceInput.disabled = locked;
    previewButton.disabled = locked;
    cancelButton.disabled = submitting;
    readOnly.hidden = canWrite;
    const validationField =
      plan.error?.kind === 'validation' && plan.error.field ? plan.error.field : '';
    for (const [key, input] of Object.entries(fieldInputs)) {
      input.setAttribute('aria-invalid', String(validationField === key));
    }
    const error = plan.error;
    const message = plan.previewing
      ? t('预览中…')
      : plan.submitting
        ? t('正在提交研究任务…')
        : errorText();
    feedback.textContent = message;
    feedback.dataset.error = String(!!error);
    root.setAttribute('aria-busy', String(busy));
    errorActions.hidden = !plan.uncertain;
    const draft = plan.draft;
    if (draft) {
      if (draft !== renderedDraft) renderDraft(draft);
    } else clearDraftView();
    reviewStep.hidden = !draft;
    discardButton.hidden = !draft;
    confirmButton.disabled = !plan.ready;
    const job = plan.job;
    jobBox.hidden = !job;
    if (job) {
      const statusLabel = STATUS_TEXT[job.status] ? t(STATUS_TEXT[job.status]) : job.status || t('未知');
      jobLine.textContent = [t('研究任务已创建'), job.id, statusLabel + (job.status ? ' (' + job.status + ')' : '')].join(
        ' · ',
      );
      jobBox.dataset.jobId = job.id;
      jobBox.dataset.status = job.status;
    } else {
      jobBox.dataset.jobId = '';
      jobBox.dataset.status = '';
    }
    if (open && !wasOpen && mode === 'home') {
      heading.focus?.({ preventScroll: true });
      root.scrollIntoView?.({ block: 'nearest' });
    }
    wasOpen = open;
  };

  previewButton.onclick = async () => {
    const draft = await plan.preview();
    if (!active) return;
    if (!draft && plan.error?.kind === 'validation' && plan.error.field) {
      const input = fieldInputs[plan.error.field];
      input?.focus?.({ preventScroll: true });
    }
  };
  confirmButton.onclick = async () => {
    if (!plan.ready) return;
    // Enter inside the confirm button can fire click twice before the busy
    // flag renders; ResearchPlan.submit rejects the second call and the
    // controller consumes the draft before the POST.
    const job = await plan.submit();
    if (!active) return;
    if (job) {
      onCreated(job);
      jobBox.focus?.({ preventScroll: true });
    }
    else if (plan.uncertain) uncertainLink.focus?.({ preventScroll: true });
  };
  cancelButton.onclick = () => {
    if (plan.submitting) return;
    if (onClose) onClose();
    else plan.closeReview();
  };
  discardButton.onclick = () => plan.discardPreview();

  unsubscribe = plan.subscribe(sync);
  sync();
  return {
    root,
    dispose() {
      active = false;
      unsubscribe?.();
      unsubscribe = null;
      root.remove?.();
    },
  };
}
