// A bounded, accessible entity combobox for the forms.
//
// A native `<datalist>` is not a search surface: the browser receives every
// option, expands the whole list and freezes a renderer on a nine-thousand-row
// airport table. This combobox keeps a normalised, searchable index in memory
// and renders at most `SUGGESTION_LIMIT` options at a time. It implements the
// ARIA combobox/listbox pattern with keyboard and pointer support and leaves
// free-text resolution to the form's own submit path.
export const SUGGESTION_LIMIT = 20;

const ASCII = /^[\x00-\x7f]*$/;
const fold = value => {
  const text = String(value ?? '').trim();
  if (!text) return '';
  const lower = ASCII.test(text)
    ? text.toLowerCase()
    : text.normalize('NFKC').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  return lower.replace(/\s+/g, ' ').trim();
};
const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function prepareRow(row) {
  const code = String(row.code ?? '').trim().toUpperCase();
  const name = String(row.name ?? '').trim();
  const meta = String(row.meta ?? '').trim();
  const aliases = [...new Set((Array.isArray(row.aliases) ? row.aliases : [])
    .map(value => String(value ?? '').trim())
    .filter(Boolean))];
  const codeL = fold(code);
  const nameL = fold(name);
  const metaL = fold(meta);
  const aliasL = aliases.map(fold).filter(Boolean);
  return {
    row,
    code,
    codeL,
    nameL,
    aliasL,
    metaL,
    haystack: [codeL, nameL, ...aliasL, metaL].filter(Boolean).join(' '),
    rank: Number.isFinite(row.rank) ? row.rank : 50,
  };
}

const order = (a, b) =>
  a.p.rank - b.p.rank ||
  compareText(a.p.nameL, b.p.nameL) ||
  compareText(a.p.codeL, b.p.codeL);

const orderPrepared = (a, b) =>
  a.rank - b.rank ||
  compareText(a.nameL, b.nameL) ||
  compareText(a.codeL, b.codeL);

export function createSuggestionIndex(rows = []) {
  const prepared = [];
  const byCode = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row.code !== 'string' || !row.code.trim()) continue;
    const entry = prepareRow(row);
    if (!entry.code) continue;
    prepared.push(entry);
    if (!byCode.has(entry.code)) byCode.set(entry.code, entry.row);
  }
  const ordered = prepared.slice().sort(orderPrepared);

  return {
    size: prepared.length,
    hasExactCode(code) {
      return byCode.has(String(code ?? '').trim().toUpperCase());
    },
    search(query, limit = SUGGESTION_LIMIT) {
      const max = Math.max(0, Math.min(Math.floor(Number(limit) || 0), prepared.length));
      if (!max) return [];
      const needle = fold(query);
      if (!needle) return ordered.slice(0, max).map(entry => entry.row);
      const tokens = needle.split(' ').filter(Boolean);
      const hits = [];
      for (const p of prepared) {
        let matches = true;
        for (const token of tokens) {
          if (!p.haystack.includes(token)) {
            matches = false;
            break;
          }
        }
        if (!matches) continue;
        let points = 8;
        if (p.codeL === needle) points = 0;
        else if (p.aliasL.includes(needle)) points = 1;
        else if (p.codeL.startsWith(needle)) points = 2;
        else if (p.aliasL.some(alias => alias.startsWith(needle))) points = 3;
        else if (p.nameL.startsWith(needle)) points = 4;
        else if (p.codeL.includes(needle)) points = 5;
        else if (p.aliasL.some(alias => alias.includes(needle))) points = 6;
        else if (p.nameL.includes(needle)) points = 7;
        hits.push({ p, points });
      }
      hits.sort((a, b) => a.points - b.points || order(a, b));
      return hits.slice(0, max).map(hit => hit.p.row);
    },
  };
}

let nextId = 0;
let closeActive = null;

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * Turn a text input into an entity combobox.
 *
 * `getIndex` returns a `createSuggestionIndex` object (or a row array, which is
 * indexed once). `prepare` is optional and may fetch a larger catalogue; return
 * true when the index changed so the open listbox refreshes in place.
 */
