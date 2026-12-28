// Personal aviation memory: the traveller's own authorised preferences and
// research history, kept in the archive. Every item has a source and an
// updatedAt; an item can be edited, exported or deleted. A one-off trip
// request is refused rather than promoted into a permanent preference, and
// nothing here counts toward a collection, a statistic or a share card.
export const MEMORY_FORMAT = 'aerion-memory-v1';

export const MEMORY_KINDS = Object.freeze([
  { id: 'home_airport', label: '常用出发机场', group: 'place' },
  { id: 'positioning_range', label: '可接受定位范围', group: 'place' },
  { id: 'cabin_preference', label: '舱位偏好', group: 'preference' },
  { id: 'seat_preference', label: '座位偏好', group: 'preference' },
  { id: 'alliance_preference', label: '联盟偏好', group: 'preference' },
  { id: 'carrier_preference', label: '承运人偏好', group: 'preference' },
  { id: 'experienced_type', label: '体验过的机型', group: 'experience' },
  { id: 'wished_type', label: '想体验的机型', group: 'wish' },
  { id: 'experienced_cabin', label: '体验过的舱位', group: 'experience' },
  { id: 'wished_cabin', label: '想体验的舱位', group: 'wish' },
  { id: 'budget', label: '预算', group: 'constraint' },
  { id: 'holiday', label: '假期', group: 'constraint' },
  { id: 'connection_time', label: '可接受衔接时间', group: 'constraint' },
  { id: 'tradeoff', label: '权衡取舍', group: 'tradeoff' },
  { id: 'research_history', label: '研究记录', group: 'history' },
]);

export const MEMORY_LABELS = Object.freeze(Object.fromEntries(MEMORY_KINDS.map(kind => [kind.id, kind.label])));
const KINDS = new Set(MEMORY_KINDS.map(kind => kind.id));
const SOURCE_KINDS = new Set(['user', 'import', 'evidence', 'agent']);
const MAX_VALUE = 500;

export class MemoryError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'MemoryError';
    this.code = code;
  }
}

const text = value => typeof value === 'string' ? value.trim() : '';
const nowOf = options => options?.now || new Date().toISOString();
const newId = () => 'mem_' + (globalThis.crypto?.randomUUID?.() || (Date.now().toString(36) + Math.random().toString(36).slice(2)));

function normalizeSource(source) {
  if (typeof source === 'string' && source.trim()) return { kind: 'import', ref: source.trim().slice(0, 200) };
  if (!source || typeof source !== 'object' || Array.isArray(source)) return { kind: 'user' };
  const kind = SOURCE_KINDS.has(source.kind) ? source.kind : 'user';
  const ref = text(source.ref).slice(0, 200);
  return ref ? { kind, ref } : { kind };
}

function normalizeValue(kind, value) {
  const clean = text(value);
  if (!clean) throw new MemoryError('value_required', '请填写记忆内容。');
  if (clean.length > MAX_VALUE) throw new MemoryError('value_too_long', '记忆内容最多 500 个字符。');
  return clean;
}

function normalizeNumber(number) {
  if (number === undefined || number === null || number === '') return undefined;
  const parsed = typeof number === 'string' ? Number(number.trim()) : number;
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 1000000) {
    throw new MemoryError('number_invalid', '数值必须是 0 到 1000000 的整数。');
  }
  return parsed;
}

function normalizeScope(scope) {
  if (scope === undefined || scope === null || scope === '') return 'permanent';
  if (scope === 'trip') throw new MemoryError('one_off_not_permanent', '一次性的行程请求不会成为长期偏好。');
  if (scope !== 'permanent') throw new MemoryError('scope_invalid', '记忆范围只能是长期或单次行程。');
  return 'permanent';
}

