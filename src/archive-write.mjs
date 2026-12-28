// Single write boundary around StateStore and ServerStore.
//
// The underlying stores keep their own validation, navigator.locks, revision
// checks, prior-copy backup and multi-tab conflict detection. This boundary adds
// the two cross-mode guarantees those stores cannot know about:
//
//   1. an explicit capability check per operation (archive edits, research,
//      attachments, sync), so unsupported services are disabled independently;
//   2. a tenant binding check before a request and again before an async
//      result is applied, so a switch or revocation never writes one tenant's
//      data into another's view.
//
// It performs no storage, network or DOM access itself: the caller injects the
// store and the current session.

const CAPABILITIES = Object.freeze(['edits', 'research', 'attachments', 'sync']);

function denied(capability) {
  const error = Error('This archive does not allow ' + capability + ' in its current mode.');
  error.code = 'capability_disabled';
  error.capability = capability;
  return error;
}

function bindingChanged() {
  const error = Error('The workspace session changed; reload before continuing.');
  error.code = 'binding_changed';
  return error;
}

export class ArchiveWriteBoundary {
  #generation = 0;
  #binding = null;
  #sessionProvider = null;
  #onBindingLost = () => {};

  constructor({
    store,
    capabilities = null,
    binding = null,
    session = null,
    sessionProvider = null,
    allowRecovery = false,
    onBindingLost = () => {},
  } = {}) {
    if (!store) throw Error('ArchiveWriteBoundary requires a store.');
    this.store = store;
    this.capabilities = Object.freeze({
      edits: Boolean(capabilities?.edits),
      research: Boolean(capabilities?.research),
      attachments: Boolean(capabilities?.attachments),
      sync: Boolean(capabilities?.sync),
    });
    this.#binding = binding
      ? { workspace: String(binding.workspace || ''), session: String(binding.session || '') }
      : null;
    this.#sessionProvider = typeof sessionProvider === 'function' ? sessionProvider : () => session;
    this.allowRecovery = Boolean(allowRecovery);
    this.#onBindingLost = typeof onBindingLost === 'function' ? onBindingLost : () => {};
  }

  get generation() {
    return this.#generation;
  }

  get binding() {
    return this.#binding ? { ...this.#binding } : null;
  }

  allows(capability) {
    return CAPABILITIES.includes(capability) && this.capabilities[capability] === true;
  }

  require(capability) {
    if (!CAPABILITIES.includes(capability)) throw Error('Unknown archive capability: ' + capability);
    if (!this.allows(capability)) throw denied(capability);
  }

  invalidate() {
    this.#generation++;
  }

  bindingCurrent() {
    if (!this.#binding) return true;
    const session = this.#sessionProvider();
    return Boolean(
      this.#binding.workspace &&
        this.#binding.session &&
        session?.workspace?.id === this.#binding.workspace &&
        session?.session?.id === this.#binding.session,
    );
  }

  #checkBinding() {
    if (this.bindingCurrent()) return;
    this.#generation++;
    this.#onBindingLost();
    throw bindingChanged();
  }

  /** Raw bytes currently stored for a local archive, without parsing them. */
  readOriginal() {
    const storage = this.store?.storage;
    const key = this.store?.key;
    if (!storage || typeof storage.getItem !== 'function' || !key) return null;
    try {
      return storage.getItem(key);
    } catch {
      return null;
    }
  }

  /** Raw preserved copy left by a previous recovery, when the store has one. */
  readPreservedOriginal() {
    const storage = this.store?.storage;
    const key = this.store?.key;
    if (!storage || typeof storage.getItem !== 'function' || !key) return null;
    try {
      return storage.getItem(key + '.recovery-original');
    } catch {
      return null;
    }
  }

  async load() {
    const generation = this.#generation;
    this.#checkBinding();
    const state = await this.store.load();
    if (generation !== this.#generation) throw bindingChanged();
    this.#checkBinding();
    return state;
  }

  async saveLocked(state) {
    this.require('edits');
    const generation = this.#generation;
    this.#checkBinding();
    const saved = await this.store.saveLocked(state);
    if (generation !== this.#generation) throw bindingChanged();
    this.#checkBinding();
    return saved;
  }

  async recoverLocked() {
    if (!this.allows('edits') && !this.allowRecovery) this.require('edits');
    const generation = this.#generation;
    this.#checkBinding();
    const saved = await this.store.recoverLocked();
    if (generation !== this.#generation) throw bindingChanged();
    this.#checkBinding();
    return saved;
  }
}
