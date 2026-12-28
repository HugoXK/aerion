// One private, ephemeral home-composer selection.
//
// The owner validates a single File before replacing the current selection and
// keeps only display metadata, a bounded text preview and an in-memory object
// URL for an image preview. The File, raw bytes and object URL never enter the
// archive, browser storage, URL/history, logs or telemetry, and nothing is
// uploaded or parsed. Callers may drop the owner on pagehide, logout, workspace
// change or leaving home; late async validation results are then discarded.

import { SCHEMA_BYTE_BOUND, validateAttachment } from '../artefacts.mjs';

// Aligned with the boarding-pass scanner's image limit.
export const IMAGE_MAX_BYTES = 8 * 1024 * 1024;
export const IMAGE_TYPES = Object.freeze(['image/png', 'image/jpeg', 'image/webp']);
// Aligned with the itinerary capture textarea and ingest limit.
export const TEXT_MAX_CHARS = 20000;
export const DOCUMENT_TYPES = Object.freeze(['text/plain', 'application/pdf']);
export const PDF_MAX_BYTES = SCHEMA_BYTE_BOUND;

const EXTENSION_TYPE = Object.freeze({
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  txt: 'text/plain',
  pdf: 'application/pdf',
});

const SELECTION_ERROR_KEYS = Object.freeze({
  missing: '没有选择文件，已保留之前的选择。',
  empty: '所选文件为空，已保留之前的选择。',
  'image-type': '请选择 PNG、JPEG 或 WebP 图片，已保留之前的选择。',
  'document-type': '请选择 UTF-8 编码的 .txt 或 PDF，已保留之前的选择。',
  'image-size': '图片超过 8 MB 上限，已保留之前的选择。',
  'pdf-size': 'PDF 超过档案允许的大小上限，已保留之前的选择。',
  mismatch: '文件内容与类型或扩展名不符，已保留之前的选择。',
  encoding: '文本不是有效的 UTF-8 编码，已保留之前的选择。',
  binary: '文本包含空字节或二进制内容，已保留之前的选择。',
  read: '无法读取所选文件，已保留之前的选择。',
  preview: '无法生成本机预览，已保留之前的选择。',
});

export function selectionErrorKey(code) {
  return SELECTION_ERROR_KEYS[code] || SELECTION_ERROR_KEYS.read;
}

function fail(code) {
  const error = new Error(SELECTION_ERROR_KEYS[code] || SELECTION_ERROR_KEYS.read);
  error.code = code;
  error.key = selectionErrorKey(code);
  throw error;
}

function normalType(value) {
  return String(value || '').split(';', 1)[0].trim().toLowerCase();
}

function extensionOf(name) {
  const value = typeof name === 'string' ? name : '';
  const dot = value.lastIndexOf('.');
  return dot >= 0 ? value.slice(dot + 1).toLowerCase() : '';
}

function expectedTypes(kind, file) {
  const raw = normalType(file?.type);
  const ext = extensionOf(file?.name);
  const byExt = EXTENSION_TYPE[ext] || '';
  if (kind === 'image') {
    if (raw && raw !== 'application/octet-stream') {
      if (!IMAGE_TYPES.includes(raw)) fail('image-type');
      if (byExt && IMAGE_TYPES.includes(byExt) && byExt !== raw) fail('mismatch');
      return raw;
    }
    if (IMAGE_TYPES.includes(byExt)) return byExt;
    if (raw === 'application/octet-stream' && IMAGE_TYPES.includes(byExt)) return byExt;
    fail('image-type');
  }
  if (kind === 'document') {
    if (raw && raw !== 'application/octet-stream') {
      if (!DOCUMENT_TYPES.includes(raw)) fail('document-type');
      if (byExt && EXTENSION_TYPE[byExt] && byExt !== raw) fail('mismatch');
      return raw;
    }
    if (DOCUMENT_TYPES.includes(byExt)) return byExt;
    if (raw === 'application/octet-stream' && DOCUMENT_TYPES.includes(byExt)) return byExt;
    fail('document-type');
  }
  fail('read');
}

function inferKind(file) {
  const raw = normalType(file?.type);
  const ext = extensionOf(file?.name);
  const byExt = EXTENSION_TYPE[ext] || '';
  if (IMAGE_TYPES.includes(raw) || IMAGE_TYPES.includes(byExt)) return 'image';
  if (DOCUMENT_TYPES.includes(raw) || DOCUMENT_TYPES.includes(byExt)) return 'document';
  return '';
}

async function firstBytes(file, count) {
  try {
    const slice = file.slice(0, count);
    const buffer = await slice.arrayBuffer();
    return new Uint8Array(buffer);
  } catch {
    fail('read');
  }
}

function imageTypeFromSignature(bytes) {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  )
    return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return 'image/jpeg';
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  )
    return 'image/webp';
  return '';
}

export function imageAccepted(file) {
  return !!file && IMAGE_TYPES.includes(normalType(file.type)) && Number.isSafeInteger(file.size) &&
    file.size > 0 && file.size <= IMAGE_MAX_BYTES;
}

// Validate the header before allocating a preview or asking the browser to decode.
export async function checkedImageType(file) {
  if (!file || !Number.isSafeInteger(file.size) || file.size <= 0) fail('empty');
  if (file.size > IMAGE_MAX_BYTES) fail('image-size');
  const expected = expectedTypes('image', file);
  const actual = imageTypeFromSignature(await firstBytes(file, 16));
  if (!actual || actual !== expected) fail('mismatch');
  return actual;
}

