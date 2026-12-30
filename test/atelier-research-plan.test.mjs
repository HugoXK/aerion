import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ResearchPlan,
  PLAN_TITLE_MAX,
  planErrorText,
  draftModel,
  mountPlanReview,
  splitOrigins,
  validatePlanInput,
} from '../src/next/research-plan.mjs';
import { ResearchController } from '../src/next/research.mjs';
import { selectLanguage } from '../src/next/messages.mjs';

const airports = new Set(['HGH', 'PVG', 'HKG', 'LHR']);

class FakeElement {
  constructor(tag, ownerDocument) {
    this.tagName = String(tag).toUpperCase();
    this.ownerDocument = ownerDocument;
    this.attributes = new Map();
    this.dataset = {};
    this.children = [];
    this.parentNode = null;
    this.hidden = false;
    this.disabled = false;
    this.value = '';
    this.textContent = '';
    this.className = '';
    this.id = '';
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === 'id') this.id = String(value);
  }
  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }
  append(...nodes) {
    for (const node of nodes) {
      if (!node) continue;
      if (node.parentNode) node.parentNode.children = node.parentNode.children.filter((child) => child !== node);
      node.parentNode = this;
      this.children.push(node);
    }
  }
  replaceChildren(...nodes) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this.append(...nodes);
  }
  focus() {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
  scrollIntoView() {}
  remove() {
    if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((child) => child !== this);
    this.parentNode = null;
  }
}

function fakeDocument() {
  const document = { activeElement: null };
  document.createElement = (tag) => new FakeElement(tag, document);
  return document;
}

const all = (root, predicate) => {
  const found = [];
  const visit = (node) => {
    if (!node) return;
    if (predicate(node)) found.push(node);
    for (const child of node.children || []) visit(child);
  };
  visit(root);
  return found;
};
const byClass = (root, cls) =>
  all(root, (node) => String(node.className || '').split(/\s+/).includes(cls))[0];
const allText = (root) =>
  all(root, () => true)
    .map((node) => node.textContent || '')
    .join(' ');

const previewResponse = (overrides = {}) => ({
  source: 'deterministic',
  draft: {
    origins: ['HGH'],
    destination: ['HKG'],
    maxKm: 5000,
    targetVariant: 'B789',
    targetAirline: '',
    cabin: '',
    category: '',
    target: 1,
    text: '',
    unresolvedEntities: [],
    ...overrides,
  },
  unknowns: [],
  ignored: [],
  reason: null,
});

test('plan validation enforces title, origin and distance limits without guessing', () => {
  assert.equal(splitOrigins(' hgh, PVG，hgh ').join(','), 'HGH,PVG');
  assert.equal(validatePlanInput({ title: ' ', origins: 'HGH', distance: '5000', airports }).field, 'title');
  assert.equal(
    validatePlanInput({ title: 'a'.repeat(PLAN_TITLE_MAX + 1), origins: 'HGH', distance: '5000', airports }).key,
    '研究目标不能超过 160 字符。',
  );
  const missing = validatePlanInput({ title: 'Goal', origins: '', distance: '5000', airports });
  assert.equal(missing.ok, false);
  assert.equal(missing.field, 'origin');
  assert.equal(missing.key, '请填写始发机场。');
  assert.equal(validatePlanInput({ title: 'Goal', origins: 'ZZZ', distance: '5000', airports }).field, 'origin');
  assert.equal(
    validatePlanInput({ title: 'Goal', origins: 'HGH PVG HKG LHR NRT KIX', distance: '5000', airports }).field,
    'origin',
  );
  for (const distance of ['99', '20001', '1.5', 'abc'])
    assert.equal(validatePlanInput({ title: 'Goal', origins: 'HGH', distance, airports }).field, 'distance');
  for (const distance of ['100', '20000', '5000']) {
    const checked = validatePlanInput({ title: ' Goal ', origins: 'hgh, hgh', distance, airports });
    assert.equal(checked.ok, true);
    assert.deepEqual(checked.brief, { title: 'Goal', origins: ['HGH'], maxKm: Number(distance) });
  }
});

test('plan summary is human-readable and keeps structured details separate', () => {
  const response = previewResponse({
    unresolvedEntities: [{ kind: 'airport', code: 'ZZZ' }],
  });
  response.unknowns = [{ question: 'Is the route active?' }];
  response.ignored = ['maxKm'];
  response.reason = 'disabled';
  const model = draftModel(response, { title: 'Goal', origins: ['HGH'], maxKm: 5000 });
  const fields = Object.fromEntries(model.fields.map((row) => [row.key, row.value]));
  assert.equal(fields.title, 'Goal');
  assert.equal(fields.origins, 'HGH');
  assert.equal(fields.destination, 'HKG');
  assert.equal(fields.maxKm, '5000 km');
  assert.equal(fields.targetVariant, 'B789');
  assert.equal(fields.targetAirline, '');
  assert.deepEqual(model.unresolved, [{ kind: 'airport', code: 'ZZZ' }]);
  assert.deepEqual(model.unknowns, [{ question: 'Is the route active?' }]);
  assert.deepEqual(model.ignored, ['maxKm']);
  assert.equal(model.structured.reason, 'disabled');
  assert.equal(model.structured.draft.origins[0], 'HGH');
  assert.equal(JSON.stringify(model.fields).includes('"origins":'), false, 'fields are not raw JSON');
});

