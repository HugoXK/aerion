import {
  artifactsForLeg, attachmentFileName, buildExportZip, deleteDeviceBlob, getDeviceBlob, insertDeviceBlob,
  legBinding, parseBoundedExport, randomArtefactId, remapArtifactIds, verifyBlob, kindFor,
} from '../artefacts.mjs';
import { restore } from '../core.mjs';
import { LIMITS } from '../schema.mjs';

// Bound both the input and the expanded working set on mobile.
export const ZIP_LIMIT = 128 * 1024 * 1024;
const error = code => { throw Object.assign(new Error(code), { code }); };
const linked = state => state.artifacts.filter(a => legBinding(a));
const matches = (a, bytes) => bytes?.length === a.bytes && verifyBlob(a, bytes).status === 'ok';

export async function exportDevice(state, get = getDeviceBlob) {
  const files = new Map(), missing = [];
  let total = 0;
  for (const a of linked(state)) {
    if (total + a.bytes > ZIP_LIMIT) error('zipSize');
    const record = await get(a.id);
    if (!matches(a, record?.bytes)) { missing.push(a.id); continue; }
    files.set(a.id, record);
    total += a.bytes;
  }
  const bytes = buildExportZip({ state, files });
  if (bytes.length > ZIP_LIMIT) error('zipSize');
  return { bytes, missing, count: files.size };
}

export async function unpackDevice(bytes, airports) {
  if (!bytes.length || bytes.length > ZIP_LIMIT) error('zipSize');
  const { archive, files } = await parseBoundedExport(bytes, {
    maxEntries: LIMITS.artifacts + 2, maxEntryBytes: ZIP_LIMIT, maxTotalBytes: ZIP_LIMIT,
  });
  const state = restore(archive, airports);
  const flights = new Set(state.flights.map(f => f.id));
  const ids = new Map(), writes = [], missing = [];
  for (const a of state.artifacts) {
    const binding = legBinding(a), file = files.get(a.id);
    if (!binding) {
      if (file || a.origin?.startsWith('leg:')) error('binding');
      continue;
    }
    if (!flights.has(binding.legId) || kindFor(binding.contentType) !== a.kind) error('binding');
    // Missing records must not accidentally link to unrelated device bytes.
    const id = randomArtefactId();
    ids.set(a.id, id);
    if (!file) { missing.push(a.id); continue; }
    if (file.contentType !== binding.contentType || file.kind !== a.kind ||
        file.fileName !== attachmentFileName(a) || !matches(a, file.bytes)) error('binding');
    writes.push({ id, bytes: file.bytes, contentType: binding.contentType });
  }
  const next = remapArtifactIds(state, ids);
  next.artifacts = next.artifacts.map(a => legBinding(a) ? { ...a, retention: 'device' } : a);
  return { incoming: restore(next, airports), writes, missing };
}

export async function stageFiles(writes, save, device = {}) {
  const staged = [];
  try {
    for (const { id, bytes, contentType } of writes) {
      await (device.insert || insertDeviceBlob)(id, bytes, contentType);
      staged.push(id);
    }
    return await save();
  } catch (cause) {
    // A write boundary may report a binding change after durable commit.
    // Retain the staged bytes whenever persistence cannot be ruled out.
    if (staged.length && device.referenced && device.referenced(staged)) throw cause;
    const cleanup = await Promise.allSettled(staged.map(async id => (device.remove || deleteDeviceBlob)(id)));
    if (cleanup.some(r => r.status === 'rejected')) {
      throw new Error('Restore aborted. Some temporary files could not be removed.', { cause });
    }
    throw cause;
  }
}

export function downloadBytes(name, data, type) {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

export function manageFiles({ archive, leg, view, say, el, append, button, status, readOnly = false, binding = null }) {
  const epoch = archive.epoch;
  const dialog = el('dialog', undefined, 'leg-editor archive-tools');
  const message = el('p');
  message.setAttribute('role', 'status');
  const title = [leg.date, leg.flightNumber, leg.from, '→', leg.to].filter(Boolean).join(' ');
  dialog.setAttribute('aria-label', title);
  dialog.append(el('h2', title), el('p', readOnly ? (binding ? say('工作区', 'Workspace') : say('本机', 'This device')) : say('仅保存在本机 · 图片或 PDF · 单个文件上限 25 MB',
    'On this device only · Images or PDF · 25 MB per file')), message);
  const current = () => dialog.isConnected && dialog.open && (readOnly || archive.canRestore()) && archive.epoch === epoch;
  const action = (label, run) => button(label, async () => {
    if (!current()) return;
    try { await run(); }
    catch (e) {
      if (current()) message.textContent = e.message;
      else status(e.message, true);
    }
  });
  const input = el('input');
  input.type = 'file';
  input.accept = 'image/jpeg,image/png,image/gif,image/webp,application/pdf';
  if (!readOnly) dialog.append(append(el('label', say('选择文件', 'Choose a file')), input),
    action(say('添加附件', 'Add file'), async () => {
      if (!input.files.length) { message.textContent = say('请先选择文件。', 'Select a file first.'); return; }
      await archive.attachLocal(leg.id, input.files[0], epoch);
      status(say('附件已保存到本机。', 'File saved on this device.'));
    }));
  for (const a of artifactsForLeg(archive.state, leg.id)) {
    const label = legBinding(a).contentType + ' · ' + a.bytes + ' B · ' + a.receivedAt;
    dialog.append(append(el('div', undefined, 'action-row'), el('p', label),
      action(say('下载', 'Download'), async () => {
        const hosted = a.retention === 'workspace';
        if (hosted && !binding) {
          message.textContent = say('请切换至原工作区。', 'Open the original workspace.');
          return;
        }
        const record = hosted
          ? await (await import('../workspace-api.mjs')).hostedArtefactContent(a.id, { binding })
          : await getDeviceBlob(a.id);
        if (!current()) return;
        if (!matches(a, record?.bytes)) {
          message.textContent = say('文件缺失或损坏，保留元数据。', 'File missing or damaged. Metadata retained.') + ' ' + a.id;
          return;
        }
        downloadBytes(attachmentFileName(a).split('/').pop(), record.bytes, legBinding(a).contentType);
      }),
      readOnly ? '' : action(say('移除', 'Remove'), async () => {
        if (!confirm(say('从本机删除这个文件？', 'Delete this file from the device?') + '\n' + label)) return;
        await archive.detachLocal(leg.id, a.id, epoch);
        status(say('已移除附件。', 'File removed.'));
      })));
  }
  dialog.append(button(say('关闭', 'Close'), () => dialog.close()));
  dialog.onclose = () => dialog.remove();
  view.append(dialog);
  dialog.showModal();
}
