// Private artefact attachments.
//
// The archive keeps metadata only (schema/archive.json `artifact`); bytes live
// in IndexedDB on this device, or in the tenant's hosted upload store (#73).
// The existing `origin` field carries both the leg binding and the media type:
// `leg:<flightId>|<media-type>`. The schema already defines image and pdf
// kinds, and no field or kind is invented here.
//
// The product attachment size limit is the Owner decision recorded on issue
// #116 (2026-12-19 06:34Z): 25 MB per file, enforced before a file is read,
// hashed or stored, and stated in the UI and the docs. MB is decimal here,
// like the schema's 100,000,000-byte ceiling. The schema bound stays the
// ceiling for a record, so an attachment saved before the decision keeps
// validating, listing, reading and downloading.

import { auditEntry } from './schema.mjs';
import { sha256Hex } from './profile-schema.mjs';
import { readZip, readZipAuto, writeZip } from './zip.mjs';

export const ATTACH_KINDS = Object.freeze(['image', 'pdf']);
export const KIND_LABELS = Object.freeze({ image: '图片', pdf: 'PDF' });
// schema/archive.json artifact.fields.bytes.max; the ceiling for a record,
// not the product limit for a new attachment.
export const SCHEMA_BYTE_BOUND = 100000000;
// The product cap for a new attachment (issue #116, 2026-12-19 06:34Z):
// 25 MB = 25,000,000 bytes. It applies to what may be attached now, never to
// a record that already exists.
export const PRODUCT_BYTE_CAP = 25000000;
export const EXPORT_KIND = 'aerion-artefacts';
export const EXPORT_VERSION = 1;
export const DB_NAME = 'aerion-artefacts-v1';
export const STORE_NAME = 'blobs';

const TYPE_BY_EXTENSION = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', pdf: 'application/pdf',
};
const EXTENSION_BY_TYPE = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'application/pdf': 'pdf',
};
const ALLOWED_TYPES = new Set(Object.keys(EXTENSION_BY_TYPE));

export function extensionFor(contentType) {
  return EXTENSION_BY_TYPE[contentType] || 'bin';
}

export function mediaTypeFor(file) {
  const raw = String(file?.type || '').split(';', 1)[0].trim().toLowerCase();
  if (ALLOWED_TYPES.has(raw)) return raw;
  if (raw && raw !== 'application/octet-stream') throw new Error('只支持图片和 PDF 附件');
  const name = typeof file?.name === 'string' ? file.name : '';
  const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
  if (TYPE_BY_EXTENSION[ext]) return TYPE_BY_EXTENSION[ext];
  throw new Error('只支持图片和 PDF 附件');
}

export function kindFor(contentType) {
  if (contentType === 'application/pdf') return 'pdf';
  if (contentType.startsWith('image/')) return 'image';
  throw new Error('只支持图片和 PDF 附件');
}

export function validateAttachment({ bytes, contentType }) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) throw new Error('附件大小无效');
  if (bytes > SCHEMA_BYTE_BOUND) throw new Error('附件超过档案字段允许的大小上限');
  const normalized = String(contentType || '').split(';', 1)[0].trim().toLowerCase();
  if (!ALLOWED_TYPES.has(normalized)) throw new Error('只支持图片和 PDF 附件');
  return { kind: kindFor(normalized), contentType: normalized };
}

// The product cap for a new attachment. Records are validated against the
// schema bound above; this refuses a new save before any byte is hashed or
// stored, and names the cap the UI states.
export function assertProductCap(bytes) {
  if (bytes > PRODUCT_BYTE_CAP) {
    throw new Error('附件超过单个文件 ' + PRODUCT_BYTE_CAP / 1000000 + ' MB 的上限');
  }
}

export function originForLeg(legId, contentType) {
  return 'leg:' + String(legId) + '|' + contentType;
}

export function legBinding(artifact) {
  const origin = typeof artifact?.origin === 'string' ? artifact.origin : '';
  if (!origin.startsWith('leg:')) return null;
  const separator = origin.lastIndexOf('|');
  if (separator < 0) return null;
  const legId = origin.slice(4, separator);
  const contentType = origin.slice(separator + 1);
  if (!legId || !ALLOWED_TYPES.has(contentType)) return null;
  return { legId, contentType };
}

export function artifactsForLeg(state, legId) {
  return (state?.artifacts || []).filter(artifact => legBinding(artifact)?.legId === legId);
}

export function attachmentFileName(artifact) {
  const type = legBinding(artifact)?.contentType || (artifact?.kind === 'pdf' ? 'application/pdf' : 'image/jpeg');
  return 'artefacts/' + artifact.id + '.' + extensionFor(type);
}