test('owner validates edits, consumes the draft once and preserves the brief on uncertainty', async () => {
  const calls = [];
  let failPost = false;
  const controller = new ResearchController(
    async (path, body) => {
      calls.push([path, body]);
      if (path === 'research/draft') return previewResponse();
      if (failPost) throw Object.assign(Error('network down'), { code: 'network' });
      return { id: 'job-1', status: 'queued' };
    },
    () => true,
  );
  const plan = new ResearchPlan({ controller, airports, canWrite: () => true });
  plan.beginHomeReview('Goal');
  assert.equal(plan.reviewOpen, true);
  assert.equal(await plan.preview(), null, 'missing origins does not call the API');
  assert.equal(calls.length, 0);
  assert.equal(plan.error.key, '请填写始发机场。');
  plan.setField('origin', 'HGH');
  assert.equal(plan.error, null, 'an edit clears the validation error');
  const draft = await plan.preview();
  assert.ok(draft);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'research/draft');
  assert.equal(plan.ready, true);
  plan.setField('title', 'Edited');
  assert.equal(plan.draft, null, 'an edit clears the reviewed draft');
  assert.equal(plan.ready, false);
  assert.equal(await plan.submit(), null, 'an edited plan cannot be confirmed');
  assert.equal(calls.length, 1);
  await plan.preview();
  const [first, second] = await Promise.all([plan.submit(), plan.submit()]);
  assert.equal(first.id, 'job-1');
  assert.equal(second, null, 'a repeated confirmation does not create another job');
  assert.equal(calls.filter(([path]) => path === 'research').length, 1);
  assert.deepEqual(plan.job, { id: 'job-1', status: 'queued' });

  plan.setField('title', 'Another goal');
  failPost = true;
  await plan.preview();
  const before = calls.length;
  assert.equal(await plan.submit(), null);
  assert.equal(plan.uncertain, true);
  assert.equal(plan.error.kind, 'submit');
  assert.equal(plan.title, 'Another goal', 'the editable brief survives an uncertain POST');
  assert.equal(plan.draft, null);
  const afterFailure = calls.length;
  assert.equal(await plan.submit(), null, 'the failed POST is not replayed');
  assert.equal(calls.length, afterFailure);
  assert.equal(calls.filter(([path]) => path === 'research').length, 2);

  plan.reset();
  assert.equal(plan.title, '');
  assert.equal(plan.origins, '');
  assert.equal(plan.distance, '5000');
  assert.equal(plan.job, null);
  assert.equal(plan.reviewOpen, false);
});

test('owner ignores late responses after a session reset and unresolved drafts cannot confirm', async () => {
  const calls = [];
  let rejectSubmit;
  const controller = new ResearchController(
    async (path) => {
      calls.push(path);
      if (path === 'research/draft')
        return previewResponse({ unresolvedEntities: [{ kind: 'airport', code: 'ZZZ' }] });
      return new Promise((_, reject) => {
        rejectSubmit = () => reject(Object.assign(Error('network down'), { code: 'network' }));
      });
    },
    () => true,
  );
  const plan = new ResearchPlan({ controller, airports, canWrite: () => true });
  plan.setBrief({ title: 'Goal', origins: 'HGH', distance: '5000' });
  await plan.preview();
  assert.equal(plan.draft.response.draft.unresolvedEntities.length, 1);
  assert.equal(plan.ready, false);
  assert.equal(await plan.submit(), null);
  assert.equal(calls.filter((path) => path === 'research').length, 0);

  let releasePreview;
  const lateController = new ResearchController(
    (path) => {
      if (path === 'research/draft')
        return new Promise((resolve) => {
          releasePreview = () => resolve(previewResponse());
        });
      return new Promise(() => {});
    },
    () => true,
  );
  const late = new ResearchPlan({ controller: lateController, airports, canWrite: () => true });
  late.setBrief({ title: 'Goal', origins: 'HGH', distance: '5000' });
  const previewing = late.preview();
  await Promise.resolve();
  late.reset();
  releasePreview();
  assert.equal(await previewing, null);
  assert.equal(late.draft, null);
  assert.equal(late.error, null);
  assert.equal(late.title, '');
});

