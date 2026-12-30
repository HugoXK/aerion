// No DOM, browser storage, synthetic data or external providers.
// The repository and all domain mutations are injected by production bootstrap.
export class ArchiveController {
  #state = null;
  #epoch = 0;
  #generation = 0;
  #busy = false;
  #preview = null;
  #parseNonce = 0;
  constructor({ repository, domain, canWrite, canRestore = () => false, onChange = () => {}, onInvalidate = () => {} }) {
    Object.assign(this, { repository, domain, canWrite, canRestore, onChange, onInvalidate });
  }
  get state() {
    return this.#state;
  }
  get busy() {
    return this.#busy;
  }
  get epoch() {
    return this.#epoch;
  }
  get preview() {
    return this.#preview;
  }
  #emit() {
    this.onChange();
  }
  invalidate() {
    this.#generation++;
    this.#parseNonce++;
    this.#state = null;
    this.#preview = null;
    this.#epoch++;
    this.onInvalidate();
    this.#emit();
  }
  async load() {
    if (this.#busy) throw new Error('An archive operation is in progress.');
    const generation = this.#generation;
    this.#busy = true;
    this.#emit();
    try {
      const state = await this.repository.load();
      if (generation !== this.#generation) throw new Error('Session changed.');
      this.#state = state;
      this.#preview = null;
      this.#epoch++;
      return state;
    } finally {
      this.#busy = false;
      this.#emit();
    }
  }
  #assertWrite() {
    if (!this.#state) throw new Error('Archive is not available.');
    if (!this.canWrite()) throw new Error('Read-only or signed out.');
    if (this.#busy) throw new Error('An archive operation is in progress.');
  }
  async parse(text, isCurrent = () => true) {
    this.#assertWrite();
    const epoch = this.#epoch,
      generation = this.#generation,
      nonce = ++this.#parseNonce;
    const parsed = await this.domain.parse(text);
    if (!isCurrent() || nonce !== this.#parseNonce || epoch !== this.#epoch || generation !== this.#generation || this.#busy)
      throw new Error('Archive changed; parse again.');
    this.#preview = { parsed, plan: this.domain.plan(this.#state, parsed), epoch };
    this.#emit();
    return this.#preview;
  }
  choose(index, field, value) {
    this.#assertWrite();
    if (!this.#preview || this.#preview.epoch !== this.#epoch) throw new Error('Preview expired.');
    if (!this.domain.choose(this.#preview.parsed, index, field, value)) throw new Error('Invalid candidate.');
    this.#preview = { ...this.#preview, plan: this.domain.plan(this.#state, this.#preview.parsed) };
    this.#emit();
  }
  clearPreview() {
    this.#parseNonce++;
    if (this.#preview) {
      this.#preview = null;
      this.#emit();
    }
  }
  async #mutate(expectedEpoch, operation, restoring = false) {
    this.#assertWrite();
    if (expectedEpoch !== this.#epoch) throw new Error('Archive changed; review again.');
    const generation = this.#generation,
      previous = this.#state;
    this.#busy = true;
    this.#emit();
    try {
      const result = await operation(previous);
      if (generation !== this.#generation || expectedEpoch !== this.#epoch || !this.canWrite())
        throw new Error('Session or archive changed.');
      if (result.state === previous) return result;
      // Restoring an already validated local backup preserves its audit and
      // mission history verbatim. Replaying these as fresh edits would not.
      if (restoring && !this.canRestore()) throw new Error('Local restore unavailable.');
      const next = restoring ? result.state : this.domain.finalize(previous, result.state);
      let committed;
      try {
        if (restoring && result.writes?.length) {
          const { stageFiles } = await import('./device-files.mjs');
          committed = await stageFiles(result.writes, async () => {
            if (!this.canRestore() || !this.canWrite() || generation !== this.#generation ||
                expectedEpoch !== this.#epoch) throw new Error('Archive changed during restore.');
            return this.repository.saveLocked(next);
          }, this.repository.device);
          delete result.writes;
        } else committed = await this.repository.saveLocked(next);
      } catch (error) {
        // Ambiguous network outcome: never automatically retry a mutation.
        // A fresh read is required, even when the server actually committed.
        this.invalidate();
        throw new Error('Save not confirmed. Reload the archive before retrying. ' + error.message);
      }
      if (generation !== this.#generation) throw new Error('Session changed after saving.');
      this.#state = committed;
      this.#epoch++;
      this.#preview = null;
      return result;
    } finally {
      this.#busy = false;
      this.#emit();
    }
  }
  async verify(action, items, value, epoch) {
    if (this.#preview) throw new Error('Finish itinerary review first.');
    return this.#mutate(epoch, state => this.domain.verify(state, action, items, value));
  }
  async changeMemory(action, input, expectedEpoch) {
    if (this.#preview) throw new Error('Finish the current itinerary review first.');
    return this.#mutate(expectedEpoch, state => this.domain.changeMemory(state, action, input));
  }
  async addWish(input, expectedEpoch) {
    if (this.#preview) throw new Error('Finish the current itinerary review first.');
    return this.#mutate(expectedEpoch, state => this.domain.addWish(state, input));
  }
  async removeWish(id, expectedEpoch) {
    if (this.#preview) throw new Error('Finish the current itinerary review first.');
    return this.#mutate(expectedEpoch, state => this.domain.removeWish(state, id));
  }
  async file(expectedEpoch, reviewed = this.#preview) {
    const preview = this.#preview;
    if (!preview || preview !== reviewed || preview.epoch !== expectedEpoch) throw new Error('Preview expired.');
    return this.#mutate(expectedEpoch, (state) => this.domain.file(state, preview.plan));
  }
  async addOccurrences(items, epoch) {
    if (this.#preview) throw Error('Finish itinerary review first.');
    return this.#mutate(epoch, state => this.domain.addOccurrences(state, items));
  }
  async fillReviewed(items, epoch) {
    if (this.#preview) throw Error('Finish itinerary review first.');
    return this.#mutate(epoch, state => this.domain.fillReviewed(state, items));
  }
  async saveTickets(rows, expectedEpoch) {
    if (this.#preview) throw Error('Finish itinerary review first.');
    return this.#mutate(expectedEpoch, state => this.domain.saveTickets(state, rows));
  }
  async changeFlight(command, expectedEpoch) {
    this.#assertWrite();
    if (this.#preview) throw new Error('Finish the current itinerary review first.');
    if (expectedEpoch !== this.#epoch) throw new Error('Archive changed; review again.');
    // Validate before the busy render so field errors leave the editor intact.
    const result = this.domain.changeFlight(this.#state, command);
    if (result.state === this.#state) return result;
    return this.#mutate(expectedEpoch, () => result);
  }
  canManageFiles() {
    const f = this.repository.files;
    return this.canWrite() && (this.canRestore() || !!f && (f.binding
      ? ['owner', 'editor'].includes(f.role) : f.role === 'local'));
  }
  async attachFile(legId, file, epoch, active = () => true) {
    const { saveLegAttachment } = await import('../attachment-save.mjs');
    const { insertDeviceBlob } = await import('../artefacts.mjs');
    this.#assertWrite();
    if (!file?.size || this.#preview || epoch !== this.#epoch || !this.canManageFiles())
      throw new Error('Select a nonempty file in the current archive.');
    const { binding, role = 'local', uploadBound } = this.repository.files || {};
    const state = this.#state;
    const current = () => active() && this.canManageFiles() && epoch === this.#epoch;
    this.#busy = true;
    this.#emit();
    let attempted = false;
    try {
      const result = await saveLegAttachment({
        state, legId, file, current, preventDuplicate: true, role, binding, mode: binding ? 'hosted' : 'device', uploadBound: binding ? uploadBound : undefined,
        device: { put: this.repository.device?.insert || insertDeviceBlob, remove: this.repository.device?.remove },
        repository: {
          load: () => this.repository.load(),
          saveLocked: next => {
            attempted = true;
            if (!current()) throw new Error('Archive changed.');
            return this.repository.saveLocked(this.domain.finalize(state, next));
          },
        },
      });
      if (!current()) throw new Error('Reload the archive.');
      this.#state = result.state;
      this.#epoch++;
      return result.metadata;
    } catch (error) {
      // Reconciliation may have refreshed the underlying storage snapshot.
      if (attempted) this.invalidate();
      throw error;
    } finally {
      this.#busy = false;
      this.#emit();
    }
  }
  async detachFile(legId, id, epoch) {
    const { artifactsForLeg, withoutAttachment, deleteDeviceBlob } = await import('../artefacts.mjs');
    if (!this.canManageFiles() || this.#preview || !artifactsForLeg(this.#state, legId).some(a => a.id === id))
      throw new Error('Attachment unavailable.');
    await this.#mutate(epoch, state => ({ state: withoutAttachment(state, id) }));
    // A validation error (e.g. evidence still in use) must leave the bytes intact.
    const binding = this.repository.files?.binding;
    if (!binding) return (this.repository.device?.remove || deleteDeviceBlob)(id);
    const { deleteHostedArtefact } = await import('../workspace-api.mjs');
    try { await deleteHostedArtefact(id, { binding, requireUnlinked: true }); }
    catch (error) {
      if (error.status !== 404) throw Object.assign(new Error('File cleanup unconfirmed'), { code: 'cleanup' });
    }
  }
  async commitFile(review, expectedEpoch) {
    const { materialize } = await import('./archive-tools.mjs');
    this.#assertWrite();
    if (this.#preview || expectedEpoch !== this.#epoch) throw new Error('Archive changed; review again.');
    const result = materialize(this.#state, review, this.canRestore());
    if (result.state === this.#state) return result;
    return this.#mutate(expectedEpoch, () => result, result.outcome === 'restore');
  }
  async decide(id, action, expectedEpoch) {
    if (!['approve', 'reject', 'rebase'].includes(action)) throw new Error('Unsupported decision.');
    return this.#mutate(expectedEpoch, (state) => this.domain.decide(state, id, action));
  }
  async setItem(id, index, status, expectedEpoch) {
    if (!['proposed', 'rejected'].includes(status)) throw new Error('Unsupported item status.');
    return this.#mutate(expectedEpoch, (state) => this.domain.setItem(state, id, index, status));
  }
}