function pdfSignature(bytes) {
  return (
    bytes.length >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  );
}

async function readText(file, token, currentToken) {
  let decoder;
  try {
    decoder = new TextDecoder('utf-8', { fatal: true });
  } catch {
    fail('read');
  }
  let text = '';
  let offset = 0;
  let truncated = false;
  try {
    while (offset < file.size) {
      const end = Math.min(offset + 8192, file.size);
      const buffer = await file.slice(offset, end).arrayBuffer();
      if (token !== currentToken()) return null;
      const bytes = new Uint8Array(buffer);
      offset += bytes.length;
      if (bytes.length === 0) fail('read');
      text += decoder.decode(bytes, { stream: offset < file.size });
      if (text.length > TEXT_MAX_CHARS) {
        truncated = true;
        text = text.slice(0, TEXT_MAX_CHARS);
        break;
      }
    }
    if (!truncated) text += decoder.decode();
  } catch (error) {
    if (error?.key) throw error;
    fail('encoding');
  }
  if (token !== currentToken()) return null;
  if (text.includes('\u0000')) fail('binary');
  if (!text.trim()) fail('empty');
  return { text, truncated };
}

export function safeFileName(raw, max = 64) {
  const cleaned = String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(cleaned);
  if (!chars.length) return '';
  if (chars.length <= max) return chars.join('');
  return chars.slice(0, max - 1).join('') + '…';
}

export function formatSelectionSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return String(Math.round(bytes)) + ' B';
  const units = ['KB', 'MB', 'GB'];
  let value = bytes;
  let unit = -1;
  do {
    value /= 1024;
    unit += 1;
  } while (value >= 1024 && unit < units.length - 1);
  return (value >= 10 ? value.toFixed(0) : value.toFixed(1)) + ' ' + units[unit];
}

export function createSelection({
  createObjectUrl = (file) => URL.createObjectURL(file),
  revokeObjectUrl = (url) => URL.revokeObjectURL(url),
} = {}) {
  let current = null;
  let generation = 0;
  let disposed = false;
  const listeners = new Set();
  const currentToken = () => (disposed ? -1 : generation);
  const emit = () => {
    if (disposed) return;
    for (const listener of [...listeners]) {
      try {
        listener(current);
      } catch {}
    }
  };
  const revoke = (url) => {
    if (!url) return;
    try {
      revokeObjectUrl(url);
    } catch {}
  };

  async function load(file, options = {}) {
    if (disposed) return null;
    const token = ++generation;
    try {
      if (!file) fail('missing');
      if (typeof file.size !== 'number' || !Number.isFinite(file.size) || file.size < 0) fail('read');
      if (file.size === 0) fail('empty');
      const kind = options.kind || inferKind(file);
      if (kind === 'image') {
        const actual = await checkedImageType(file);
        if (token !== currentToken()) return null;
        let previewUrl = '';
        try {
          previewUrl = createObjectUrl(file);
        } catch {
          fail('preview');
        }
        if (token !== currentToken()) {
          revoke(previewUrl);
          return null;
        }
        const previous = current;
        current = {
          kind: 'image',
          type: actual,
          name: safeFileName(file.name),
          size: file.size,
          previewUrl,
          text: '',
          truncated: false,
        };
        revoke(previous?.previewUrl);
        emit();
        return current;
      }
      if (kind === 'document') {
        const expected = expectedTypes('document', file);
        if (expected === 'application/pdf') {
          try {
            validateAttachment({ bytes: file.size, contentType: 'application/pdf' });
          } catch {
            fail('pdf-size');
          }
          const bytes = await firstBytes(file, 8);
          if (token !== currentToken()) return null;
          if (!pdfSignature(bytes)) fail('mismatch');
          if (token !== currentToken()) return null;
          const previous = current;
          current = {
            kind: 'pdf',
            type: 'application/pdf',
            name: safeFileName(file.name),
            size: file.size,
            previewUrl: '',
            text: '',
            truncated: false,
          };
          revoke(previous?.previewUrl);
          emit();
          return current;
        }
        const textResult = await readText(file, token, currentToken);
        if (!textResult || token !== currentToken()) return null;
        const previous = current;
        current = {
          kind: 'text',
          type: 'text/plain',
          name: safeFileName(file.name),
          size: file.size,
          previewUrl: '',
          text: textResult.text,
          truncated: textResult.truncated,
        };
        revoke(previous?.previewUrl);
        emit();
        return current;
      }
      fail('document-type');
    } catch (error) {
      // A superseded check or a disposed owner must not report an error or
      // alter the current selection.
      if (token !== currentToken()) return null;
      if (error?.key) throw error;
      throw Object.assign(new Error(SELECTION_ERROR_KEYS.read), {
        code: 'read',
        key: SELECTION_ERROR_KEYS.read,
      });
    }
  }

  return {
    get generation() {
      return generation;
    },
    get current() {
      return current;
    },
    get disposed() {
      return disposed;
    },
    // select starts a selection; replace replaces a valid one. Both validate
    // before mutation and keep the prior selection when validation fails.
    select(file, options) {
      return load(file, options);
    },
    replace(file, options) {
      return load(file, options);
    },
    clear() {
      if (disposed) return null;
      generation += 1;
      const previous = current;
      current = null;
      revoke(previous?.previewUrl);
      emit();
      return null;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      generation += 1;
      const previous = current;
      current = null;
      revoke(previous?.previewUrl);
      listeners.clear();
    },
    subscribe(listener) {
      if (disposed || typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
