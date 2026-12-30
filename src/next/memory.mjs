import { formatDateTime } from '../i18n.mjs';
import { MEMORY_KINDS, listMemory, exportMemory } from '../domain/memory.mjs';

const names = {
  home_airport: 'Home airport', positioning_range: 'Positioning range', cabin_preference: 'Cabin preference',
  seat_preference: 'Seat preference', alliance_preference: 'Alliance preference', carrier_preference: 'Preferred airlines',
  experienced_type: 'Aircraft experienced', wished_type: 'Aircraft wish', experienced_cabin: 'Cabin experienced',
  wished_cabin: 'Cabin wish', budget: 'Budget', holiday: 'Holiday', connection_time: 'Connection time',
  tradeoff: 'Priorities', research_history: 'Research history',
};

export function mountMemory(root, { archive, edit, say, download, status, shared }) {
  const epoch = archive.epoch, state = archive.state;
  const labels = new Map(MEMORY_KINDS.map(k => [k.id, say(k.label, names[k.id])]));
  const sources = { user: say('手动填写', 'Entered by you'), agent: say('助手', 'Assistant'),
    evidence: say('行程凭证', 'Travel document'), import: say('导入', 'Import') };
  function node(tag, text) {
    const el = document.createElement(tag);
    if (text) el.textContent = text;
    return el;
  }
  function button(label, run) {
    const el = node('button', label);
    el.type = 'button';
    el.onclick = run;
    return el;
  }
  const form = node('form'), kind = node('select'), value = node('input'), amount = node('input');
  const adopted = node('input'), consent = node('input'), search = node('input'), list = node('div');
  const submit = node('button', say('保存长期偏好', 'Save preference'));
  let selected = null;
  const cancel = button(say('取消编辑', 'Cancel edit'), () => start(null));
  function start(item) {
    selected = item;
    form.reset();
    cancel.hidden = !item;
    if (item) {
      kind.value = item.kind;
      value.value = item.value;
      amount.value = item.number ?? '';
      adopted.checked = !!item.adopted;
      value.focus();
    }
    kind.onchange();
  }
  const live = () => root.isConnected && epoch === archive.epoch && !archive.busy;
  async function change(action, input) {
    if (!live() || !edit) return;
    try {
      await archive.changeMemory(action, input, epoch);
      status(say('出行偏好已更新。', 'Travel preferences updated.'));
    } catch {
      status(say('更改未确认，请刷新核对。', 'Change not confirmed. Reload to check.'), true);
    }
  }
  root.append(node('p', shared
    ? say('此工作区成员可查看这些偏好。请勿填写私人证件信息。', 'Workspace members can see these preferences. Keep identity documents private.')
    : say('偏好保存在当前档案中。单次路线查询不会自动保存。', 'Preferences stay in this archive. Individual searches are never saved automatically.')));
  if (edit) {
    for (const [id, label] of labels) kind.add(new Option(label, id));
    value.required = true;
    value.maxLength = 500;
    Object.assign(amount, { type: 'number', min: '0', max: '1000000', step: '1' });
    adopted.type = consent.type = 'checkbox';
    consent.required = true;
    const field = (title, control) => {
      const label = node('label', title);
      label.append(control);
      form.append(label);
    };
    field(say('偏好类别', 'Preference type'), kind);
    field(say('偏好内容', 'Preference value'), value);
    field(say('数值（可选）', 'Number (optional)'), amount);
    field(say('已采纳', 'Adopted'), adopted);
    field(say('同意长期保存在此档案', 'Save permanently in this archive'), consent);
    form.append(submit, cancel);
    kind.onchange = () => {
      value.placeholder = ({ home_airport: say('三位机场代码', 'Three-letter airport code'),
        carrier_preference: say('用空格分隔航司代码', 'Airline codes separated by spaces'),
        budget: say('币种和金额', 'Currency and amount'), connection_time: say('分钟', 'Minutes'),
        cabin_preference: 'F / J / W / Y' })[kind.value] || '';
    };
    start(null);
    value.oninput = () => value.setCustomValidity('');
    form.onsubmit = event => {
      event.preventDefault();
      if (!value.value.trim()) {
        value.setCustomValidity(say('请填写偏好。', 'Enter a value.'));
        value.reportValidity();
        return;
      }
      const item = { kind: kind.value, value: value.value.trim(), number: amount.value || null,
        scope: 'permanent', source: { kind: 'user' }, adopted: adopted.checked };
      change(selected ? 'edit' : 'add', { id: selected?.id, item });
    };
    root.append(form);
  }
  search.type = 'search';
  search.setAttribute('aria-label', say('搜索偏好', 'Search preferences'));
  search.placeholder = say('搜索偏好', 'Search preferences');
  root.append(search, list);
  function draw() {
    list.replaceChildren();
    const items = listMemory(state).filter(item =>
      [labels.get(item.kind), item.value, item.source?.ref].join(' ').toLowerCase().includes(search.value.trim().toLowerCase()));
    if (!items.length) list.append(node('p', say('暂无匹配的偏好。', 'No matching preferences.')));
    for (const item of items) {
      const row = node('article');
      const trip = item.scope === 'trip';
      row.append(node('h3', labels.get(item.kind)), node('p', item.value),
        node('small', [trip ? say('单次', 'This trip') : say('长期', 'Permanent'),
          sources[item.source?.kind], item.source?.ref, item.number == null ? '' : String(item.number),
          item.adopted ? say('已采纳', 'Adopted') : '', formatDateTime(item.updatedAt, say('zh', 'en'))].filter(Boolean).join(' · ')));
      if (edit && !trip) row.append(button(say('编辑偏好', 'Edit preference'), () => start(item)));
      if (edit) row.append(button(say('删除偏好', 'Delete preference'), () => {
        if (confirm(say('删除这项偏好？', 'Delete this preference?'))) change('remove', { id: item.id });
      }));
      list.append(row);
    }
  }
  search.oninput = draw;
  draw();
  if (state.memory?.length) {
    root.append(button(say('导出全部偏好', 'Export preferences'), () => {
      if (live()) download('aerion-memory.private.json', JSON.stringify(exportMemory(state), null, 2));
    }));
    if (edit) root.append(button(say('清空全部偏好', 'Clear all preferences'), () => {
      if (confirm(say('清空全部偏好？航段会保留。', 'Clear all preferences? Flights will be kept.'))) change('clear', {});
    }));
  }
}
