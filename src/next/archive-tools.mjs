import { ZIP_LIMIT, downloadBytes, exportDevice, unpackDevice } from './device-files.mjs';
import { parseTable, restore, auditEntry } from '../core.mjs';
import { LIMITS } from '../schema.mjs';
import { sha256Hex } from '../profile-schema.mjs';
import { mapImportRow, previewImport, applyImport, resolveMapping, IMPORT_FIELDS, REQUIRED_FIELDS } from '../import.mjs';

// Keep the reviewed payload private. Detached summaries, stale controller
// epochs and previews from another archive cannot authorize a write.
const pending = new WeakMap();
const limit = 5 * 1024 * 1024;
const fail = code => { throw Object.assign(new Error(code), { code }); };

// No sample records or internal identifiers in a traveller's starting file.
export const historyTemplate = () => '\uFEFF' +
  IMPORT_FIELDS.filter(key => !['id', 'status'].includes(key)).join(',') + '\r\n';

export function openTable(bytes, encoding = 'utf-8', pasted = false) {
  if (!bytes.length || bytes.length > limit) fail('size');
  const raw = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  const tabs = pasted && /^[^\r\n]*\t/.test(raw);
  const source = pasted ? (tabs ? 'clipboard.tsv' : 'clipboard.csv') : 'import.csv';
  const table = parseTable(raw, tabs ? '\t' : ',');
  if (!table.rows.length || table.rows.length > LIMITS.flights ||
      table.headers.length > 256 || table.headers.some(h => !h)) fail('shape');
  const hash = sha256Hex(bytes);
  return {
    headers: table.headers.slice(), mapping: resolveMapping(table.headers),
    review(state, airports, mapping) {
      const keys = Object.keys(mapping);
      if (new Set(Object.values(mapping)).size !== keys.length ||
          keys.some(k => !IMPORT_FIELDS.includes(k) || !table.headers.includes(mapping[k])) ||
          REQUIRED_FIELDS.some(k => !Object.hasOwn(mapping, k))) fail('mapping');
      const plan = previewImport(state.flights, table, airports, { mapping, source });
      if (plan.flights.length > LIMITS.flights) fail('capacity');
      const summary = {
        adapter: plan.adapter, added: plan.added, updated: plan.updated, duplicates: plan.duplicates,
        conflicts: plan.conflicts.length, invalid: plan.invalid.length,
        pendingUnknown: plan.pendingUnknown, proposed: plan.items.length,
        rows: plan.outcomes.map(({ row, outcome, column, error }) => {
          const values = mapImportRow(table.rows[row - 1], mapping, plan.adapter);
          const sample = [values.date, values.from, values.to, values.flightNumber];
          if (plan.adapter === 'flighty') {
            sample.push(values.cabin, values.registration, values.departureTime, values.arrivalDate, values.arrivalTime);
          }
          return { row, outcome, column, error, sample: sample.filter(Boolean).join(' ') };
        }),
      };
      pending.set(summary, { state, plan, hash, bytes: bytes.length });
      return summary;
    },
  };
}

export function reviewBackup(state, airports, bytes) {
  if (!bytes.length || bytes.length > limit) fail('size');
  const incoming = restore(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)), airports);
  // JSON has no attachment bytes. Do not orphan existing files or restore
  // references to blobs that are absent from this device.
  if ([state, incoming].some(s => s.artifacts.some(a => a.origin?.startsWith('leg:') ||
      ['image', 'pdf'].includes(a.kind)))) fail('attachments');
  return compare(state, incoming);
}

export async function reviewZip(state, airports, bytes) {
  const { incoming, writes, missing } = await unpackDevice(bytes, airports);
  const summary = compare(state, incoming, writes);
  return { summary, missing, count: writes.length };
}

function compare(state, incoming, writes) {
  const summary = {};
  for (const key of ['flights', 'missions', 'wishes', 'drafts', 'changeSets', 'artifacts', 'assertions', 'memory', 'entityFacts', 'audit'])
    summary[key] = [state[key]?.length ?? 0, incoming[key].length];
  pending.set(summary, { state, incoming, writes });
  return summary;
}

export function materialize(state, review, canRestore) {
  const record = pending.get(review);
  if (!record || record.state !== state) fail('stale');
  if (record.incoming) {
    if (!canRestore) fail('local');
    return { state: record.incoming, outcome: 'restore', writes: record.writes };
  }
  const result = applyImport(state, record.plan, { sha256: record.hash, bytes: record.bytes });
  if (result.outcome !== 'proposed') return { ...result, state };
  result.state = { ...result.state, audit: [...state.audit, auditEntry('change.propose', result.changeSet.id)] };
  return result;
}

