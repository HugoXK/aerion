import { icon } from './icons.mjs';

const $ = id => document.getElementById(id);
let unique = 0;
const el = (tag, text, cls, glyph) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  if (glyph) node.append(icon(glyph, 'glyph-trail'));
  return node;
};
const link = (text, href, cls, glyph) => {
  const node = el('a', text, cls, glyph);
  node.href = href;
  return node;
};
const button = (text, cls = 'secondary', glyph) => {
  const node = el('button', text, cls, glyph);
  node.type = 'button';
  return node;
};

const status = (id, label) => el('span', label, `status status-${id}`);
const field = (label, control) => {
  const wrapper = el('label', label);
  wrapper.append(control);
  return wrapper;
};
const select = options => {
  const node = el('select');
  for (const [value, text] of options) {
    const option = el('option', text);
    option.value = value;
    node.append(option);
  }
  return node;
};

export const RENDERERS = {
  brand: () => {
    const node = el('a', undefined, 'brand');
    node.href = '#/overview';
    node.append(icon('plane', 'glyph-lead'), 'AERION ', el('small', 'STUDIO'));
    return node;
  },
  'world-nav': () => {
    const nav = el('nav', undefined, 'world-nav');
    nav.setAttribute('aria-label', '主导航');
    for (const [label, current] of [['旅程', false], ['地图', false], ['档案', false], ['机库', true], ['探索', false], ['护照', false]]) {
      const a = link(label, '#/gallery');
      if (current) a.setAttribute('aria-current', 'page');
      nav.append(a);
    }
    return nav;
  },
  tabbar: () => {
    const nav = el('nav', undefined, 'tabbar');
    nav.setAttribute('aria-label', '底部导航');
    for (const [label, current] of [['旅程', false], ['地图', false], ['档案', true], ['机库', false], ['护照', false]]) {
      const a = link(label, '#/gallery');
      if (current) a.setAttribute('aria-current', 'page');
      nav.append(a);
    }
    return nav;
  },
  'account-menu': () => {
    const details = el('details', undefined, 'account');
    details.open = true;
    const summary = el('summary', '账户');
    summary.setAttribute('aria-label', '账户与设置');
    const panel = el('div', undefined, 'account-panel');
    const privacy = el('p', undefined, 'privacy');
    privacy.append(el('i'), el('span', '本地 · 私有档案'));
    const nav = el('nav');
    nav.setAttribute('aria-label', '账户菜单');
    for (const [label, current] of [['数据覆盖', false], ['航空知识', false], ['用量与结算', true], ['数据与设置', false]]) {
      const a = link(label, '#/gallery');
      if (current) a.setAttribute('aria-current', 'page');
      nav.append(a);
    }
    const actions = el('div', undefined, 'account-actions');
    actions.append(button('主题：浅色', 'secondary theme-toggle'));
    panel.append(privacy, nav, actions);
    details.append(summary, panel);
    return details;
  },
  'command-palette': () => {
    const palette = el('div', undefined, 'palette');
    const field = el('div', undefined, 'palette-field');
    const id = `gallery-palette-${++unique}`;
    const label = el('label', '搜索机场、航司、机型、航班号或我的飞行');
    label.htmlFor = id;
    const input = el('input');
    input.id = id;
    input.type = 'search';
    input.value = 'PVG';
    field.append(label, input, button('关闭'));
    const list = el('ul', undefined, 'palette-results');
    list.setAttribute('aria-label', '搜索结果');
    const row = (title, meta, kind, reference) => {
      const item = el('li', undefined, 'palette-row');
      const body = el('span', undefined, 'palette-body');
      body.append(el('span', title, 'palette-title'), el('span', meta, 'palette-meta'));
      const tag = el('span', kind, 'palette-kind');
      if (reference) {
        item.classList.add('is-reference');
        item.append(body, tag);
      } else {
        const hit = el('button', undefined, 'palette-hit');
        hit.type = 'button';
        hit.append(body, tag);
        item.append(hit);
      }
      return item;
    };
    list.append(
      row('上海浦东国际机场', 'PVG · ZSPD · Shanghai Pudong International Airport', '机场'),
      row('上海虹桥国际机场', 'SHA · ZSSS · 本地机场目录未收录 · 仅名称与代码', '机场 · 仅检索', true)
    );
    const foot = el('p', undefined, 'palette-foot');
    foot.append(el('kbd', '↑'), el('kbd', '↓'), ' 选择　', el('kbd', 'Enter'), ' 打开　', el('kbd', 'Esc'), ' 关闭');
    palette.append(field, el('p', '找到 2 条结果。', 'palette-status'), list, foot);
    return palette;
  },
  'page-header': () => {
    const node = el('div', undefined, 'section-head');
    const copy = el('div');
    copy.append(el('p', '02 / LOGBOOK', 'eyebrow'), el('h3', '飞行档案'));
    const add = button('记录飞行', 'button');
    add.prepend(icon('plus', 'glyph-lead'));
    node.append(copy, add);
    return node;
  },
  'button-primary': () => button('保存飞行', ''),
  'button-secondary': () => button('取消'),
  badge: () => el('span', '大圆估算', 'badge'),
  eyebrow: () => el('p', '01 / ATLAS', 'eyebrow'),
  metric: () => {
    const node = el('div', undefined, 'metric');
    node.append(el('span', '飞行次数'), el('strong', '128'));
    return node;
  },
  panel: () => {
    const node = el('div', undefined, 'panel');
    node.append(el('h3', '面板标题'), el('p', '面板承载一段独立内容，标题使用真实标题元素。', 'muted'));
    return node;
  },
  'hero-card': () => {
    const node = el('div', undefined, 'hero-card');
    node.append(el('p', 'NEXT ACTION', 'eyebrow'), el('h3', '记录下一次飞行'), el('p', '从最近的一段航程开始，或导入已有档案。'), button('记录飞行', ''));
    return node;
  },
  'onboarding-step': () => {
    const node = el('div', undefined, 'journey-step');
    node.append(el('span', '1', 'step-mark'), el('h3', '建立档案'), el('p', '先记录一段真实飞行。', 'muted'), link('前往档案', '#/ledger', undefined, 'arrow-right'));
    return node;
  },
  filters: () => {
    const node = el('div', undefined, 'filters');
    node.append(field('年份', select([['', '全部'], ['2025', '2025']])), field('航司', select([['', '全部'], ['MU', 'MU']])), field('视角', select([['world', '世界'], ['asia', '东亚']])));
    return node;
  },
  'text-input': () => field('出发机场', Object.assign(el('input'), { placeholder: 'PVG', maxLength: 3 })),
  select: () => field('状态', select([['flown', '已飞'], ['scheduled', '计划']])),
  textarea: () => field('私人备注', Object.assign(el('textarea'), { rows: 2, placeholder: '仅保存在本地' })),
  checkbox: () => {
    const label = el('label');
    const input = el('input');
    input.type = 'checkbox';
    input.checked = true;
    label.append(input, el('span', '已飞（实线）'));
    return label;
  },
  'status-flown': () => status('flown', '已飞'),
  'status-scheduled': () => status('scheduled', '计划'),
  'status-cancelled': () => status('cancelled', '取消'),
  'status-diverted': () => status('diverted', '备降'),
  'status-unknown': () => status('unknown', '待确认'),
  'record-row': () => {
    const node = el('div', undefined, 'record');
    const copy = el('div');
    copy.append(el('strong', 'PVG → SFO'), el('br'), el('small', '2025-01-01 · '), status('flown', '已飞'), el('small', ' · MU589 · B789'));
    const tools = el('div');
    tools.append(button('编辑'), button('删除'));
    node.append(copy, tools);
    return node;
  },
  'boarding-pass': () => {
    const node = el('div', undefined, 'record journey-record');
    const time = el('time', '2025-01-01', 'journey-date');
    time.dateTime = '2025-01-01';
    const body = el('div', undefined, 'journey-body');
    const route = el('strong', undefined, 'journey-route');
    const arrow = el('span', undefined, 'journey-arrow');
    arrow.append(icon('plane', 'glyph-em'));
    route.append(el('b', 'PVG'), arrow, el('b', 'SFO'));
    body.append(route, status('flown', '已飞'), el('small', 'MU589 · MU · B789', 'journey-meta'));
    const actions = el('div', undefined, 'journey-actions');
    actions.append(button('编辑'), button('分享卡'), button('删除'));
    const details = el('details', undefined, 'journey-details');
    const list = el('dl', undefined, 'journey-fields');
    for (const [term, value] of [['航班', 'MU589'], ['机型', 'B789'], ['来源', '手动记录']]) list.append(el('dt', term), el('dd', value));
    details.append(el('summary', '详情'), list);
    node.append(time, body, actions, details);
    const passes = el('ol', undefined, 'journey-list');
    passes.append(node);
    return passes;
  },
  'mission-card': () => {
    const node = el('div', undefined, 'mission');
    const copy = el('div');
    copy.append(el('strong', '去过 30 座机场'), el('p', '已达成 12 / 30', 'muted'));
    const progress = el('progress');
    progress.value = 12;
    progress.max = 30;
    copy.append(progress, el('small', '上次运行 2026-12-10', 'muted'));
    node.append(copy, button('运行'));
    return node;
  },
  progress: () => {
    const label = el('label', '任务进度 2 / 4');
    const progress = el('progress');
    progress.value = 2;
    progress.max = 4;
    label.append(progress);
    return label;
  },
  'entity-card': () => {
    const node = el('div', undefined, 'entity-card');
    node.append(link('Boeing 787-9', '#/detail/aircraft/B789'), el('small', '已飞 · 3 次'), el('p', '宽体双通道，远程航线常见。', 'muted'));
    return node;
  },
  'collection-tile': () => {
    const node = el('div', undefined, 'collection');
    node.append(el('b', '12'), el('span', '航空公司'), el('small', '27 家在役', 'muted'));
    return node;
  },
  table: () => {
    const scroll = el('div', undefined, 'table-scroll');
    const table = el('table');
    table.append(el('caption', '当前筛选下的航线'));
    const head = el('tr');
    for (const text of ['航线', '状态', '次数']) {
      const th = el('th', text);
      th.scope = 'col';
      head.append(th);
    }
    const thead = el('thead');
    thead.append(head);
    const body = el('tbody');
    for (const [route, state, label, count] of [['PVG → SFO', 'flown', '已飞', '3'], ['PVG → HND', 'scheduled', '计划', '1']]) {
      const row = el('tr');
      row.append(el('td', route), el('td'), el('td', count));
      row.children[1].append(status(state, label));
      body.append(row);
    }
    table.append(thead, body);
    scroll.append(table);
    return scroll;
  },
  'coverage-cell': () => {
    const cell = el('td');
    cell.dataset.status = 'covered';
    cell.append(el('strong', '可用 · covered'), el('small', 'ourairports · 2026.12.10 · 9,054 行'));
    return cell;
  },
  'evidence-item': () => {
    const node = el('div', undefined, 'evidence-item');
    node.append(el('strong', '航空公司公告'), el('p', '来源为用户提供，尚未自动核验。'), link('查看来源', 'https://example.org/', undefined, 'arrow-up-right'));
    return node;
  },
  'empty-state': () => {
    const node = el('div', undefined, 'empty-state');
    node.append(el('p', '还没有飞行记录。档案里只有你记录过的航段。'), button('记录第一段飞行', ''));
    return node;
  },
  'import-panel': () => {
    const node = el('div', undefined, 'import-panel');
    node.append(el('h3', '导入预览'), el('p', '检测到 aerion-v2 · 共 1 行', 'muted'));
    const details = el('details');
    details.append(el('summary', '调整列映射'), el('p', '日期 → Day · 出发 → Departure', 'muted'));
    node.append(details, button('应用导入', ''), button('取消'));
    return node;
  },
  'map-legend': () => {
    const legend = el('fieldset', undefined, 'layers');
    legend.append(el('legend', '图层：线型与标签同时表达状态'));
    for (const text of ['已飞（实线）', '计划（虚线）', '取消 / 历史（点线）']) {
      const label = el('label');
      const input = el('input');
      input.type = 'checkbox';
      input.checked = true;
      label.append(input, el('span', text));
      legend.append(label);
    }
    return legend;
  },
  pagination: () => {
    const node = el('div', undefined, 'tools');
    node.append(button('上一页'), el('span', '1 / 3 页 · 42 条'), button('下一页'));
    return node;
  },
  footer: () => el('footer', 'AERION / 私人航空档案 · 无实时航班监控'),
  'hangar-plate': () => {
    const node = el('div', undefined, 'hangar-plate');
    node.append(el('p', '实体库', 'eyebrow'), el('p', '机型 47 · 航司 135 · 机场 9054', 'plate-value'), el('p', '证据包 · 版本 2026.12.1', 'muted'));
    return node;
  },
  'denominator-switch': () => {
    const node = el('fieldset', undefined, 'denominator');
    node.append(el('legend', '完成度统计范围'));
    for (const [value, label, note, checked] of [['core', '精选核心', '随应用发布的手工目录，离线可用', true], ['pack', '证据包', '固定观测窗口内被观测到的实体，范围与偏差见下', false]]) {
      const row = el('label');
      const input = el('input');
      input.type = 'radio';
      input.name = 'gallery-registry-source';
      input.value = value;
      input.checked = checked;
      row.append(input, el('span', label), el('small', note));
      node.append(row);
    }
    return node;
  },
  'filter-chip': () => {
    const node = el('div', undefined, 'hall-filters');
    for (const [value, label, pressed] of [['all', '全部', true], ['flown', '已飞', false], ['missing', '未飞', false]]) {
      const chip = el('button', label, 'chip');
      chip.type = 'button';
      chip.dataset.filter = value;
      chip.setAttribute('aria-pressed', String(pressed));
      node.append(chip);
    }
    return node;
  },
  exhibit: () => {
    const node = el('article', undefined, 'exhibit');
    node.dataset.state = 'flown';
    const plate = el('div', undefined, 'exhibit-plate');
    plate.dataset.asset = 'pending';
    const mark = el('span', 'A359', 'plate-mark');
    mark.setAttribute('aria-hidden', 'true');
    plate.append(mark, el('span', '素材待补', 'plate-note'));
    const code = el('p', undefined, 'exhibit-code');
    code.append(link('A359', '#/detail/aircraft/A359'));
    node.append(plate, code, el('p', 'A350-900', 'exhibit-name'), el('p', 'Airbus · A350 · 宽体 · 2 发', 'exhibit-meta'), el('p', '已飞 3 次 · 首次 2025-01-01', 'exhibit-state'), el('span', '已飞', 'state state-flown'));
    return node;
  },
  'mark-wall': () => {
    const node = el('div', undefined, 'mark-wall');
    for (const [code, name, flown] of [['MU', 'China Eastern Airlines', true], ['CX', 'Cathay Pacific', false], ['SQ', 'Singapore Airlines', false]]) {
      const tile = el('article', undefined, 'mark-tile');
      const plate = link('', '#/gallery', 'mark-plate');
      plate.setAttribute('aria-label', code + ' · ' + name);
      const mark = el('span', code, 'plate-mark');
      mark.setAttribute('aria-hidden', 'true');
      plate.append(mark);
      const meta = el('p', undefined, 'mark-meta');
      meta.append(el('span', code, 'mark-code'), el('span', name, 'mark-name'));
      tile.append(plate, meta);
      if (flown) tile.append(el('span', '已飞', 'state state-flown'));
      node.append(tile);
    }
    return node;
  },
  'state-flown': () => el('span', '已飞', 'state state-flown'),
  'state-pending': () => el('span', '待确认', 'state state-pending'),
  'state-missing': () => el('span', '未飞', 'state state-missing'),
  'state-excluded': () => el('span', '不计入', 'state state-excluded'),
  'state-unknown': () => el('span', '未归类', 'state state-unknown'),
  'folded-list': () => {
    const node = el('details', undefined, 'hall-more');
    node.append(el('summary', '未飞 131 家航司'), el('p', '展开后显示机库范围内尚未记录的条目。', 'muted'));
    return node;
  },
  sheet: () => {
    const node = el('section', undefined, 'sheet-block');
    const head = el('div', undefined, 'section-head');
    const title = el('div');
    title.append(el('p', '04 / HANGAR', 'kicker'), el('h3', '机库'));
    head.append(title, el('span', '精选核心', 'badge'));
    node.append(head, el('p', '正文落在纸上：标题、说明与数据在同一张纸内，纸与纸之间靠地面区分，不靠阴影叠放。', 'muted'));
    return node;
  },
  'stat-bar': () => {
    const node = el('div', undefined, 'metrics');
    node.setAttribute('aria-label', '飞行统计');
    for (const [label, value] of [['飞行', '128'], ['机场', '34'], ['估算 KM', '182,400']]) {
      const cell = el('div', undefined, 'metric');
      cell.append(el('span', label), el('strong', value));
      node.append(cell);
    }
    return node;
  },
  'room-index': () => {
    const node = el('div', undefined, 'room-index');
    node.setAttribute('role', 'group');
    node.setAttribute('aria-label', '跳到展厅');
    node.append(el('span', '展厅', 'room-index-label'));
    for (const [no, label] of [['01', '机型机库'], ['02', '航司机库'], ['03', '机场机库']]) {
      const chip = el('button', undefined, 'chip');
      chip.type = 'button';
      chip.dataset.room = 'gallery-room-' + no;
      chip.append(el('b', no), label);
      node.append(chip);
    }
    return node;
  },
  'room-header': () => {
    const node = el('header', undefined, 'hall-head');
    const title = el('div', undefined, 'hall-title');
    title.append(el('p', 'Room 01 · Aircraft', 'kicker'), el('h3', '机型机库'));
    const filters = el('div', undefined, 'hall-filters');
    filters.setAttribute('role', 'group');
    filters.setAttribute('aria-label', '按收藏状态筛选机型');
    for (const [value, label, pressed] of [['all', '全部', true], ['flown', '已飞', false], ['missing', '未飞', false]]) {
      const chip = el('button', label, 'chip');
      chip.type = 'button';
      chip.dataset.filter = value;
      chip.setAttribute('aria-pressed', String(pressed));
      filters.append(chip);
    }
    const tools = el('div', undefined, 'hall-tools');
    tools.append(filters);
    node.append(title, el('p', '已飞 3 · 待确认 1 · 未飞 26 · 不计入 4', 'hall-meta'), tools);
    return node;
  },
  'state-legend': () => {
    const node = el('ul', undefined, 'state-legend');
    for (const [state, label, hint] of [['flown', '已飞', '已确认航段解锁'], ['pending', '待确认', '航段待确认，确认后解锁'], ['unknown', '未归类', '分类未覆盖']]) {
      const item = el('li');
      item.append(el('span', label, 'state state-' + state), el('small', hint));
      node.append(item);
    }
    return node;
  },
  'hangar-strip': () => {
    const node = el('div', undefined, 'hangar-strip');
    for (const [eyebrow, value, note] of [
      ['实体库', '机型 34 · 航司 26 · 机场 9054', '精选核心 · 版本 2026.12.1'],
      ['我的收藏', '机型 3 / 30 · 航司 4 / 26', '只统计已确认航段；待确认航段不解锁'],
      ['图片覆盖', '38 / 60', '素材包已载入 · 其余条目待补'],
    ]) {
      const plate = el('div', undefined, 'hangar-plate');
      plate.append(el('p', eyebrow, 'eyebrow'), el('p', value, 'plate-value'), el('p', note, 'muted'));
      node.append(plate);
    }
    return node;
  },
  cover: () => {
    const node = el('div', undefined, 'cover');
    const map = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    map.setAttribute('class', 'cover-map');
    map.setAttribute('viewBox', '0 0 1000 500');
    map.setAttribute('preserveAspectRatio', 'xMidYMid slice');
    map.setAttribute('role', 'img');
    map.setAttribute('aria-label', '我的航线总览地图');
    const block = el('div', undefined, 'titleblock');
    block.append(el('p', 'A logbook with a horizon', 'kicker'), el('h3', '我的航空图鉴'), el('p', '未确认的，就让它保持未确认。', 'titleblock-deck'));
    const coords = el('div', undefined, 'cover-coords');
    coords.setAttribute('aria-hidden', 'true');
    coords.append(el('span', '31.23° N'), el('span', '121.47° E'));
    node.append(map, block, coords);
    return node;
  },
  'agent-panel': () => {
    const node = el('div');
    const bar = el('div', undefined, 'agent-tabs');
    bar.setAttribute('role', 'tablist');
    bar.setAttribute('aria-label', '研究结果视图');
    const stamp = ++unique;
    const panelId = `gallery-agent-panel-${stamp}`;
    const tabs = [];
    for (const [key, label, selected] of [['plan', '计划', false], ['candidates', '候选', true]]) {
      const tab = el('button', label, selected ? '' : 'secondary');
      tab.type = 'button';
      tab.id = `gallery-agent-tab-${key}-${stamp}`;
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-selected', String(selected));
      tab.setAttribute('aria-controls', panelId);
      tabs.push(tab);
      bar.append(tab);
    }
    const panel = el('section', undefined, 'agent-panel');
    panel.id = panelId;
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', tabs[1].id);
    panel.append(el('h3', '研究简报'));
    const facts = el('dl', undefined, 'agent-facts');
    for (const [term, value] of [['出发地', 'PVG / SHA'], ['距离上限', '5000 km'], ['目标机型', 'B78X 或 787-10']]) facts.append(el('dt', term), el('dd', value));
    panel.append(facts, el('h4', '计划步骤'));
    const steps = el('ol');
    for (const text of ['airports.nearby — 列出半径内的机场', 'observations.routes — 匹配已存观测']) steps.append(el('li', text));
    panel.append(steps);
    const body = el('div', undefined, 'agent-body');
    body.append(panel);
    node.append(bar, body);
    return node;
  },
  'agent-error': () => {
    const node = el('div', undefined, 'agent-error');
    node.setAttribute('role', 'alert');
    node.append(el('h3', '结果契约校验失败'), el('p', '这次运行的结果不符合 AgentResult v1，已整体拒绝渲染，避免展示半截错误信息。', 'muted'));
    const list = el('ul');
    for (const text of ['candidates[0].verdict.verdict: 缺少必填字段']) list.append(el('li', text));
    node.append(list);
    return node;
  },
  'observed-block': () => {
    const node = el('section', undefined, 'observed-block');
    node.append(el('h3', '机场情报 · 承运人与对端'));
    const scroll = el('div', undefined, 'table-scroll');
    const table = el('table');
    const head = el('tr');
    for (const text of ['承运人', '航段', '观测月份', '执行班次']) {
      const th = el('th', text);
      th.scope = 'col';
      head.append(th);
    }
    const thead = el('thead');
    thead.append(head);
    const body = el('tbody');
    for (const cells of [['MU', 'PVG → SFO', '2026-09', '31'], ['UA', 'SFO → PVG', '2026-09', '28']]) {
      const row = el('tr');
      for (const text of cells) row.append(el('td', text));
      body.append(row);
    }
    table.append(thead, body);
    scroll.append(table);
    node.append(scroll, el('p', '历史报告，不是个人档案；未识别机型保持原始代码语义。', 'muted'));
    return node;
  },
  'coverage-meter': () => {
    const node = el('div', undefined, 'coverage-row');
    const head = el('div', undefined, 'coverage-head');
    head.append(el('strong', '航空公司'), el('small', '4 / 26'));
    const meter = el('div', undefined, 'coverage-meter');
    meter.setAttribute('aria-hidden', 'true');
    const seen = el('span', undefined, 'coverage-meter-covered');
    seen.style.width = '15%';
    meter.append(seen);
    node.append(head, meter, el('p', '15% 的分类已飞过', 'muted'));
    return node;
  },
  'registry-detail': () => {
    const node = el('div', undefined, 'registry-detail');
    node.append(el('p', '当前机库范围是随应用发布的精选核心。', 'muted'));
    node.append(el('h3', '机型范围'), el('p', '在役民用客机型号（按 ICAO 代码去重）与在营定期客运航司。', 'muted'));
    node.append(el('h3', '排除规则'));
    const list = el('ul');
    for (const text of ['已退役或仅货运 / 军用的机型不进入完成度统计范围，单独标记为「不计入」', '航司目录只覆盖在营定期客运航司，不声称全球完整']) list.append(el('li', text));
    node.append(list);
    return node;
  },
  'family-card': () => {
    const node = el('article', undefined, 'family-card');
    node.append(el('p', 'Airbus', 'eyebrow'), el('h3', 'A320', 'family-name'));
    const count = el('p', undefined, 'family-count');
    count.append(el('b', '2'), el('span', ' / 4'), el('span', ' 已飞 / 计入'));
    const meter = el('div', undefined, 'coverage-meter');
    meter.setAttribute('aria-hidden', 'true');
    const covered = el('span', undefined, 'coverage-meter-covered');
    covered.style.width = '50%';
    meter.append(covered);
    const list = el('ul', undefined, 'family-variants');
    for (const [code, state, label] of [['A320', 'flown', '已飞'], ['A321', 'flown', '已飞'], ['A319', 'missing', '未飞'], ['A318', 'excluded', '不计入']]) {
      const item = el('li', undefined, 'family-variant');
      item.dataset.state = state;
      const anchor = link(code, '#/gallery');
      anchor.setAttribute('aria-label', code);
      item.append(anchor, el('span', label, 'state state-' + state));
      list.append(item);
    }
    node.append(count, meter, list);
    return node;
  },
  'context-bar': () => {
    const node = el('div', undefined, 'workspace-context');
    node.dataset.state = 'static';
    node.setAttribute('aria-label', '工作区状态');
    const status = el('p', undefined, 'context-status');
    status.setAttribute('role', 'status');
    status.append(el('span', '静态档案', 'context-mode'), el('span', '无服务端观测数据'), el('span', '研究、覆盖与时间判定需要本地工作区服务'));
    node.append(status, button('刷新状态'), link('数据覆盖', '#/gallery', undefined, 'arrow-right'));
    return node;
  },
  'wish-card': () => {
    const node = el('article', undefined, 'wish-card');
    node.dataset.state = 'open';
    const line = el('p', undefined, 'wish-state');
    line.append(el('span', '未达成', 'state state-missing'), ' 档案里还没有相关航段');
    const tools = el('div', undefined, 'tools');
    tools.append(button('交给 Agent 研究'), button('删除'));
    node.append(el('p', '机型 · B78X', 'eyebrow'), el('h3', '787-10'), line, el('p', '想飞一次 787-10 的洲际直飞。', 'muted'), tools);
    return node;
  },
  'gap-strip': () => {
    const node = el('div', undefined, 'gap-strip');
    node.append(el('p', '缺口 · 交给探索 Agent', 'eyebrow'));
    const list = el('ul', undefined, 'gap-list');
    for (const [kind, code, name, meta, state, label] of [['机型', 'B78X', '787-10', 'Boeing · 787', 'missing', '未飞'], ['航司', 'CX', 'Cathay Pacific', '中国香港', 'pending', '待确认']]) {
      const item = el('li');
      const head = el('p', undefined, 'gap-head');
      head.append(el('span', kind + ' · ' + code, 'gap-code'), el('span', label, 'state state-' + state));
      const tools = el('span', undefined, 'gap-tools');
      tools.append(button('交给 Agent 研究'), button('加入心愿单'));
      item.append(head, el('p', name, 'gap-name'), el('p', meta, 'gap-meta'), tools);
      list.append(item);
    }
    node.append(list, el('p', '缺口只说明档案里没有记录。', 'muted'));
    return node;
  },
  'agent-phases': () => {
    const node = el('section', undefined, 'agent-phases');
    node.append(el('h3', '研究阶段'));
    const list = el('ol', undefined, 'phase-list');
    for (const [label, state, text, detail] of [
      ['计划', 'done', '已执行', 'mission.plan · 计划已编译'],
      ['覆盖', 'done', '已执行', 'coverage.read · 4 项能力'],
      ['观测取证', 'planned', '已计划', '计划里有这一步，这次运行没有留下结果'],
      ['排序与核验', 'skipped', '未计划', '这次计划没有这一步'],
    ]) {
      const item = el('li');
      item.dataset.state = state;
      item.append(el('span', label, 'phase-name'), el('span', text, 'status phase-state'), el('span', detail, 'muted'));
      list.append(item);
    }
    node.append(list);
    return node;
  }
};

