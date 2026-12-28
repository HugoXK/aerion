// Minimal ZIP writer and reader (STORE method, no dependency).
//
// The export-with-files archive is a plain zip so a traveller can open it with
// any unzip tool. Entries are stored uncompressed: the browser has no portable
// synchronous compressor, and the archive is a backup, not a distribution
// format. Only method 0 is accepted on import; anything else is refused rather
// than silently damaged.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function bytesOf(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  throw new TypeError('expected bytes');
}

function view(buffer) {
  if (buffer instanceof Uint8Array) return new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  if (buffer instanceof ArrayBuffer) return new DataView(buffer);
  return new DataView(buffer);
}

export function writeZip(entries) {
  const files = (entries || []).map(entry => {
    const name = encoder.encode(String(entry.name || ''));
    const data = bytesOf(entry.data || new Uint8Array());
    if (!name.length) throw new Error('a zip entry needs a name');
    return { name, data, crc: crc32(data) };
  });
  if (!files.length) throw new Error('a zip archive needs at least one entry');
  const names = new Set();
  for (const file of files) {
    const key = decoder.decode(file.name);
    if (names.has(key)) throw new Error('duplicate zip entry ' + key);
    names.add(key);
  }
  let localSize = 0, centralSize = 0;
  for (const file of files) {
    localSize += 30 + file.name.length + file.data.length;
    centralSize += 46 + file.name.length;
  }
  const out = new Uint8Array(localSize + centralSize + 22);
  const dv = new DataView(out.buffer);
  let at = 0;
  const offsets = [];
  for (const file of files) {
    offsets.push(at);
    dv.setUint32(at, 0x04034b50, true); at += 4;
    dv.setUint16(at, 20, true); at += 2;
    dv.setUint16(at, 0, true); at += 2;
    dv.setUint16(at, 0, true); at += 2;
    dv.setUint16(at, 0, true); at += 2;
    dv.setUint16(at, 0x0021, true); at += 2;
    dv.setUint32(at, file.crc, true); at += 4;
    dv.setUint32(at, file.data.length, true); at += 4;
    dv.setUint32(at, file.data.length, true); at += 4;
    dv.setUint16(at, file.name.length, true); at += 2;
    dv.setUint16(at, 0, true); at += 2;
    out.set(file.name, at); at += file.name.length;
    out.set(file.data, at); at += file.data.length;
  }
  const centralAt = at;
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    dv.setUint32(at, 0x02014b50, true); at += 4;
    dv.setUint16(at, 20, true); at += 2;
    dv.setUint16(at, 20, true); at += 2;
    dv.setUint16(at, 0, true); at += 2;
    dv.setUint16(at, 0, true); at += 2;
    dv.setUint16(at, 0, true); at += 2;
    dv.setUint16(at, 0x0021, true); at += 2;
    dv.setUint32(at, file.crc, true); at += 4;
    dv.setUint32(at, file.data.length, true); at += 4;
    dv.setUint32(at, file.data.length, true); at += 4;
    dv.setUint16(at, file.name.length, true); at += 2;
    dv.setUint16(at, 0, true); at += 2;
    dv.setUint16(at, 0, true); at += 2;
    dv.setUint16(at, 0, true); at += 2;
    dv.setUint16(at, 0, true); at += 2;
    dv.setUint32(at, 0, true); at += 4;
    dv.setUint32(at, offsets[i], true); at += 4;
    out.set(file.name, at); at += file.name.length;
  }
  const centralEnd = at;
  dv.setUint32(at, 0x06054b50, true); at += 4;
  dv.setUint16(at, 0, true); at += 2;
  dv.setUint16(at, 0, true); at += 2;
  dv.setUint16(at, files.length, true); at += 2;
  dv.setUint16(at, files.length, true); at += 2;
  dv.setUint32(at, centralEnd - centralAt, true); at += 4;
  dv.setUint32(at, centralAt, true); at += 4;
  dv.setUint16(at, 0, true);
  return out;
}

