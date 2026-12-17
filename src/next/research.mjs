// Existing Research Runtime is the sole authority for results and progress.
export class ResearchController {
  #epoch = 0;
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
  invalidate() {
    this.#epoch++;
    this.#draft = null;
  }
  async #run(fn) {
    if (!this.canWrite()) throw Error('Read-only or signed out.');
    if (this.#busy) throw Error('Research operation in progress.');
    const epoch = this.#epoch;
    this.#busy = true;
    try {
      const value = await fn();
      if (epoch !== this.#epoch) throw Error('Session changed.');
      return value;
    } finally {
      this.#busy = false;
    }
  }
  async preview(brief) {
    this.#draft = null;
    const epoch = this.#epoch;
    const response = await this.#run(() => this.api('research/draft', brief));
    if (epoch !== this.#epoch) throw Error('Session changed.');
    const d = response.draft;
    if (!d || !Array.isArray(d.origins)) throw Error('Invalid research draft.');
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
    return this.#draft;
  }
  async submit() {
    const d = this.#draft;
    if (!d) throw Error('Review a plan first.');
    if (d.response.draft.unresolvedEntities?.length)
      throw Error('Unresolved entities; correct the plan first.');
    this.#draft = null;
    return this.#run(() => this.api('research', d.body));
  }
  async action(id, action) {
    if (!['cancel', 'retry'].includes(action)) throw Error('Unsupported action.');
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