export const COMPONENT_IDS = Object.freeze(Object.keys(RENDERERS));

function skeleton() {
  const node = el('span', undefined, 'skeleton');
  node.setAttribute('aria-hidden', 'true');
  return node;
}

function stateView(component, state) {
  const sample = RENDERERS[component.id]();
  if (state === 'loading') {
    const holder = el('div', undefined, 'is-loading');
    holder.setAttribute('aria-busy', 'true');
    holder.append(skeleton(), sample);
    return holder;
  }
  if (state === 'empty') {
    const node = el('p', component.empty || '暂无内容', 'empty-state');
    return node;
  }
  if (state === 'error') {
    const holder = el('div', undefined, 'state-error');
    holder.setAttribute('role', 'alert');
    holder.append(el('strong', '加载失败'), el('p', '失败不会被当成空数据；请重试。'), button('重试'));
    return holder;
  }
  return sample;
}

function componentCard(component) {
  const card = el('article', undefined, 'gallery-card');
  card.id = `component-${component.id}`;
  card.dataset.component = component.id;
  // Layout components are wider than a state cell: they get the whole row.
  if (component.wide) card.dataset.wide = 'true';
  const head = el('header');
  head.append(el('p', 'COMPONENT', 'eyebrow'), el('h2', component.name), el('code', component.id));
  const contract = el('dl', undefined, 'contract');
  for (const [term, value] of [['Props', component.props], ['Variants', component.variants.join(' · ')], ['A11y', component.a11y]]) {
    contract.append(el('dt', term), el('dd', value));
  }
  const grid = el('div', undefined, 'gallery-states');
  for (const [state, label] of [['default', '默认'], ['loading', '加载'], ['empty', '空'], ['error', '错误']]) {
    const cell = el('div', undefined, 'gallery-state');
    const preview = el('div', undefined, 'state-preview');
    preview.dataset.state = state;
    preview.append(stateView(component, state));
    cell.append(el('p', label, 'state-label'), preview);
    grid.append(cell);
  }
  card.append(head, contract, grid);
  return card;
}