export function attachEntityCombobox(input, options = {}) {
  if (!input || input.dataset.entityCombobox === 'on') return null;
  input.dataset.entityCombobox = 'on';
  const limit = Math.max(1, Math.floor(Number(options.limit) || SUGGESTION_LIMIT));

  let derivedIndex = null;
  let derivedRows = null;
  const getIndex = () => {
    if (typeof options.getIndex === 'function') {
      const value = options.getIndex();
      if (!value) return null;
      if (typeof value.search === 'function') return value;
      if (Array.isArray(value)) {
        if (value !== derivedRows) {
          derivedRows = value;
          derivedIndex = createSuggestionIndex(value);
        }
        return derivedIndex;
      }
      return null;
    }
    if (options.index && typeof options.index.search === 'function') return options.index;
    return null;
  };

  const listId = `entity-suggestions-${++nextId}`;
  let wrapper = input.parentNode;
  if (!wrapper.classList?.contains('entity-combobox')) {
    wrapper = element('span', 'entity-combobox');
    input.parentNode.insertBefore(wrapper, input);
    wrapper.append(input);
  }
  const listbox = element('div', 'entity-suggestions');
  listbox.id = listId;
  listbox.setAttribute('role', 'listbox');
  listbox.setAttribute('aria-label', options.label || '候选建议');
  listbox.hidden = true;
  wrapper.append(listbox);

  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-haspopup', 'listbox');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-expanded', 'false');
  input.setAttribute('aria-controls', listId);
  input.setAttribute('autocomplete', 'off');
  input.setAttribute('spellcheck', 'false');
  input.removeAttribute('list');

  let open = false;
  let active = -1;
  let rows = [];
  let selecting = false;
  let preparing = false;
  let blurTimer = 0;

  const fit = () => {
    listbox.style.left = '';
    const rect = listbox.getBoundingClientRect();
    if (!rect.width) return;
    const overflow = rect.right - (window.innerWidth - 8);
    if (overflow <= 0) return;
    const shift = Math.min(overflow, Math.max(0, rect.left - 8));
    if (shift > 0) listbox.style.left = `-${shift}px`;
  };

  const setActive = index => {
    if (index === active) return;
    active = index;
    for (let i = 0; i < listbox.children.length; i += 1) {
      const option = listbox.children[i];
      const selected = i === active;
      option.setAttribute('aria-selected', selected ? 'true' : 'false');
      option.classList.toggle('is-active', selected);
    }
    const current = active >= 0 ? listbox.children[active] : null;
    if (current) {
      input.setAttribute('aria-activedescendant', current.id);
      current.scrollIntoView?.({ block: 'nearest' });
    } else {
      input.removeAttribute('aria-activedescendant');
    }
  };

  const hide = () => {
    listbox.hidden = true;
    listbox.replaceChildren();
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
  };

  const close = () => {
    open = false;
    active = -1;
    rows = [];
    hide();
    if (closeActive === close) closeActive = null;
  };

  const render = () => {
    const index = getIndex();
    rows = open && index ? index.search(input.value, limit) : [];
    if (!open || !rows.length) {
      active = -1;
      hide();
      return;
    }
    if (active >= rows.length) active = -1;
    const fragment = document.createDocumentFragment();
    rows.forEach((row, position) => {
      const option = element('div', 'entity-option');
      option.id = `${listId}-option-${position}`;
      option.setAttribute('role', 'option');
      option.dataset.code = row.code;
      const selected = position === active;
      option.setAttribute('aria-selected', selected ? 'true' : 'false');
      if (selected) option.classList.add('is-active');
      const code = element('span', 'entity-option-code', row.code);
      const body = element('span', 'entity-option-body');
      body.append(element('span', 'entity-option-name', row.name || row.code));
      if (row.meta) body.append(element('span', 'entity-option-meta', row.meta));
      option.append(code, body);
      option.addEventListener('mousedown', event => event.preventDefault());
      option.addEventListener('pointerenter', () => setActive(position));
      option.addEventListener('click', event => {
        event.preventDefault();
        choose(row);
      });
      fragment.append(option);
    });
    listbox.replaceChildren(fragment);
    listbox.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    if (active >= 0 && listbox.children[active]) {
      input.setAttribute('aria-activedescendant', listbox.children[active].id);
    } else {
      input.removeAttribute('aria-activedescendant');
    }
    fit();
  };

  const choose = row => {
    if (!row) return;
    selecting = true;
    try {
      input.value = row.code;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    } finally {
      selecting = false;
    }
    close();
    options.onSelect?.(row);
  };

  const runPrepare = async () => {
    if (preparing || typeof options.prepare !== 'function') return;
    preparing = true;
    let changed = false;
    try {
      changed = await options.prepare();
    } catch {
      changed = false;
    } finally {
      preparing = false;
    }
    if (changed && open && document.activeElement === input) render();
  };

  const begin = () => {
    if (open) return;
    if (closeActive && closeActive !== close) closeActive();
    closeActive = close;
    open = true;
    active = -1;
  };

  const show = () => {
    clearTimeout(blurTimer);
    begin();
    render();
    void runPrepare();
  };

  input.addEventListener('focus', show);
  input.addEventListener('click', () => {
    if (!open) show();
  });
  input.addEventListener('input', () => {
    if (selecting) return;
    begin();
    active = -1;
    render();
    void runPrepare();
  });
  input.addEventListener('blur', () => {
    clearTimeout(blurTimer);
    blurTimer = window.setTimeout(() => {
      if (!wrapper.contains(document.activeElement)) close();
    }, 120);
  });
  input.addEventListener('keydown', event => {
    if (event.isComposing) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!open) show();
      if (!rows.length) return;
      event.preventDefault();
      if (event.key === 'ArrowDown') {
        setActive(active < rows.length - 1 ? active + 1 : 0);
      } else {
        setActive(active <= 0 ? rows.length - 1 : active - 1);
      }
      return;
    }
    if (event.key === 'Enter') {
      if (open && active >= 0 && rows[active]) {
        event.preventDefault();
        choose(rows[active]);
      }
      return;
    }
    if (event.key === 'Escape' && open) {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key === 'Tab') {
      if (open && active >= 0 && rows[active]) choose(rows[active]);
      else close();
    }
  });
  const outside = event => {
    if (open && !wrapper.contains(event.target)) close();
  };
  document.addEventListener('pointerdown', outside);
  const dispose = () => {
    clearTimeout(blurTimer);
    document.removeEventListener('pointerdown', outside);
    close();
  };

  return {
    input,
    listbox,
    refresh() {
      if (open) render();
    },
    dispose,
    open: show,
    close,
  };
}
