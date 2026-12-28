function scrubBackup(raw) {
  try {
    const value = JSON.parse(raw);
    if (value && typeof value === 'object' && !Array.isArray(value) && ('memory' in value || 'entityFacts' in value)) {
      const copy = {...value};
      if ('memory' in copy) copy.memory = [];
      if ('entityFacts' in copy) copy.entityFacts = [];
      return JSON.stringify(copy);
    }
  } catch {}
  return raw;
}
export class StateStore {
  constructor(storage, key, validate) {
    this.storage = storage;
    this.key = key;
    this.validate = validate;
    this.snapshot = null;
  }
  async exclusive(action) {
    if (!globalThis.navigator?.locks) throw Error('此浏览器不支持安全写入，请在 HTTPS 或 localhost 使用新版浏览器');
    return navigator.locks.request(this.key + '.write', {mode:'exclusive'}, action);
  }
  async saveLocked(value) {
    const expected = this.snapshot;
    return this.exclusive(() => {
      if (this.snapshot !== expected) throw Error('当前页面已有更新，请重试');
      return this.save(value);
    });
  }
  async recoverLocked() {
    return this.exclusive(() => this.recover());
  }
  load() {
    const raw = this.storage.getItem(this.key);
    const value = raw === null ? null : this.validate(JSON.parse(raw));
    this.snapshot = raw;
    return value;
  }
  save(value) {
    const checked = this.validate(value);
    const current = this.storage.getItem(this.key);
    if (current !== this.snapshot) throw Error('另一个页面已更新档案，请刷新后重试；当前表单仍保留');
    const encoded = JSON.stringify(checked);
    // Backup must succeed before replacement; quota errors leave the primary unchanged.
    // Personal memory and archive entity facts are never retained in the browser backup.
    if (current !== null) this.storage.setItem(this.key + '.previous', scrubBackup(current));
    this.storage.setItem(this.key, encoded);
    this.snapshot = encoded;
    return checked;
  }
  recover() {
    const raw = this.storage.getItem(this.key + '.previous');
    if (raw === null) throw Error('没有可恢复的上一份存档');
    const checked = this.validate(JSON.parse(raw));
    const current = this.storage.getItem(this.key);
    // Preserve corrupted original for manual recovery; never silently discard it.
    if (current !== null) this.storage.setItem(this.key + '.recovery-original', current);
    const encoded = JSON.stringify(checked);
    this.storage.setItem(this.key, encoded);
    this.snapshot = encoded;
    return checked;
  }
}
