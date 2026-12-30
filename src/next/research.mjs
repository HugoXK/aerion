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
    // A confirmation is scoped to this single reviewed draft, never to its
    // text. Two intentional confirmations of the same brief remain distinct.
    const submissionId = globalThis.crypto?.randomUUID?.();
    const session = this.#sessionEpoch;
    const operation = this.#operationEpoch;
    return this.#run(async () => {
      try {
        const job = await this.api('research', { ...d.body, submissionId });
        if (!job?.id) throw failure('invalid-response', 'Missing research job.');
        return job;
      } catch (error) {
        // A lost acknowledgement is ambiguous. Read once using the same
        // session binding. Never repeat the POST or guess by title or time.
        if (!submissionId || (error.status >= 400 && error.status < 500) ||
            session !== this.#sessionEpoch || operation !== this.#operationEpoch || !this.canWrite()) throw error;
        let saved;
        try {
          saved = await this.get(submissionId);
        } catch (readError) {
          if ([401, 403].includes(readError.status)) throw readError;
          throw error;
        }
        if (saved?.id !== submissionId) throw error;
        return saved;
      }
    }, { draftOperation: true });
  }
  // Typed payload specs for every server-supported action. The allowlist is
  // derived from server/service.py action(): fields, types, ranges and the
  // shape of the value sent to the server. Nothing outside this table can be
  // sent, and every field is validated client-side before the request, so a
  // server 409 or 400 stays a typed refusal rather than a silent no-op.
  static #ACTIONS = {
    cancel: { fields: {} },
    retry: { fields: {} },
    select: {
      fields: {
        airport: { type: 'string', required: true, test: (v) => /^[A-Za-z]{3,4}$/.test(v) },
      },
    },
    review: {
      fields: {
        review: { type: 'string', required: true, test: (v) => v.trim().length >= 1 && v.trim().length <= 2000 },
      },
    },
    evidence: {
      fields: {
        url: {
          type: 'string',
          required: true,
          test: (v) => /^https:\/\/\S+$/i.test(v) && v.length <= 2000,
        },
        claim: {
          type: 'string',
          required: true,
          test: (v) => v.trim().length >= 1 && v.trim().length <= 1500,
        },
      },
    },
    schedule: {
      fields: {
        enabled: { type: 'boolean', required: true },
        intervalSeconds: {
          type: 'number',
          required: false,
          integer: true,
          min: 60,
          max: 86400,
        },
      },
    },
  };
  #validatePayload(action, payload) {
    const spec = Object.hasOwn(ResearchController.#ACTIONS, action) ? ResearchController.#ACTIONS[action] : null;
    if (!spec) throw failure('unsupported', 'Unsupported action.');
    const body = { action };
    for (const [name, rule] of Object.entries(spec.fields)) {
      const value = payload?.[name];
      if (value === undefined || value === null || value === '') {
        if (rule.required) throw failure('invalid-payload', `Missing ${name} for ${action}.`);
        continue;
      }
      if (rule.type === 'boolean') {
        if (typeof value !== 'boolean') throw failure('invalid-payload', `${name} must be a boolean.`);
      } else if (rule.type === 'number') {
        if (typeof value !== 'number' || (rule.integer && !Number.isSafeInteger(value)))
          throw failure('invalid-payload', `${name} must be an integer.`);
        if (rule.min !== undefined && value < rule.min) throw failure('invalid-payload', `${name} must be >= ${rule.min}.`);
        if (rule.max !== undefined && value > rule.max) throw failure('invalid-payload', `${name} must be <= ${rule.max}.`);
      } else if (rule.type === 'string') {
        if (typeof value !== 'string') throw failure('invalid-payload', `${name} must be a string.`);
        if (rule.test && !rule.test(value)) throw failure('invalid-payload', `${name} is not valid for ${action}.`);
      }
      if (rule.required || value !== undefined) body[name] = value;
    }
    for (const key of Object.keys(payload || {})) {
      // Object.hasOwn, not `in`: a payload key named after an Object.prototype
      // member (constructor, toString, an own __proto__ from JSON) must reject
      // as unknown like any other, not slip through the spec's prototype chain.
      if (!Object.hasOwn(spec.fields, key) && key !== 'action')
        throw failure('invalid-payload', `Unknown field ${key} for ${action}.`);
    }
    return body;
  }
  async action(id, action, payload = {}) {
    if (!this.canWrite()) throw failure('read-only', 'Read-only or signed out.');
    if (typeof id !== 'string' || !id) throw failure('invalid-payload', 'A research id is required.');
    const body = this.#validatePayload(action, payload);
    // The server is the authority on state; the client allowlist only stops
    // junk from leaving the browser. 409 responses surface as typed refusals.
    return this.#run(() => this.api('research/' + encodeURIComponent(id), body));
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
