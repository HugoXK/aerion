// An inbox of explicitly saved form values. Nothing here writes an archive.
import { EDIT_FIELDS } from './production-domain.mjs';

const tabs = new WeakMap();
const stores = { static: 'browser', mirror: 'single', 'local-single-user': 'single' };

export function draftFields(input) {
  const fields = {};
  for (const name of EDIT_FIELDS) {
    const value = input[name];
    if (typeof value !== 'string' || !value.trim()) continue;
    if (value.length > 500) throw Error('oversize');
    fields[name] = value;
  }
  if (!Object.keys(fields).some(key => !['date', 'status'].includes(key))) throw Error('empty');
  // Reopening a draft never supplies a passenger confirmation.
  fields.status = ['scheduled', 'cancelled'].includes(fields.status) ? fields.status : 'unknown';
  return fields;
}

function identity(value = '') {
  return value.toUpperCase().replace(/\s/g, '').replace(/^([A-Z]{2,3}|[A-Z]\d|\d[A-Z])0+(?=\d)/, '$1');
}

function matchesFlight(fields) {
  const from = identity(fields.from), to = identity(fields.to), number = identity(fields.flightNumber);
  return leg => leg.date === fields.date && leg.from === from && leg.to === to &&
    identity(leg.flightNumber) === number;
}

export function existingLeg(fields, flights) {
  if (fields.date && fields.from && fields.to) return flights.find(matchesFlight(fields));
}

function device(store, action, before, next) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('aerion.flight-drafts', 1);
    open.onupgradeneeded = () => {
      for (const key of ['browser', 'single']) open.result.createObjectStore(key, { keyPath:'id' });
    };
    let blocked = false;
    open.onblocked = () => { blocked = true; reject(Error('blocked')); };
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      if (blocked) return db.close();
      try {
        const tx = db.transaction(store, action === 'list' ? 'readonly' : 'readwrite');
        const records = tx.objectStore(store);
        let read, stale = false;
        tx.oncomplete = () => resolve(read?.result);
        tx.onabort = () => reject(stale ? Error('stale') : tx.error);
        if (action === 'list') read = records.getAll();
        else if (!before) records.add(next);
        else {
          const check = records.get(before.id);
          check.onsuccess = () => {
            if (!check.result || check.result.version !== before.version) {
              stale = true;
              tx.abort();
            } else if (action === 'remove') records.delete(before.id);
            else records.put(next);
          };
        }
      } catch (error) { reject(error); }
      finally { db.close(); }
    };
  });
}

export function draftInbox(mode, archive) {
  // Shared workspace data must never enter the device store. Each controller
  // owns its own in-memory inbox, discarded with the authenticated session.
  const volatile = mode === 'workspace';
  if (!volatile && !Object.hasOwn(stores, mode)) throw Error('unsupported');
  if (volatile && !tabs.has(archive)) tabs.set(archive, new Map());
  const memory = volatile && tabs.get(archive);
  async function transact(action, before, next) {
    if (!volatile) return device(stores[mode], action, before, next);
    if (action === 'list') return [...memory.values()];
    if (before && memory.get(before.id)?.version !== before.version) throw Error('stale');
    if (action === 'remove') memory.delete(before.id);
    else memory.set(next.id, next);
  }
  return {
    async list() {
      const rows = await transact('list');
      return rows.sort((a,b) => b.time - a.time);
    },
    async save(fields, before) {
      const next = { fields:draftFields(fields), id:before?.id || crypto.randomUUID(),
        version:crypto.randomUUID(), time:Date.now() };
      await transact('save', before, next);
      return next;
    },
    remove: before => transact('remove', before),
  };
}

