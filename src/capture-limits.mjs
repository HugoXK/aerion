import { INGEST_LIMITS } from './ingest.mjs';

export const FILE_LIMITS = Object.freeze({
  // Same ceiling as the existing file import: a calendar or a pass is a few
  // kilobytes, and a larger upload is refused instead of scanned.
  bytes: 5 * 1024 * 1024,
  text: INGEST_LIMITS.text,
  events: 200,
  zipEntries: 64,
  entryBytes: 2 * 1024 * 1024,
  totalBytes: 5 * 1024 * 1024,
  passJsonBytes: 2 * 1024 * 1024,
});