function normalize(item, { now, id } = {}) {
  if (!item || typeof item !== 'object') throw new MemoryError('item_invalid', '记忆条目必须是对象。');
  const kind = text(item.kind);
  if (!KINDS.has(kind)) throw new MemoryError('kind_invalid', '不支持这种记忆类型。');
  const value = normalizeValue(kind, item.value);
  const number = normalizeNumber(item.number);
  const source = normalizeSource(item.source);
  const scope = normalizeScope(item.scope);
  if (item.oneOff === true) throw new MemoryError('one_off_not_permanent', '一次性的行程请求不会成为长期偏好。');
  const updatedAt = item.updatedAt && !Number.isNaN(Date.parse(item.updatedAt)) ? item.updatedAt : (now || new Date().toISOString());
  const result = {
    id: id || (text(item.id) || newId()),
    kind,
    value,
    scope,
    source,
    updatedAt,
  };
  if (item.createdAt && !Number.isNaN(Date.parse(item.createdAt))) result.createdAt = item.createdAt;
  if (number !== undefined) result.number = number;
  if (typeof item.adopted === 'boolean') result.adopted = item.adopted;
  return result;
}

/** All stored items, in insertion order, optionally filtered by kind. */
export function listMemory(state, { kind, query = '' } = {}) {
  const items = Array.isArray(state?.memory) ? state.memory : [];
  const needle = text(query).toLowerCase();
  return items.filter(item => {
    if (kind && item.kind !== kind) return false;
    if (!needle) return true;
    return [item.value, MEMORY_LABELS[item.kind] || item.kind, item.source?.ref || '']
      .some(textValue => textValue.toLowerCase().includes(needle));
  });
}

/** Permanent preferences only: a trip-scoped item is never shown as a preference. */
export function memoryPreferences(state) {
  return listMemory(state).filter(item => item.scope !== 'trip');
}

/** Add one permanent memory item. A one-off trip request is refused, not stored. */
export function addMemory(state, input, options = {}) {
  const now = nowOf(options);
  const item = normalize(input, { now });
  if ((state?.memory || []).some(existing => existing.id === item.id)) {
    throw new MemoryError('memory_duplicate', '这个记忆条目已经存在。');
  }
  if (!item.createdAt) item.createdAt = now;
  return { ...state, memory: [...(state?.memory || []), item] };
}

/** Edit an existing item; the source and updatedAt move with the edit. */
export function updateMemory(state, id, patch = {}, options = {}) {
  const now = nowOf(options);
  const items = Array.isArray(state?.memory) ? state.memory : [];
  const index = items.findIndex(item => item.id === id);
  if (index < 0) throw new MemoryError('memory_missing', '找不到要编辑的记忆条目。');
  const current = items[index];
  const merged = {
    ...current,
    ...(patch.kind !== undefined ? { kind: patch.kind } : {}),
    ...(patch.value !== undefined ? { value: patch.value } : {}),
    ...(patch.number !== undefined ? { number: patch.number } : {}),
    ...(patch.adopted !== undefined ? { adopted: patch.adopted } : {}),
    ...(patch.source !== undefined ? { source: patch.source } : {}),
    scope: current.scope,
    id: current.id,
    updatedAt: now,
  };
  const updated = normalize(merged, { now, id: current.id });
  updated.createdAt = current.createdAt || now;
  const next = items.slice();
  next[index] = updated;
  return { ...state, memory: next };
}

/** Delete one item outright: no tombstone or second copy is kept in memory. */
export function removeMemory(state, id) {
  const items = Array.isArray(state?.memory) ? state.memory : [];
  if (!items.some(item => item.id === id)) throw new MemoryError('memory_missing', '找不到要删除的记忆条目。');
  return { ...state, memory: items.filter(item => item.id !== id) };
}

/** Delete every memory item and leave the rest of the archive untouched. */
export function clearMemory(state) {
  return { ...state, memory: [] };
}

/** Export a self-contained, explicit copy; it carries every item's source and updatedAt. */
export function exportMemory(state, options = {}) {
  return {
    format: MEMORY_FORMAT,
    version: 1,
    exportedAt: nowOf(options),
    items: listMemory(state).map(item => ({ ...item })),
  };
}