export function mountDrafts(host, { mode, archive, say, button, el, open, scope }) {
  const inbox = draftInbox(mode, archive);
  let generation = 0;
  async function refresh() {
    const token = ++generation;
    try {
      const rows = await inbox.list();
      if (scope.signal.aborted || token !== generation) return;
      host.replaceChildren();
      if (!rows.length) return;
      host.append(el('h3', say('航班草稿', 'Flight drafts') + ' · ' + rows.length),
        el('p', mode === 'workspace' ? say('仅在当前标签页保留。', 'Kept in this tab only.')
          : say('仅在此设备保存，未写入档案。', 'Saved on this device only. Not in your archive.')));
      for (const row of rows) {
        const f = row.fields;
        const item = el('div', undefined, 'action-row');
        const text = [f.date, f.flightNumber, f.from, f.to].filter(Boolean).join(' ') || say('未完成航段', 'Incomplete flight');
        const duplicate = existingLeg(f, archive.state.flights);
        item.append(el('span', text), button(say('继续填写', 'Resume draft'), () => open(row)),
          button(say('删除草稿', 'Delete draft'), async () => {
            if (!confirm(say('删除这份草稿？', 'Delete this draft?'))) return;
            try { await inbox.remove(row); } finally { await refresh(); }
          }));
        if (duplicate) item.append(el('small', say('档案中已有相同航段', 'Already in archive')));
        host.append(item);
      }
    } catch {
      if (!scope.signal.aborted && token === generation)
        host.textContent = say('暂时无法打开草稿，请检查浏览器存储权限。', 'Cannot open drafts. Check browser storage access.');
    }
  }
  scope.listen(window, 'aerion-drafts', refresh);
  scope.listen(window, 'focus', refresh);
  refresh();
}

// A number without its zero padding can refer to more than one saved row.
// Never pick a winner by archive order, or transfer identity or travel facts.
export function duplicateReview(fields, flights) {
  if (!fields.date || !fields.from || !fields.to) return;
  const matches = flights.filter(matchesFlight(fields));
  if (!matches.length) return;
  if (matches.length > 1) return { ambiguous: true };
  const original = matches[0];
  const changes = EDIT_FIELDS.filter(key =>
    !['date','from','to','flightNumber','marketingCarrier','status'].includes(key) &&
    fields[key]?.trim() && fields[key] !== original[key]);
  return { original, changes };
}

export function showDuplicate({ host, review, controls, fields, say, el, button, apply, draft }) {
  host.replaceChildren();
  if (review.ambiguous) {
    host.textContent = say('有多条相似记录，请在飞行档案中核对。', 'Multiple possible matches. Check Flights before editing.');
  } else {
    const { original, changes } = review;
    host.append(el('strong', say('已有航段', 'Existing flight') + ' · ' +
      [original.date, original.flightNumber, original.from + ' → ' + original.to].filter(Boolean).join(' · ')));
    host.append(el('p', changes.length
      ? say('勾选要更新的项目。航班标识和乘坐状态保持不变。', 'Select changes to apply. Flight identity and travel status stay unchanged.')
      : say('没有可补充的详情。请在飞行档案中编辑原记录。', 'No details to add. Edit the original in Flights.')));
    const patch = {};
    const save = button(say('更新所选项目', 'Apply selected changes'), () => apply({ original, patch: { ...patch } }));
    save.disabled = true;
    for (const key of changes) {
      const control = controls.get(key);
      const label = el('label');
      const check = el('input');
      check.type = 'checkbox';
      check.onchange = () => {
        if (check.checked) patch[key] = fields[key];
        else delete patch[key];
        save.disabled = !Object.keys(patch).length;
      };
      const display = value => [...(control.options || [])].find(o => o.value === value)?.text || value || say('未填写', 'Empty');
      label.append(check, el('span', control.closest('label').firstChild.textContent + ' · ' +
        display(original[key]) + ' → ' + display(fields[key])));
      host.append(label);
    }
    if (changes.length) {
      if (draft) host.append(el('small', say('更新后将移除此草稿。', 'Updating removes this draft.')));
      host.append(save);
    }
  }
  host.hidden = false;
  host.focus();
}