// Inflate one raw-deflate entry with a hard ceiling on the expanded size, so
// a zip bomb is refused instead of being materialised. Unsupported runtimes
// are refused rather than silently skipping the entry.
export async function inflateRaw(data, maxBytes) {
  if (typeof DecompressionStream !== 'function') {
    throw new Error('raw deflate is not supported in this runtime');
  }
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) throw new Error('zip entry expands beyond the size limit');
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

// An imported archive is untrusted: an entry name is only a flat relative
// path. Traversal segments, absolute paths and backslashes are refused before
// any bytes are used — nothing here is ever extracted to disk, and the check
// keeps a hostile name from reaching code that assumes a safe one.
export function safeEntryName(name) {
  if (typeof name !== 'string' || !name || name.includes('\\') || name.startsWith('/')) return false;
  if (/^[A-Za-z]:/.test(name)) return false;
  const segments = name.split('/');
  return segments.every(segment =>
    segment && segment !== '.' && segment !== '..' && /^[A-Za-z0-9._-]+$/.test(segment));
}

// A general zip reader for imported files: STORE entries pass through and
// DEFLATE entries are inflated with a per-entry and total ceiling. Every entry
// is CRC-checked like the stored-only reader above.
export async function readZipAuto(input, options = {}) {
  const maxEntries = options.maxEntries ?? 64;
  const maxEntryBytes = options.maxEntryBytes ?? 10 * 1024 * 1024;
  const maxTotalBytes = options.maxTotalBytes ?? 20 * 1024 * 1024;
  const entries = readZipDirectory(input, maxEntries, maxEntryBytes, maxTotalBytes);
  let total = 0;
  const result = [];
  for (const entry of entries) {
    if (!safeEntryName(entry.name)) {
      throw new Error('zip entry ' + entry.name + ' is not a safe archive path');
    }
    if (entry.method !== 0 && entry.method !== 8) {
      throw new Error('unsupported zip compression method ' + entry.method + ' for ' + entry.name);
    }
    const data = entry.method === 0 ? entry.data : await inflateRaw(entry.data, maxEntryBytes);
    if (entry.size !== data.length) throw new Error('zip entry ' + entry.name + ' has a mismatched uncompressed size');
    total += data.length;
    if (total > maxTotalBytes) throw new Error('zip archive expands beyond the total size limit');
    if (crc32(data) !== entry.crc) throw new Error('zip entry ' + entry.name + ' failed the CRC check');
    result.push({ name: entry.name, data });
  }
  return result;
}