test('review component keeps confirmation explicit, clears stale results and survives session reset', async () => {
  selectLanguage('zh');
  const calls = [];
  let draftOverride = {};
  let failPost = false;
  let releasePost;
  const controller = new ResearchController(
    (path) => {
      calls.push(path);
      if (path === 'research/draft') return Promise.resolve(previewResponse(draftOverride));
      if (failPost) return Promise.reject(Object.assign(Error('network down'), { code: 'network' }));
      return new Promise((resolve) => {
        releasePost = () => resolve({ id: 'job-42', status: 'queued' });
      });
    },
    () => true,
  );
  const plan = new ResearchPlan({ controller, airports, canWrite: () => true });
  const document = fakeDocument();
  const host = document.createElement('div');
  let closed = 0;
  const timeline = [];
  const view = mountPlanReview(host, {
    plan,
    mode: 'home',
    onClose: () => {
      closed++;
      plan.closeReview();
    },
    onTimeline: (jobId) => timeline.push(jobId),
  });
  const root = view.root;
  assert.equal(host.hidden, true, 'closed review is hidden');
  plan.beginHomeReview('Goal');
  assert.equal(host.hidden, false, 'home submit opens the inline editor');
  assert.equal(document.activeElement, byClass(root, 'plan-heading'));
  const fields = all(root, (node) => node.className === 'plan-field');
  const titleInput = fields[0].children[1];
  const originInput = fields[1].children[1];
  const distanceInput = fields[2].children[1];
  assert.equal(titleInput.value, 'Goal');
  assert.equal(originInput.value, '');
  assert.equal(distanceInput.value, '5000');
  const previewButton = byClass(root, 'plan-preview');
  const confirmButton = byClass(root, 'plan-confirm');
  const cancelButton = byClass(root, 'plan-cancel');
  const feedback = byClass(root, 'plan-feedback');
  const reviewStep = byClass(root, 'plan-review-step');
  const summaryList = byClass(root, 'plan-summary');
  assert.equal(confirmButton.disabled, true);
  assert.equal(reviewStep.hidden, true);

  await previewButton.onclick();
  assert.equal(calls.length, 0, 'invalid origin makes no request');
  assert.equal(feedback.dataset.error, 'true');
  assert.equal(feedback.textContent, '请填写始发机场。');
  assert.equal(document.activeElement, originInput, 'missing origin focuses its input');
  assert.equal(originInput.getAttribute('aria-invalid'), 'true');

  originInput.value = 'HGH';
  originInput.oninput();
  draftOverride = { unresolvedEntities: [{ kind: 'airport', code: 'ZZZ' }] };
  await previewButton.onclick();
  assert.equal(calls[0], 'research/draft');
  assert.equal(reviewStep.hidden, false);
  assert.equal(confirmButton.disabled, true, 'unresolved entities disable confirmation');
  assert.ok(allText(reviewStep).includes('机场 · ZZZ'));
  assert.equal(summaryList.children.length > 0, true);
  assert.equal(allText(summaryList).includes('"origins"'), false, 'summary is not raw JSON');
  const details = byClass(root, 'plan-structured');
  assert.equal(details.tagName, 'DETAILS');
  const structured = byClass(root, 'plan-structured-body');
  assert.ok(structured.textContent.includes('"origins"'));
  assert.equal(allText(byClass(root, 'plan-unknowns')).includes('未报告未知项'), true);

  titleInput.value = 'Edited goal';
  titleInput.oninput();
  assert.equal(reviewStep.hidden, true, 'editing hides stale results');
  assert.equal(summaryList.children.length, 0);
  assert.equal(confirmButton.disabled, true);
  assert.equal(plan.draft, null);

  draftOverride = {};
  await previewButton.onclick();
  assert.equal(confirmButton.disabled, false);
  const firstClick = confirmButton.onclick();
  const secondClick = confirmButton.onclick();
  await Promise.resolve();
  assert.equal(calls.filter((path) => path === 'research').length, 1, 'repeated confirm clicks create one job');
  releasePost();
  await Promise.all([firstClick, secondClick]);
  assert.equal(calls.filter((path) => path === 'research').length, 1);
  const jobBox = byClass(root, 'plan-success');
  assert.equal(jobBox.hidden, false);
  assert.equal(jobBox.dataset.jobId, 'job-42');
  assert.equal(jobBox.dataset.status, 'queued');
  assert.ok(allText(jobBox).includes('job-42'));
  const jobLink = byClass(jobBox, 'plan-timeline-link');
  assert.equal(jobLink.href, '#/explore');
  jobLink.onclick({ preventDefault() {} });
  assert.deepEqual(timeline, ['job-42']);

  plan.beginHomeReview('Cancel me');
  assert.equal(plan.draft, null);
  cancelButton.onclick();
  assert.equal(closed, 1);
  assert.equal(host.hidden, true, 'cancelling review stays in place without navigating');
  assert.equal(calls.filter((path) => path === 'research').length, 1);

  plan.beginHomeReview('Uncertain goal');
  plan.setField('origin', 'HGH');
  failPost = true;
  await previewButton.onclick();
  assert.equal(confirmButton.disabled, false);
  await confirmButton.onclick();
  assert.equal(plan.uncertain, true);
  assert.equal(plan.title, 'Uncertain goal');
  assert.equal(feedback.textContent, '提交结果未确认。请先查看研究任务列表，确认没有创建任务后再重试。');
  const errorActions = byClass(root, 'plan-error-actions');
  assert.equal(errorActions.hidden, false);
  const retryLink = byClass(errorActions, 'plan-timeline-link');
  retryLink.onclick({ preventDefault() {} });
  assert.deepEqual(timeline, ['job-42', null]);
  assert.equal(plan.draft, null);
  assert.equal(confirmButton.disabled, true);

  const readOnlyController = new ResearchController(async () => previewResponse(), () => false);
  const readOnlyPlan = new ResearchPlan({ controller: readOnlyController, airports, canWrite: () => false });
  readOnlyPlan.openReview();
  const readOnlyHost = document.createElement('div');
  const readOnlyView = mountPlanReview(readOnlyHost, { plan: readOnlyPlan, mode: 'home' });
  const roRoot = readOnlyView.root;
  assert.equal(byClass(roRoot, 'plan-preview').disabled, true);
  assert.equal(byClass(roRoot, 'plan-confirm').disabled, true);
  assert.equal(byClass(roRoot, 'plan-readonly').hidden, false);
  const roFields = all(roRoot, (node) => node.className === 'plan-field');
  assert.deepEqual(
    roFields.map((field) => field.children[1].disabled),
    [true, true, true],
  );
  view.dispose();
  readOnlyView.dispose();
});