function tokenSwatches(tokens) {
  const root = $('token-swatches');
  const groups = [
    ['界面色', tokens.color, tokens.colorDark],
    ['状态色', Object.fromEntries(Object.entries(tokens.status).map(([state, def]) => [`status-${state}`, def.fg])), Object.fromEntries(Object.entries(tokens.statusDark).map(([state, def]) => [`status-${state}`, def.fg]))],
    ['地图色', tokens.map, tokens.mapDark],
    ['数据可视化', tokens.viz, tokens.vizDark]
  ];
  for (const [title, light, dark] of groups) {
    const section = el('section', undefined, 'token-group');
    section.append(el('h3', title));
    const row = el('div', undefined, 'swatches');
    for (const [name, value] of Object.entries(light)) {
      const swatch = el('div', undefined, 'swatch');
      const chip = el('span', undefined, 'swatch-chip');
      chip.style.background = value;
      chip.style.color = dark[name] || value;
      swatch.append(chip, el('code', name), el('small', value));
      row.append(swatch);
    }
    section.append(row);
    root.append(section);
  }
}

function tokenVar(path, suffix = '') {
  return `--${path.replaceAll('.', '-')}${suffix}`;
}

function languagePanel(language) {
  const root = $('language-grid');
  if (!root) return;
  const principles = el('div', undefined, 'language-principles');
  for (const item of language.principles) {
    const card = el('article', undefined, 'language-card');
    card.append(el('strong', item.title), el('p', item.rule, 'muted'));
    principles.append(card);
  }
  root.append(el('h3', '原则'), principles);

  const states = el('div', undefined, 'language-states');
  for (const item of language.states) {
    const row = el('article', undefined, 'language-state');
    const badge = el('span', item.label, `status status-${item.id}`);
    badge.dataset.pattern = item.pattern;
    row.append(badge, el('code', item.token), el('p', item.meaning, 'muted'));
    states.append(row);
  }
  root.append(el('h3', '个人航班状态'), states);

  const semantics = el('div', undefined, 'language-states');
  for (const item of language.semantics) {
    const row = el('article', undefined, 'language-state');
    row.append(el('span', item.label, `status semantics-${item.id}`), el('code', item.id), el('p', item.meaning, 'muted'));
    semantics.append(row);
  }
  root.append(el('h3', '数据语义'), semantics);

  const type = el('div', undefined, 'language-type');
  for (const item of language.typography) {
    const row = el('div', undefined, 'language-type-row');
    const sample = el('span', 'Aa 128', 'language-type-sample');
    sample.style.fontSize = `var(${tokenVar(item.token, '-size')})`;
    sample.style.lineHeight = `var(${tokenVar(item.token, '-line')})`;
    row.append(el('code', item.role), sample, el('p', item.use, 'muted'));
    type.append(row);
  }
  root.append(el('h3', '字体角色'), type);

  const scales = el('div', undefined, 'language-scales');
  const scale = (title, tokens, render) => {
    const block = el('div');
    block.append(el('h4', title));
    for (const path of tokens) block.append(render(path));
    scales.append(block);
  };
  scale('间距', language.spacing.tokens, path => {
    const row = el('div', undefined, 'language-scale-row');
    const bar = el('span', undefined, 'language-space');
    bar.style.width = `var(${tokenVar(path)})`;
    row.append(el('code', path), bar);
    return row;
  });
  scale('圆角', language.radius.tokens, path => {
    const row = el('div', undefined, 'language-scale-row');
    const chip = el('span', 'Aa', 'language-radius');
    chip.style.borderRadius = `var(${tokenVar(path)})`;
    row.append(el('code', path), chip);
    return row;
  });
  scale('高程', language.elevation.tokens, path => {
    const row = el('div', undefined, 'language-scale-row');
    const chip = el('span', 'Aa', 'language-elevation');
    chip.style.boxShadow = `var(${tokenVar(path)})`;
    row.append(el('code', path), chip);
    return row;
  });
  root.append(el('h3', '尺度'), scales);

  const rules = el('ul', undefined, 'language-rules');
  for (const rule of language.rules) rules.append(el('li', rule));
  root.append(el('h3', '硬性规则'), rules);
}

async function init() {
  const [tokens, contract, language] = await Promise.all([
    fetch('design/tokens.json').then(response => response.json()),
    fetch('design/components.json').then(response => response.json()),
    fetch('design/language.json').then(response => response.json())
  ]);
  tokenSwatches(tokens);
  languagePanel(language);
  const grid = $('gallery-grid');
  grid.replaceChildren(...contract.components.map(componentCard));
  $('gallery-count').textContent = `${contract.components.length} 个组件 · ${tokens.version} · 每个组件渲染默认、加载、空和错误四种状态。`;
  const missing = contract.components.filter(component => !RENDERERS[component.id]);
  if (missing.length) throw new Error(`Gallery is missing renderers for: ${missing.map(item => item.id).join(', ')}`);
}

if (typeof document !== 'undefined') {
  init().catch(error => {
    const status = $('gallery-count');
    if (status) status.textContent = `画廊加载失败：${error.message}`;
  });
}