export function previousCopy(store) {
  if (!store) fail('local');
  const raw = store.storage.getItem(store.key + '.previous');
  if (store.storage.getItem(store.key) !== store.snapshot) fail('stale');
  if (raw === null) fail('empty');
  return raw;
}

export function openArchiveTools({ archive, airports, local, previousStore, locale, view, el, append, button, downloadText, status }) {
  const say = (zh, en) => locale === 'en' ? en : zh;
  const state = archive.state, epoch = archive.epoch;
  const dialog = el('dialog', undefined, 'leg-editor archive-tools');
  const heading = el('h2', local ? say('导入或恢复档案', 'Import or restore') : say('导入 CSV', 'Import CSV'));
  dialog.setAttribute('aria-label', heading.textContent);
  const input = el('input');
  input.type = 'file';
  input.accept = local ? '.csv,.json,.zip' : '.csv';
  const encoding = el('select');
  for (const name of ['UTF-8', 'GB18030', 'Big5']) encoding.append(new Option(name, name));
  const mapping = el('div'), result = el('div'), notice = el('p', '', 'muted');
  notice.setAttribute('role', 'status');
  let generation = 0;
  const current = n => dialog.open && dialog.isConnected && generation === n && archive.epoch === epoch && !archive.preview;
  const errors = {
    zipSize: say('ZIP 文件及解包内容各限 128 MiB。', 'ZIP and expanded contents are each limited to 128 MiB.'),
    binding: say('附件和航班记录不匹配，已停止恢复。', 'File or flight mismatch. Restore stopped.'),
    empty: say('还没有上一版备份。', 'No previous backup yet.'),
    stale: say('另一页面已修改档案，请刷新。', 'The archive changed in another tab. Reload first.'),
    size: say('文件为空或超过 5 MB。', 'Empty file or over 5 MB.'),
    shape: say('请检查表头、列数和记录数。', 'Check headers, columns and row count.'),
    capacity: say('导入后超出档案容量。', 'Import exceeds archive capacity.'),
    mapping: say('请指定日期、出发和到达机场，每列只能使用一次。', 'Map date, origin and destination. Use each column once.'),
    attachments: say('当前或目标档案含附件。请使用带附件的 ZIP 工具。', 'Linked files require the full ZIP tools.'),
    local: say('此处只接受 CSV。', 'Only CSV is available here.'),
  };
  const report = error => {
    result.replaceChildren();
    if (error.code === 'flightyColumn') {
      notice.textContent = say('Flighty 文件缺少必填列 ', 'Missing required Flighty column ') + error.column;
      return;
    }
    notice.textContent = errors[error.code] || say('无法读取，请检查文件格式与编码。', 'Check the file format and encoding.');
  };
  const submit = async (review, n, restoreMode) => {
    if (!current(n) || archive.busy) return;
    if (restoreMode && !confirm(say('替换本浏览器的全部档案和设置？此操作不会合并记录。',
      'Replace all records and settings in this browser? This will not merge them.'))) return;
    try {
      const response = await archive.commitFile(review, epoch);
      if (dialog.isConnected) dialog.close();
      if (response.outcome === 'restore') {
        status(say('已恢复本机档案。', 'Browser archive restored.'));
      } else {
        location.hash = '/capture';
        status(response.duplicate ? say('这份文件已提交过。', 'This proposal already exists.') :
          say('已提交待审批提案，尚未写入航段。', 'Proposal filed. Approve it in Capture to write flights.'));
      }
    } catch (error) {
      if (dialog.isConnected) report(error);
      else status(error.message, true);
    }
  };
  const exportAll = async () => {
    const n = generation;
    if (!current(n) || !local || !archive.canRestore()) return;
    try {
      const pack = await exportDevice(state);
      if (!current(n) || !archive.canRestore()) return;
      if (pack.missing.length && !confirm(say('文件缺失或损坏，仅保留其元数据。继续导出？', 'Files unavailable. Keep their metadata only and export?') +
        ' (' + pack.missing.length + ')\n' + pack.missing.slice(0, 10).join('\n'))) return;
      downloadBytes('aerion.private.with-files.zip', pack.bytes, 'application/zip');
      status(say('已导出附件数 ', 'Files exported ') + pack.count);
    } catch (e) { if (current(n)) notice.textContent = errors[e.code] || e.message; }
  };
  const showBackup = (bytes, n, pack) => {
    if (!local) fail('local');
    const review = pack?.summary || reviewBackup(state, airports, bytes);
    notice.textContent = say('整份替换，包含设置。当前记录数 → 恢复后记录数', 'Full replacement including settings. Current → restored counts');
    const labels = ['航段', '任务', '心愿', '草稿', '变更提案', '证据', '断言', '记忆', '实体事实', '审计'];
    Object.entries(review).forEach(([key, counts], index) =>
      result.append(el('p', say(labels[index], key) + ' · ' + counts.join(' → '))));
    if (pack) {
      result.append(el('p', say('校验通过的附件 ', 'Verified files ') + pack.count));
      if (pack.missing.length) {
        const warning = el('details');
        warning.open = true;
        warning.append(el('summary', say('以下附件缺失，恢复后仅保留元数据 ', 'Missing files, metadata only ') + pack.missing.length),
          el('pre', pack.missing.join('\n')));
        result.append(warning);
      }
    }
    if (state.artifacts.some(a => a.origin?.startsWith('leg:'))) {
      result.append(button(say('先备份当前档案和附件', 'Back up current archive with files'), exportAll));
    } else result.append(button(say('先备份当前档案', 'Download current backup'), () =>
      downloadText('aerion-before-restore.private.json', JSON.stringify(state, null, 2))));
    result.append(button(say('替换本机档案', 'Replace browser archive'), () => submit(review, n, true)));
  };
  const showCSV = (bytes, n, pasted = false) => {
    const table = openTable(bytes, pasted ? 'utf-8' : encoding.value, pasted);
    const fields = new Map();
    const options = append(el('details'), el('summary', say('调整列映射', 'Map columns')));
    const grid = el('div', undefined, 'archive-fields');
    const labels = ['日期', '出发机场', '到达机场', '销售航司', '实际承运', '航班号', '实际机型', '计划机型',
      '舱位', '座位', '注册号', '备注', '状态', '出发时间', '到达时间', '到达日期', '出发时区', '到达时区', '记录 ID'];
    IMPORT_FIELDS.forEach((key, index) => {
      const select = el('select');
      select.append(new Option(say('不导入', 'Skip'), ''));
      for (const name of table.headers) select.append(new Option(name, name));
      select.value = table.mapping[key] || '';
      fields.set(key, select);
      grid.append(append(el('label', say(labels[index], key) + (REQUIRED_FIELDS.includes(key) ? ' *' : '')), select));
    });
    const preview = () => {
      result.replaceChildren();
      const columns = Object.fromEntries([...fields].filter(([, field]) => field.value).map(([key, field]) => [key, field.value]));
      try {
        const review = table.review(state, airports, columns);
        notice.textContent = [
          say('新增 ', 'New ') + review.added, say('更新 ', 'Updates ') + review.updated,
          say('重复 ', 'Duplicates ') + review.duplicates, say('冲突 ', 'Conflicts ') + review.conflicts,
          say('无效 ', 'Invalid ') + review.invalid, say('待确认 ', 'Unconfirmed ') + review.pendingUnknown,
        ].join(' · ');
        if (review.adapter === 'flighty') {
          const times = [columns.departureTime, columns.arrivalTime].filter(Boolean);
          result.append(el('p', ['Flighty', ...times].join(' · ')));
        }
        const ignored = table.headers.filter(h => !Object.values(columns).includes(h));
        if (ignored.length) result.append(el('p', say('忽略列 · ', 'Ignored columns · ') + ignored.join(', ')));
        if (!columns.status) result.append(el('p', say('未指定状态，新增记录不计入已乘坐。', 'No status mapped. New flights remain unconfirmed.')));
        const list = el('div');
        const problems = review.rows.filter(x => ['invalid', 'conflict'].includes(x.outcome));
        let rows = problems.length ? problems : review.rows, offset = 0;
        const words = { added: '新增', updated: '更新', conflict: '冲突', duplicate: '重复', invalid: '无效' };
        const draw = () => {
          list.replaceChildren();
          for (const row of rows.slice(offset, offset + 20)) list.append(el('p',
            [row.row, say(words[row.outcome], row.outcome), row.sample, row.column, row.error].filter(Boolean).join(' · ')));
          list.append(append(el('div', undefined, 'action-row'),
            button(say('上一页', 'Previous'), () => { offset -= 20; draw(); }, { disabled: offset === 0 }),
            el('span', (offset + 1) + '–' + Math.min(offset + 20, rows.length) + ' / ' + rows.length),
            button(say('下一页', 'Next'), () => { offset += 20; draw(); }, { disabled: offset + 20 >= rows.length })));
        };
        if (problems.length) {
          const toggle = button(say('查看全部记录', 'Show all rows'), () => {
            rows = rows === problems ? review.rows : problems;
            toggle.textContent = rows === problems ? say('查看全部记录', 'Show all rows') : say('仅看问题', 'Show issues only');
            offset = 0;
            draw();
          });
          result.append(toggle, el('p', say('冲突和无效行不会提交。', 'Conflicts and invalid rows are excluded.')));
        }
        draw();
        result.append(list);
        if (review.proposed) result.append(button(say('提交待审批提案 · ', 'Propose changes · ') + review.proposed,
          () => submit(review, n, false), { primary: true }));
      } catch (error) { options.open = true; report(error); }
    };
    grid.onchange = () => {
      result.replaceChildren();
      notice.textContent = say('列映射已修改，请重新预览。', 'Mapping changed. Preview again.');
    };
    options.append(grid, button(say('重新预览', 'Preview again'), preview));
    mapping.append(options);
    preview();
  };
  const sheet = el('textarea');
  sheet.rows = 5;
  sheet.autocomplete = 'off';
  sheet.spellcheck = false;
  const resetPreview = () => {
    mapping.replaceChildren();
    result.replaceChildren();
    notice.textContent = '';
    return ++generation;
  };
  const editSheet = () => {
    input.value = '';
    encoding.disabled = !!sheet.value;
    return resetPreview();
  };
  sheet.oninput = editSheet;
  const paste = append(el('details'),
    el('summary', say('从表格粘贴', 'Paste from spreadsheet')),
    append(el('label', say('连同表头一起粘贴，列之间用制表符或逗号分隔。', 'Include column headers. Use tabs or commas between cells.')), sheet),
    button(say('预览粘贴内容', 'Preview pasted rows'), () => {
      if (!current(generation)) return;
      const n = editSheet();
      try {
        if (sheet.value.length > limit) fail('size');
        showCSV(new TextEncoder().encode(sheet.value), n, true);
      } catch (error) { report(error); }
    }));
  const read = async () => {
    sheet.value = '';
    const n = resetPreview();
    const file = input.files[0];
    if (!file) return;
    const json = /\.json$/i.test(file.name);
    const zip = /\.zip$/i.test(file.name);
    encoding.disabled = json || zip;
    try {
      if (zip && !local) fail('local');
      if (!file.size || file.size > (zip ? ZIP_LIMIT : limit)) fail(zip ? 'zipSize' : 'size');
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (!current(n)) return;
      if (zip) {
        const pack = await reviewZip(state, airports, bytes);
        if (current(n)) showBackup(null, n, pack);
      } else if (json) showBackup(bytes, n);
      else showCSV(bytes, n);
    } catch (error) { if (current(n)) report(error); }
  };
  input.onchange = encoding.onchange = read;
  dialog.onclose = () => { generation++; dialog.remove(); };
  dialog.append(heading, el('p', say('CSV 只生成待审批提案。预览和取消不会写入档案。',
    'CSV creates proposals only. Preview and cancel leave the archive untouched.')),
    el('p', say('可直接导入 Flighty 导出的 CSV。其他表格每行一段航班，填写出发日期（YYYY-MM-DD）和出发、到达机场三字码，其余信息可以留空。',
      'Use a Flighty CSV or one row per flight with a departure date (YYYY-MM-DD) and three-letter origin and destination airport codes. Other fields are optional.')),
    button(say('下载空白 CSV 模板', 'Download blank CSV template'), () =>
      downloadText('aerion-flights.csv', historyTemplate(), 'text/csv;charset=utf-8')),
    ...(local ? [button(say('导出私密 ZIP（含附件）', 'Export private ZIP with files'), exportAll)] : []),
    append(el('label', local ? 'CSV / JSON · 5 MB · ZIP 128 MiB' : 'CSV · 5 MB'), input),
    append(el('label', say('CSV 编码', 'CSV encoding')), encoding),
    paste,
    ...(local && previousStore ? [append(el('details'),
      el('summary', say('上一次保存前的副本', 'Previous browser backup')),
      el('p', say('自动副本不含个人记忆、实体事实和附件文件。恢复会替换当前档案，请先下载当前备份。',
        'Automatic copies omit personal memory, entity facts and attachment files. Download the current archive before replacing it.')),
      button(say('下载上一版', 'Download previous backup'), () => {
        if (!current(generation) || !archive.canRestore()) return;
        try { downloadText('aerion-previous.private.json', previousCopy(previousStore)); }
        catch (error) { report(error); }
      }),
      button(say('预览上一版', 'Preview previous backup'), () => {
        if (!current(generation) || !archive.canRestore()) return;
        const n = ++generation;
        input.value = '';
        sheet.value = '';
        encoding.disabled = false;
        mapping.replaceChildren();
        result.replaceChildren();
        try { showBackup(new TextEncoder().encode(previousCopy(previousStore)), n); }
        catch (error) { report(error); }
      }))] : []),
    mapping, notice, result, button(say('关闭', 'Close'), () => dialog.close()));
  view.append(dialog);
  dialog.showModal();
}
