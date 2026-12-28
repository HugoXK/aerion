// Public snapshot contract. This module is intentionally free of domain imports
// so the embeddable widget can validate a snapshot without loading the ledger.
//
// The allow-list is the single source of truth: every published field is named
// here, and anything else is rejected. A structural change to this object must
// bump SNAPSHOT_VERSION.

export const SNAPSHOT_VERSION = 3;
export const SNAPSHOT_KIND = 'aerion-public';

export const COVERAGE_FIELDS = Object.freeze(['airlines', 'aircraft', 'families']);

export const SNAPSHOT_FIELDS = Object.freeze({
  snapshotVersion: 'integer',
  kind: 'string',
  generatedAt: 'iso-date',
  taxonomyVersion: 'string',
  aggregates: Object.freeze(['flights', 'airports', 'airlines', 'aircraft', 'km']),
  coverage: 'coverage',
  airlines: 'pairs',
  aircraft: 'pairs',
  revokedAt: 'iso-date|null',
  // `signature` is the v3 wire field name for the content-consistency hash.
  signature: 'hex64',
});

export const AGGREGATE_FIELDS = SNAPSHOT_FIELDS.aggregates;

const HEX64 = /^[0-9a-f]{64}$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export class ProfileError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ProfileError';
    this.code = code;
  }
}

const fail = (code, message) => {
  throw new ProfileError(code, message);
};

const textBytes = value => new TextEncoder().encode(value);

// FIPS 180-4 SHA-256, synchronous so publish, preview and the widget agree in
// both Node and the browser without an async crypto boundary.
const K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

const rotr = (x, n) => (x >>> n) | (x << (32 - n));

export function sha256Hex(input) {
  const bytes = typeof input === 'string' ? textBytes(input) : input;
  const length = bytes.length;
  const bitLength = length * 8;
  const total = (((length + 9 + 63) >> 6) << 6);
  const buffer = new Uint8Array(total);
  buffer.set(bytes);
  buffer[length] = 0x80;
  const view = new DataView(buffer.buffer);
  view.setUint32(total - 8, Math.floor(bitLength / 0x100000000), false);
  view.setUint32(total - 4, bitLength >>> 0, false);

  const h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const w = new Uint32Array(64);
  for (let offset = 0; offset < total; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + hh) >>> 0;
  }
  return h.map(value => value.toString(16).padStart(8, '0')).join('');
}

// Serialise only allow-listed fields, in the declared order, so preview,
// publish and consistency hash always see the same bytes.
export function canonicalSnapshot(dto) {
  const out = {};
  for (const field of Object.keys(SNAPSHOT_FIELDS)) {
    if (field === 'signature') continue;
    const rule = SNAPSHOT_FIELDS[field];
    if (rule === 'pairs') out[field] = (dto[field] || []).map(pair => [String(pair[0]), Number(pair[1])]);
    else if (rule === 'coverage') out[field] = Object.fromEntries(COVERAGE_FIELDS.map(key => [key, {
      seen: Number(dto[field]?.[key]?.seen ?? 0),
      total: Number(dto[field]?.[key]?.total ?? 0),
    }]));
    else if (Array.isArray(rule)) out[field] = Object.fromEntries(rule.map(key => [key, Number(dto[field]?.[key] ?? 0)]));
    else if (field === 'revokedAt') out[field] = dto.revokedAt ?? null;
    else out[field] = dto[field];
  }
  return out;
}

export function signSnapshot(dto) {
  return sha256Hex(JSON.stringify(canonicalSnapshot(dto)));
}

export function sealSnapshot(dto) {
  return { ...canonicalSnapshot(dto), signature: signSnapshot(dto) };
}

export function serializeSnapshot(dto) {
  return JSON.stringify(dto, null, 2);
}

function requireIso(value, field) {
  if (typeof value !== 'string' || !ISO_DATE.test(value) || Number.isNaN(Date.parse(value))) fail('invalid_snapshot', `公开快照字段 ${field} 不是有效时间`);
}

function requirePairs(value, field) {
  if (!Array.isArray(value)) fail('invalid_snapshot', `公开快照字段 ${field} 不是数组`);
  for (const pair of value) {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || !pair[0] || !Number.isSafeInteger(pair[1]) || pair[1] < 1) {
      fail('invalid_snapshot', `公开快照字段 ${field} 含无效条目`);
    }
  }
}