export function randomArtefactId() {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return 'art_' + [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

export function makeLocalMetadata({ id = randomArtefactId(), legId, contentType, bytes, sha256, now = new Date().toISOString() }) {
  const checked = validateAttachment({ bytes, contentType });
  if (!/^[0-9a-f]{64}$/.test(String(sha256 || ''))) throw new Error('附件哈希无效');
  if (!legId) throw new Error('附件需要归属航段');
  return {
    id,
    kind: checked.kind,
    origin: originForLeg(legId, checked.contentType),
    receivedAt: now,
    contentSha256: sha256,
    bytes,
    retention: 'device',
  };
}

export function makeHostedMetadata({ legId, contentType, view }) {
  if (!view?.artifact?.id || !view.artifact.contentSha256) throw new Error('服务端没有返回完整的附件信息');
  const checked = validateAttachment({ bytes: Number(view.artifact.bytes), contentType });
  if (!legId) throw new Error('附件需要归属航段');
  return {
    id: view.artifact.id,
    kind: checked.kind,
    origin: originForLeg(legId, checked.contentType),
    receivedAt: view.artifact.receivedAt || new Date().toISOString(),
    contentSha256: view.artifact.contentSha256,
    bytes: Number(view.artifact.bytes),
    retention: 'workspace',
  };
}

export function withAttachment(state, metadata, now = new Date().toISOString()) {
  const artifacts = state?.artifacts || [];
  if (artifacts.some(item => item.id === metadata.id)) throw new Error('附件已经存在');
  return {
    ...state,
    artifacts: [...artifacts, metadata],
    audit: [...(state?.audit || []), auditEntry('artifact.add', metadata.id, now)],
  };
}

export function withoutAttachment(state, id, now = new Date().toISOString()) {
  const artifacts = state?.artifacts || [];
  if (!artifacts.some(item => item.id === id)) throw new Error('附件不存在');
  return {
    ...state,
    artifacts: artifacts.filter(item => item.id !== id),
    audit: [...(state?.audit || []), auditEntry('artifact.delete', id, now)],
  };
}

// Missing and corrupted bytes both read as missing: an image slot is never
// painted empty and no unverifiable bytes are shown.
export function verifyBlob(metadata, bytes) {
  const hash = metadata?.contentSha256 || '';
  if (!bytes || !bytes.length) return { status: 'missing', hash, reason: 'absent' };
  if (sha256Hex(bytes) !== hash) return { status: 'missing', hash, reason: 'corrupt' };
  return { status: 'ok', hash };
}

function openDatabase() {
  if (!globalThis.indexedDB) throw new Error('此浏览器不支持本地附件存储');
  return new Promise((resolve, reject) => {
    const request = globalThis.indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) request.result.createObjectStore(STORE_NAME, { keyPath: 'id' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('无法打开本地附件存储'));
  });
}

async function withStore(mode, action) {
  const db = await openDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, mode);
      const store = tx.objectStore(STORE_NAME);
      let result;
      const request = action(store);
      if (request) request.onsuccess = () => { result = request.result; };
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error || new Error('本地附件存储失败'));
      tx.onabort = () => reject(tx.error || new Error('本地附件存储失败'));
    });
  } finally {
    db.close();
  }
}

// Restoration must never overwrite an existing object, even on an ID collision.
export async function insertDeviceBlob(id, bytes, contentType) {
  await withStore('readwrite', store => store.add({ id, contentType, bytes: new Uint8Array(bytes) }));
}

export async function putDeviceBlob(id, bytes, contentType) {
  const copy = bytes instanceof Uint8Array ? bytes.slice() : new Uint8Array(bytes);
  await withStore('readwrite', store => store.put({ id, contentType, bytes: copy }));
}

export async function getDeviceBlob(id) {
  return withStore('readonly', store => store.get(id));
}

export async function deleteDeviceBlob(id) {
  await withStore('readwrite', store => store.delete(id));
}

export async function listDeviceBlobIds() {
  return withStore('readonly', store => store.getAllKeys());
}

export async function readLegAttachment(metadata) {
  const record = await getDeviceBlob(metadata.id);
  return verifyBlob(metadata, record?.bytes);
}