// Parse the central directory into raw entries, deferring decompression.
// Size ceilings run before any entry data is copied, the same rule as the
// entry-count ceiling: the declared sizes of one entry (uncompressed, and
// compressed because that is what the slice copies) and the running total
// are checked before each slice, so an archive of N records sharing one
// large entry costs N small reads instead of N copies of the entry bytes.
// The numbers are readZipAuto's own limits, unchanged; after decompression
// it still enforces them against the real inflated sizes.
function readZipDirectory(input, maxEntries = Infinity, maxEntryBytes = Infinity, maxTotalBytes = Infinity) {
  const bytes = bytesOf(input);
  if (bytes.length < 22) throw new Error('not a zip archive');
  const dv = view(bytes);
  let eocd = -1;
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 22 - 65535); at -= 1) {
    if (dv.getUint32(at, true) === 0x06054b50) { eocd = at; break; }
  }
  if (eocd < 0) throw new Error('zip end-of-central-directory record not found');
  const count = dv.getUint16(eocd + 10, true);
  const centralSize = dv.getUint32(eocd + 12, true);
  const centralAt = dv.getUint32(eocd + 16, true);
  if (centralAt + centralSize > bytes.length) throw new Error('zip central directory exceeds the file');
  // Entry-count ceilings run before any entry data is copied: a declared count
  // above the ceiling (and any record past the ceiling once parsing) is
  // rejected up front, so an archive of N records sharing one large entry
  // costs N small reads instead of N copies of the entry bytes.
  if (count > maxEntries) throw new Error('zip archive has too many entries');
  const entries = [];
  let at = centralAt;
  let totalDeclared = 0;
  for (let i = 0; i < count; i += 1) {
    if (entries.length >= maxEntries) throw new Error('zip archive has too many entries');
    if (at + 46 > bytes.length || dv.getUint32(at, true) !== 0x02014b50) throw new Error('corrupt zip central directory');
    const method = dv.getUint16(at + 10, true);
    const crc = dv.getUint32(at + 16, true);
    const compressed = dv.getUint32(at + 20, true);
    const size = dv.getUint32(at + 24, true);
    const nameLen = dv.getUint16(at + 28, true);
    const extraLen = dv.getUint16(at + 30, true);
    const commentLen = dv.getUint16(at + 32, true);
    const localAt = dv.getUint32(at + 42, true);
    const name = decoder.decode(bytes.subarray(at + 46, at + 46 + nameLen));
    at += 46 + nameLen + extraLen + commentLen;
    if (localAt + 30 > bytes.length || dv.getUint32(localAt, true) !== 0x04034b50) throw new Error('corrupt zip local header for ' + name);
    const localName = dv.getUint16(localAt + 26, true);
    const localExtra = dv.getUint16(localAt + 28, true);
    const dataAt = localAt + 30 + localName + localExtra;
    if (dataAt + compressed > bytes.length) throw new Error('zip entry ' + name + ' exceeds the file');
    if (size > maxEntryBytes || compressed > maxEntryBytes) throw new Error('zip entry ' + name + ' exceeds the size limit');
    totalDeclared += Math.max(size, compressed);
    if (totalDeclared > maxTotalBytes) throw new Error('zip archive expands beyond the total size limit');
    entries.push({ name, method, crc, size, data: bytes.slice(dataAt, dataAt + compressed) });
  }
  return entries;
}

export function readZip(input) {
  const bytes = bytesOf(input);
  if (bytes.length < 22) throw new Error('not a zip archive');
  const dv = view(bytes);
  let eocd = -1;
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 22 - 65535); at -= 1) {
    if (dv.getUint32(at, true) === 0x06054b50) { eocd = at; break; }
  }
  if (eocd < 0) throw new Error('zip end-of-central-directory record not found');
  const count = dv.getUint16(eocd + 10, true);
  const centralSize = dv.getUint32(eocd + 12, true);
  const centralAt = dv.getUint32(eocd + 16, true);
  if (centralAt + centralSize > bytes.length) throw new Error('zip central directory exceeds the file');
  const entries = [];
  let at = centralAt;
  for (let i = 0; i < count; i += 1) {
    if (at + 46 > bytes.length || dv.getUint32(at, true) !== 0x02014b50) throw new Error('corrupt zip central directory');
    const method = dv.getUint16(at + 10, true);
    const expectedCrc = dv.getUint32(at + 16, true);
    const compressed = dv.getUint32(at + 20, true);
    const size = dv.getUint32(at + 24, true);
    const nameLen = dv.getUint16(at + 28, true);
    const extraLen = dv.getUint16(at + 30, true);
    const commentLen = dv.getUint16(at + 32, true);
    const localAt = dv.getUint32(at + 42, true);
    const name = decoder.decode(bytes.subarray(at + 46, at + 46 + nameLen));
    at += 46 + nameLen + extraLen + commentLen;
    if (method !== 0) throw new Error('unsupported zip compression method ' + method + ' for ' + name);
    if (compressed !== size) throw new Error('zip entry ' + name + ' has mismatched sizes');
    if (localAt + 30 > bytes.length || dv.getUint32(localAt, true) !== 0x04034b50) throw new Error('corrupt zip local header for ' + name);
    const localName = dv.getUint16(localAt + 26, true);
    const localExtra = dv.getUint16(localAt + 28, true);
    const dataAt = localAt + 30 + localName + localExtra;
    if (dataAt + size > bytes.length) throw new Error('zip entry ' + name + ' exceeds the file');
    const data = bytes.slice(dataAt, dataAt + size);
    if (crc32(data) !== expectedCrc) throw new Error('zip entry ' + name + ' failed the CRC check');
    entries.push({ name, data });
  }
  return entries;
}
