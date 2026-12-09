export class StateStore {
  constructor(storage, key, validate) {
    this.storage = storage;
    this.key = key;
    this.validate = validate;
    this.snapshot = null;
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
    if (current !== null) this.storage.setItem(this.key + '.previous', current);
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