export function buildExportZip({ state, files, now = new Date().toISOString() }) {
  const manifestFiles = {};
  const entries = [];
  for (const artifact of state?.artifacts || []) {
    const file = files?.get ? files.get(artifact.id) : files?.[artifact.id];
    if (!file?.bytes) continue;
    const binding = legBinding(artifact);
    const contentType = binding?.contentType || 'application/octet-stream';
    const fileName = attachmentFileName(artifact);
    const sha256 = sha256Hex(file.bytes);
    manifestFiles[artifact.id] = { fileName, sha256, kind: artifact.kind, contentType };
    entries.push({ name: fileName, data: file.bytes });
  }
  const manifest = {
    kind: EXPORT_KIND,
    version: EXPORT_VERSION,
    exportedAt: now,
    archive: 'archive.json',
    files: manifestFiles,
  };
  return writeZip([
    { name: 'manifest.json', data: new TextEncoder().encode(JSON.stringify(manifest, null, 2)) },
    { name: 'archive.json', data: new TextEncoder().encode(JSON.stringify(state, null, 2)) },
    ...entries,
  ]);
}

export function parseExportZip(input) {
  return parseEntries(readZip(input));
}

export async function parseBoundedExport(input, limits) {
  return parseEntries(await readZipAuto(input, limits));
}

function parseEntries(rows) {
  const entries = new Map(rows.map(entry => [entry.name, entry.data]));
  if (entries.size !== rows.length) throw new Error('Duplicate ZIP entry');
  const manifestBytes = entries.get('manifest.json');
  const archiveBytes = entries.get('archive.json');
  if (!manifestBytes || !archiveBytes) throw new Error('导出包缺少 manifest.json 或 archive.json');
  const decoder = new TextDecoder();
  let manifest;
  try { manifest = JSON.parse(decoder.decode(manifestBytes)); } catch { throw new Error('附件清单不是有效 JSON'); }
  if (manifest.kind !== EXPORT_KIND || manifest.version !== EXPORT_VERSION) throw new Error('不是受支持的 Aerion 附件导出包');
  let archive;
  try { archive = JSON.parse(decoder.decode(archiveBytes)); } catch { throw new Error('导出包中的档案不是有效 JSON'); }
  const artifacts = new Map((archive.artifacts || []).map(artifact => [artifact.id, artifact]));
  const files = new Map();
  for (const [id, entry] of Object.entries(manifest.files || {})) {
    if (!artifacts.has(id)) throw new Error('附件清单引用了档案中不存在的记录：' + id);
    if (typeof entry?.fileName !== 'string' || !/^artefacts\/[A-Za-z0-9._-]+$/.test(entry.fileName)) throw new Error('附件清单含无效文件名');
    if (!/^[0-9a-f]{64}$/.test(String(entry.sha256 || ''))) throw new Error('附件清单含无效哈希：' + id);
    const data = entries.get(entry.fileName);
    if (!data) throw new Error('导出包缺少附件文件：' + entry.fileName);
    if (sha256Hex(data) !== entry.sha256) throw new Error('附件文件哈希不匹配：' + entry.fileName);
    const artifact = artifacts.get(id);
    if (artifact.contentSha256 && artifact.contentSha256 !== entry.sha256) throw new Error('附件哈希与档案记录不一致：' + id);
    files.set(id, { bytes: data, fileName: entry.fileName, sha256: entry.sha256, kind: entry.kind, contentType: entry.contentType });
  }
  return { manifest, archive, files };
}

// A backup written before the product cap may hold a larger file. A hosted
// restore re-uploads every file, and the node now refuses one above the cap,
// so the restore is refused before anything is uploaded. A device restore
// keeps every file and never calls this.
export function oversizedRestoreIds(artifacts, files, cap = PRODUCT_BYTE_CAP) {
  const ids = [];
  for (const artifact of artifacts || []) {
    const data = files?.get ? files.get(artifact.id) : files?.[artifact.id];
    if (data?.bytes?.length > cap) ids.push(artifact.id);
  }
  return ids;
}

export function remapArtifactIds(archive, mapping) {
  if (!mapping.size) return archive;
  const mapIds = ids => (ids || []).map(id => mapping.get(id) || id);
  const apply = value => {
    const ids = value?.artifactIds ? mapIds(value.artifactIds) : value?.artifactIds;
    return {
      ...value,
      ...(ids ? { artifactIds: ids } : {}),
      ...(value?.provenance ? { provenance: value.provenance.map(span => ({ ...span, artifactId: mapping.get(span.artifactId) || span.artifactId })) } : {}),
      ...(value?.evidenceIds ? { evidenceIds: mapIds(value.evidenceIds) } : {}),
    };
  };
  return {
    ...archive,
    artifacts: (archive.artifacts || []).map(artifact => ({ ...artifact, id: mapping.get(artifact.id) || artifact.id })),
    drafts: (archive.drafts || []).map(apply),
    assertions: (archive.assertions || []).map(apply),
    changeSets: (archive.changeSets || []).map(set => ({
      ...set,
      items: (set.items || []).map(item => ({ ...item, ...(item.evidenceIds ? { evidenceIds: mapIds(item.evidenceIds) } : {}) })),
    })),
  };
}