// Throws a typed ProfileError instead of rendering partial or revoked data.
export function validateSnapshot(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('invalid_snapshot', '公开快照不是对象');
  if (input.kind !== SNAPSHOT_KIND) fail('invalid_snapshot', '公开快照类型不匹配');
  if (input.snapshotVersion !== SNAPSHOT_VERSION) {
    fail('unsupported_snapshot_version', `公开快照版本 ${input.snapshotVersion} 不受支持；当前为 ${SNAPSHOT_VERSION}`);
  }
  const allowed = new Set(Object.keys(SNAPSHOT_FIELDS));
  for (const field of Object.keys(input)) {
    if (!allowed.has(field)) fail('unexpected_field', `公开快照包含未授权字段：${field}`);
  }
  requireIso(input.generatedAt, 'generatedAt');
  if (typeof input.taxonomyVersion !== 'string' || !input.taxonomyVersion) fail('invalid_snapshot', '公开快照缺少数据集版本');
  if (!input.aggregates || typeof input.aggregates !== 'object' || Array.isArray(input.aggregates)) fail('invalid_snapshot', '公开快照缺少聚合统计');
  for (const field of AGGREGATE_FIELDS) {
    const value = input.aggregates[field];
    if (!Number.isSafeInteger(value) || value < 0) fail('invalid_snapshot', `公开快照聚合字段 ${field} 无效`);
  }
  for (const field of Object.keys(input.aggregates)) {
    if (!AGGREGATE_FIELDS.includes(field)) fail('unexpected_field', `公开快照聚合包含未授权字段：${field}`);
  }
  if (!input.coverage || typeof input.coverage !== 'object' || Array.isArray(input.coverage)) fail('invalid_snapshot', '公开快照缺少收藏覆盖统计');
  for (const key of Object.keys(input.coverage)) {
    if (!COVERAGE_FIELDS.includes(key)) fail('unexpected_field', `公开快照覆盖统计包含未授权字段：${key}`);
  }
  for (const field of COVERAGE_FIELDS) {
    const entry = input.coverage[field];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail('invalid_snapshot', `公开快照覆盖统计 ${field} 无效`);
    if (!Number.isSafeInteger(entry.seen) || entry.seen < 0 || !Number.isSafeInteger(entry.total) || entry.total < 0 || entry.seen > entry.total) {
      fail('invalid_snapshot', `公开快照覆盖统计 ${field} 的计数无效`);
    }
  }
  requirePairs(input.airlines, 'airlines');
  requirePairs(input.aircraft, 'aircraft');
  if (input.revokedAt !== null) requireIso(input.revokedAt, 'revokedAt');
  if (typeof input.signature !== 'string' || !HEX64.test(input.signature)) fail('invalid_snapshot', '公开快照缺少内容一致性哈希');
  if (signSnapshot(input) !== input.signature) fail('signature_mismatch', '公开快照内容一致性哈希不匹配，可能被修改');
  if (input.revokedAt) fail('revoked_snapshot', `该公开快照已于 ${input.revokedAt} 撤销，请重新发布`);
  return input;
}

// The single presentation model used by preview, publish and widget.
export function snapshotView(dto) {
  const labels = { flights: '飞行', airports: '机场', airlines: '航司', aircraft: '机型', km: '估算 KM' };
  const coverageLabels = { airlines: '航司覆盖', aircraft: '机型覆盖', families: '家族覆盖' };
  return {
    heading: '我是飞友',
    summary: AGGREGATE_FIELDS.map(field => ({ key: field, label: labels[field], value: dto.aggregates[field] })),
    coverage: COVERAGE_FIELDS.filter(field => field !== 'airlines').map(field => ({
      key: field,
      label: coverageLabels[field],
      seen: dto.coverage[field].seen,
      total: dto.coverage[field].total,
      percent: dto.coverage[field].total ? dto.coverage[field].seen / dto.coverage[field].total : 0,
    })),
    collections: [
      { key: 'airlines', label: '航司', rows: dto.airlines.map(([code, count]) => ({ code, count })) },
      { key: 'aircraft', label: '机型', rows: dto.aircraft.map(([code, count]) => ({ code, count })) },
    ],
    notes: [
      '公开档案只包含累计统计与计数，不含日期、航线、航班号、注册号或备注。',
      '所有数字只来自已飞航段；计划、取消和待确认不会计入。',
    ],
    generatedAt: dto.generatedAt,
    // The cutoff is added by the caller, which knows the source manifests;
    // this module stays free of imports so the widget can validate a snapshot.
    footer: `生成于 ${dto.generatedAt}`,
  };
}
