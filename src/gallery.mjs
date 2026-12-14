const $ = id => document.getElementById(id);
let unique = 0;
const el = (tag, text, cls) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  return node;
};
const link = (text, href, cls) => {
  const node = el('a', text, cls);
  node.href = href;
  return node;
};
const button = (text, cls = 'secondary') => {
  const node = el('button', text, cls);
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
    const node = el('a', '✳ AERION ', 'brand');
    node.href = '#/overview';
    node.append(el('small', 'STUDIO'));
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
    actions.append(button('主题：跟随系统', 'secondary theme-toggle'), button('载入示例', 'ghost-button'));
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
    node.append(copy, button('＋ 记录飞行', 'button'));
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
    node.append(el('span', '1', 'step-mark'), el('h3', '建立档案'), el('p', '先记录一段真实飞行。', 'muted'), link('前往档案 →', '#/ledger'));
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
    node.append(el('strong', '航空公司公告'), el('p', '来源为用户提供，尚未自动核验。'), link('查看来源 ↗', 'https://example.org/'));
    return node;
  },
  'empty-state': () => {
    const node = el('div', undefined, 'empty-state');
    node.append(el('p', '还没有飞行记录。添加一段航程，或载入示例。'), button('记录飞行', ''));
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
    node.append(el('legend', '完成度分母'));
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
  'state-excluded': () => el('span', '不在分母', 'state state-excluded'),
  'state-unknown': () => el('span', '未归类', 'state state-unknown'),
  'folded-list': () => {
    const node = el('details', undefined, 'hall-more');
    node.append(el('summary', '未飞 131 家航司'), el('p', '展开后显示当前分母中尚未记录的条目。', 'muted'));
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
