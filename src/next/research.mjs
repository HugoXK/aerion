// Existing Research Runtime is the sole authority for results and progress.
// A preview draft is consumed before the creation request leaves the client,
// so an interrupted or uncertain POST is never replayed automatically. Late
// responses are discarded by both the session epoch and the draft operation
// epoch; every guard failure carries a machine-readable code.
function failure(code, message) {
  const error = Error(message);
  error.code = code;
  return error;
}
export class ResearchController {
  #sessionEpoch = 0;
  #operationEpoch = 0;
  #draftGeneration = 0;
  #busy = false;
  #draft = null;
  constructor(api, canWrite) {
    this.api = api;
    this.canWrite = canWrite;
  }
  get busy() {
    return this.#busy;
  }
  get draft() {
    return this.#draft;
  }
  get draftGeneration() {
    return this.#draftGeneration;
  }
  invalidate() {
    this.#sessionEpoch++;
    this.#operationEpoch++;
    this.#draft = null;
    this.#draftGeneration++;
  }
  discardDraft() {
    this.#operationEpoch++;
    this.#draft = null;
    this.#draftGeneration++;
  }
  async #run(fn, { draftOperation = false } = {}) {
    if (!this.canWrite()) throw failure('read-only', 'Read-only or signed out.');
    if (this.#busy) throw failure('busy', 'Research operation in progress.');
    const session = this.#sessionEpoch;
    const operation = this.#operationEpoch;
    this.#busy = true;
    try {
      const value = await fn();
      if (session !== this.#sessionEpoch) throw failure('session', 'Session changed.');
      if (draftOperation && operation !== this.#operationEpoch)
        throw failure('superseded', 'Plan changed; review the plan again.');
      return value;
    } catch (error) {
      if (session !== this.#sessionEpoch) throw failure('session', 'Session changed.');
      if (draftOperation && operation !== this.#operationEpoch)
        throw failure('superseded', 'Plan changed; review the plan again.');
      throw error;
    } finally {
      this.#busy = false;
    }
  }
  async preview(brief) {
    this.discardDraft();
    const response = await this.#run(() => this.api('research/draft', brief), { draftOperation: true });
    const d = response?.draft;
    if (!d || !Array.isArray(d.origins)) throw failure('invalid-draft', 'Invalid research draft.');
    this.#draft = {
      response,
      body: {
        ...brief,
        origins: d.origins,
        destination: d.destination,
        maxKm: d.maxKm,
        targetVariant: d.targetVariant,
        targetAirline: d.targetAirline,
        cabin: d.cabin,
        category: d.category,
        text: d.text,
      },
    };
    this.#draftGeneration++;
    return this.#draft;
  }
  async submit() {
    if (!this.canWrite()) throw failure('read-only', 'Read-only or signed out.');
    const d = this.#draft;
    if (!d) throw failure('no-draft', 'Review a plan first.');
    if (d.response.draft.unresolvedEntities?.length)
      throw failure('unresolved', 'Unresolved entities; correct the plan first.');
    if (this.#busy) throw failure('busy', 'Research operation in progress.');
    // Consume the draft and invalidate older draft operations before the POST.
    // A second click, Enter or refresh sees no draft and cannot replay the POST.
    this.#draft = null;
    this.#draftGeneration++;
    this.#operationEpoch++;
    return this.#run(() => this.api('research', d.body), { draftOperation: true });
  }
  async action(id, action) {
    if (!['cancel', 'retry'].includes(action)) throw failure('unsupported', 'Unsupported action.');
    return this.#run(() => this.api('research/' + encodeURIComponent(id), { action }));
  }
  list() {
    return this.api('research');
  }
  get(id) {
    return this.api('research/' + encodeURIComponent(id));
  }
  events(id) {
    return this.api('research/' + encodeURIComponent(id) + '/events?limit=50');
  }
}