test('direct history clears old evidence on edit, late response and disposal', async () => {
  const { mountRouteHistory } = await import('../src/next/route-history.mjs');
  let resolve;
  const request = (path, { goal }) => {
    assert.equal(path, 'plan');
    assert.equal(goal.historyOnly, true);
    return new Promise(done => {
      resolve = () => done({
        format: 'aerion-direct-history-v1', goal,
        pack: { source: { semantics: 'observed', name: 'fixture', version: 'v1' }, matchingMonths: [] },
        history: { status: 'outside_us_scope', segments: [] },
      });
    });
  };
  const { root, dispose } = mountRouteHistory({
    request, doc: fakeDocument(), airports: new Set(['PVG', 'ICN']), locale: 'en', canResearch: () => true,
  });
  const form = root.children.find(child => child.tagName === 'FORM');
  const fields = byClass(form, 'plan-fields');
  const values = ['PVG', 'ICN', '2027-01-01', '2027-01-31'];
  fields.children.forEach((field, i) => { field.children[0].value = values[i]; });
  const submit = () => form.onsubmit({ preventDefault() {} });
  const status = byClass(form, 'plan-feedback');
  const results = byClass(form, 'plan-history-results');
  const first = submit();
  const stale = resolve;
  form.oninput();
  const second = submit();
  resolve();
  await second;
  assert.match(status.textContent, /outside the US/);
  assert.ok(results.children.length);
  form.oninput();
  stale();
  await first;
  assert.equal(results.children.length, 0);
  const third = submit();
  dispose();
  resolve();
  await third;
  assert.equal(status.textContent, '');
  assert.equal(results.children.length, 0);
});

test('an explicit quota refusal neither reconciles nor suggests uncertain delivery', async () => {
  const calls = [];
  const controller = new ResearchController(async path => {
    calls.push(path);
    if (path === 'research/draft') return previewResponse();
    throw Object.assign(new Error('quota'), { status: 409, code: 'plan_quota_exhausted' });
  }, () => true);
  const plan = new ResearchPlan({controller, airports, canWrite: () => true});
  plan.beginHomeReview('Goal');
  plan.setField('origin', 'HGH');
  await plan.preview();
  assert.equal(await plan.submit(), null);
  assert.equal(plan.uncertain, false);
  assert.match(planErrorText(plan.error), /未创建新任务|No new job/);
  assert.deepEqual(calls, ['research/draft', 'research']);
});

test('an unrelated job cannot resolve a lost acknowledgement', async () => {
  const calls = [];
  const controller = new ResearchController(async (path, body) => {
    calls.push([path, body]);
    if (path === 'research/draft') return previewResponse();
    if (path === 'research') throw new Error('interrupted');
    return { id: 'another-job' };
  }, () => true);
  await controller.preview({title: 'Goal', origins: ['HGH']});
  await assert.rejects(controller.submit(), /interrupted/);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2], ['research/' + calls[1][1].submissionId, undefined]);
});
