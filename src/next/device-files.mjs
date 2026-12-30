import { hostedArtefactContent } from '../workspace-api.mjs';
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

async function readFile(archive, id) {
  const binding = archive.repository.files?.binding;
  if (!binding) return getDeviceBlob(id);
  try { return await hostedArtefactContent(id, { binding }); }
  catch (error) {
    if (error.status !== 404) throw error;
    return null;
  }
}

const exporting = new WeakSet();
export async function exportFiles(archive, root, say, status) {
  const epoch = archive.epoch;
  const current = () => root.isConnected && archive.epoch === epoch && archive.canManageFiles();
  if (exporting.has(root) || !current()) return;
  exporting.add(root);
  try {
    status(say('正在校验附件…', 'Checking files…'));
    const pack = await exportDevice(archive.state, id => {
      if (!current()) error('stale');
      return readFile(archive, id);
    });
    if (!current()) return;
    if (pack.missing.length && !confirm(pack.missing.length + say(
      ' 个附件缺失或已损坏。继续导出其余文件和档案？', ' files missing or damaged. Export the remaining files and records?'))) {
      status(say('已取消导出。', 'Export cancelled.'));
      return;
    }
    downloadBytes('aerion.private.with-files.zip', pack.bytes, 'application/zip');
    status(say('已导出私人档案，请妥善保管。附件数 ', 'Keep your private archive safe. Files exported ') + pack.count);
  } catch (e) {
    if (current()) status(e.code === 'zipSize' ? say('压缩包超过 128 MiB，请单独下载附件。', 'Archive exceeds 128 MiB. Download files individually.')
      : say('导出失败，请检查连接和访问权限。', 'Export failed. Check your connection and permissions.'), true);
  } finally { exporting.delete(root); }
}

export function manageFiles({ archive, leg, view, say, el, append, button, status }) {
  const epoch = archive.epoch;
  const dialog = el('dialog', undefined, 'leg-editor archive-tools');
  const message = el('p');
  message.setAttribute('role', 'status');
  const title = [leg.date, leg.flightNumber, leg.from, '→', leg.to].filter(Boolean).join(' ');
  dialog.setAttribute('aria-label', title);
  const files = archive.repository?.files;
  const hosted = !!files?.binding;
  dialog.append(el('h2', title), el('p', hosted
    ? say('保存在工作区，成员可查看。图片或 PDF，单个文件上限 ', 'Shared with workspace members. Images or PDF, maximum ') +
      Math.min(25000000, files.uploadBound ?? 25000000) / 1000000 + ' MB'
    : say('仅保存在本机 · 图片或 PDF · 单个文件上限 25 MB',
    'On this device only · Images or PDF · 25 MB per file')), message);
  const current = () => dialog.isConnected && dialog.open && archive.canManageFiles() && archive.epoch === epoch;
  const action = (label, run) => button(label, async () => {
    if (!current()) return;
    try { await run(); }
    catch (e) {
      const text = e.code === 'cleanup' ? say('已移除关联，未能确认工作区原件已删除。', 'Unlinked. File deletion could not be confirmed.')
        : e.code === 'too_large' ? say('文件超过大小限制。', 'File exceeds the size limit.')
        : e.code === 'unsupported_type' ? say('请选择 JPEG、PNG、GIF、WebP 或 PDF。', 'Choose JPEG, PNG, GIF, WebP or PDF.')
        : e.code === 'device_store_failed' ? say('无法保存，请检查浏览器存储空间。', 'Check available browser storage.')
        : e.code === 'upload_rejected' ? say('工作区拒绝了此文件，请检查格式和权限。', 'Upload rejected. Check format and permissions.')
        : say('无法确认附件操作结果，请刷新档案后核对。', 'Could not confirm the file operation. Reload and check the archive.');
      if (current()) message.textContent = text;
      else status(text, true);
    }
  });
  const input = el('input');
  input.type = 'file';
  input.accept = 'image/jpeg,image/png,image/gif,image/webp,application/pdf';
  dialog.append(append(el('label', say('选择文件', 'Choose a file')), input),
    action(say('添加附件', 'Add file'), async () => {
      if (!input.files[0]?.size) { message.textContent = say('请选择非空文件。', 'Choose a nonempty file.'); return; }
      await archive.attachFile(leg.id, input.files[0], epoch);
      status(hosted ? say('附件已上传到工作区。', 'File saved to workspace.') : say('附件已保存到本机。', 'File saved on this device.'));
    }));
  for (const a of artifactsForLeg(archive.state, leg.id)) {
    const date = new Date(a.receivedAt);
    const label = legBinding(a).contentType.split('/')[1].toUpperCase() + ' · ' +
      (a.bytes < 1000 ? a.bytes + ' B' : a.bytes < 1000000 ? Math.ceil(a.bytes / 1000) + ' KB' : (a.bytes / 1000000).toFixed(1) + ' MB') +
      (Number.isNaN(date.getTime()) ? '' : ' · ' + date.toLocaleString(say('zh-CN', 'en-US'), { dateStyle: 'short', timeStyle: 'short' }));
    dialog.append(append(el('div', undefined, 'action-row'), el('p', label),
      action(say('下载', 'Download'), async () => {
        const record = await readFile(archive, a.id);
        if (!current()) return;
        if (!matches(a, record?.bytes)) {
          message.textContent = say('文件缺失或损坏，保留元数据。', 'File missing or damaged. Metadata retained.') + ' ' + a.id;
          return;
        }
        downloadBytes(attachmentFileName(a).split('/').pop(), record.bytes, legBinding(a).contentType);
      }),
      action(say('移除', 'Remove'), async () => {
        if (!confirm((hosted ? say('从工作区删除这个文件？所有成员将无法再访问。', 'Delete this file for all workspace members?') : say('从本机删除这个文件？', 'Delete this file from the device?')) + '\n' + label)) return;
        await archive.detachFile(leg.id, a.id, epoch);
        status(say('已移除附件。', 'File removed.'));
      })));
  }
  dialog.append(button(say('关闭', 'Close'), () => dialog.close()));
  dialog.onclose = () => dialog.remove();
  view.append(dialog);
  dialog.showModal();
}
