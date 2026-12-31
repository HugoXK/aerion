

export function mountRoutePlanner({ request, airports, airportNames, locale, canResearch, hasWish, saveWish }) {
  const say = (zh, en) => locale === 'en' ? en : zh;
  function node(tag, value, cls) {
    const item = document.createElement(tag);
    if (value) item.textContent = value;
    if (cls) item.className = cls;
    return item;
  }
  function button(text, click) {
    const item = node('button', text);
    item.type = 'button';
    item.onclick = click;
    return item;
  }
  const root = node('details', '', 'panel route-discovery');
  const form = node('form', '', 'plan-review');
  const fields = node('div', '', 'plan-fields');
  const feedback = node('p', '', 'plan-feedback');
  feedback.setAttribute('role', 'status');
  const results = node('div', '', 'route-options');
  const compare = node('section');
  const actions = node('div', '', 'plan-actions');
  const submit = node('button', say('查找路线', 'Find routes'), 'primary');
  submit.type = 'submit';
  submit.disabled = true;
  root.append(node('summary', say('规划路线与比较中转', 'Plan routes and compare connections'), 'plan-heading'), form);
  form.append(node('p', say('参考美国国际航线月报。选择一个历史月份，探索直飞和中转路线。请向航司确认出行当天的班次和票价。',
    'Explore past US international routes by month. Check travel dates and fares with the airline.'), 'plan-hint'), fields);
  function field(name, title, tag = 'input') {
    const label = node('label', title, 'plan-field');
    const input = node(tag);
    input.name = name;
    // Keep focus and the text selection when the suggestion module arrives.
    if (name === 'origin' || name === 'destination') {
      const host = node('span', '', 'entity-combobox');
      host.append(input);
      label.append(host);
    } else label.append(input);
    fields.append(label);
    return input;
  }
  const origin = field('origin', say('出发机场', 'Origin airport'));
  const useMemory = node('input');
  useMemory.type = 'checkbox';
  useMemory.checked = true;
  useMemory.name = 'useMemory';
  const preference = node('label');
  preference.append(useMemory, say(' 使用已保存的出行偏好', ' Use saved travel preferences'));
  origin.placeholder = say('可留空使用常用机场', 'Leave blank for home airport');
  const destination = field('destination', say('目的机场（可选）', 'Destination airport (optional)'));
  destination.placeholder = say('不限目的地', 'Anywhere');
  let index;
  const widgets = [];
  async function attachSearch() {
    const [search, suggestions] = await Promise.all([
      import('../shell/entity-combobox.mjs'), import('../domain/suggestions.mjs'),
    ]).catch(() => []);
    if (!suggestions) return;
    const { airportSuggestionRows, airportAliasMap } = suggestions;
    if (disposed || !search || widgets.length) return;
    for (const input of [origin, destination]) {
      const widget = search.attachEntityCombobox(input, {
        getIndex: () => index ??= search.createSuggestionIndex(airportSuggestionRows(airports, airportAliasMap(airportNames))),
        limit: 8, label: say('匹配机场', 'Matching airports'),
      });
      widgets.push(widget);
      if (document.activeElement === input) widget.open();
    }
  }
  const month = field('month', say('参考月份', 'Reference month'), 'select');
  month.required = true;
  const stops = field('maxConnections', say('中转次数', 'Connections'), 'select');
  stops.add(new Option(say('仅直飞', 'Nonstop only'), '0'));
  stops.add(new Option(say('最多中转一次', 'Up to one stop'), '1'));
  const avoid = field('avoid', say('排除航司（可选）', 'Exclude airlines (optional)'));
  avoid.placeholder = say('航司代码，用逗号分隔', 'Airline codes, comma separated');
  avoid.maxLength = 80;
  const fresh = node('input');
  fresh.type = 'checkbox';
  fresh.name = 'newCarrier';
  const check = node('label');
  check.append(fresh, say(' 仅看含档案中未乘过航司的路线', ' Only routes with an airline new to my confirmed flights'));
  actions.append(submit, button(say('交换机场', 'Swap airports'), () => {
    [origin.value, destination.value] = [destination.value, origin.value];
    reset();
    origin.focus();
  }));
  form.append(check, preference, actions, feedback, compare, results);
  let disposed = false, loading = false, generation = 0;
  function reset() {
    generation++;
    feedback.replaceChildren();
    compare.replaceChildren();
    results.replaceChildren();
    submit.disabled = !month.value;
  }
  form.oninput = reset;
  async function loadMonths() {
    if (disposed || loading || month.value || !canResearch()) return;
    loading = true;
    feedback.textContent = say('正在读取可选月份…', 'Loading months…');
    try {
      const data = await request('observations/months');
      if (disposed || !canResearch()) return;
      const months = data.months.map(row => row.month).filter(m => /^\d{4}-(0[1-9]|1[0-2])$/.test(m));
      if (!months.length) throw Error('No months');
      for (const value of months.sort().reverse()) month.add(new Option(value, value));
      reset();
    } catch {
      if (!disposed) feedback.replaceChildren(button(say('月份加载失败，重试', 'Retry loading months'), loadMonths));
    } finally { loading = false; }
  }
  root.ontoggle = () => { if (root.open) { attachSearch(); loadMonths(); } };

  function display(plan, goal) {
    const choices = plan.candidates.filter(row => row.verdict !== 'ineligible');
    if (!choices.length) {
      feedback.textContent = say('本月记录中未找到符合条件的路线。试试其他月份或放宽筛选条件。',
        'No matching routes in the selected month. Try a different month or fewer filters.');
      return;
    }
    const picked = new Map();
    const toggles = new Map();
    const route = row => [row.origin, ...row.segments.map(s => s.destination)].join(' → ');
    function card(row, compact) {
      const item = node('article', '', 'route-choice');
      item.append(node('h3', route(row)));
      const name = airports.get(row.destination)?.[1];
      if (name) item.append(node('small', name));
      for (const s of row.segments) {
        const line = node('p');
        const carrier = node('a', s.carrier);
        carrier.href = '#/detail/airline/' + encodeURIComponent(s.carrier);
        line.append(carrier, ' · ' + s.origin + ' → ' + s.destination,
          node('small', (s.equipmentLabel || say('机型待确认', 'Aircraft unknown')) +
            say(' · 当月执行 ' + s.departuresPerformed + ' 班', ' · ' + s.departuresPerformed + ' flights that month')));
        item.append(line);
      }
      if (row.connections) item.append(node('small', say('请核对中转时间及行李直挂条件', 'Check transfer time and baggage rules')));
      if (!compact) {
        const toggle = button(say('加入比较', 'Compare'), () => {
          if (picked.has(row.id)) picked.delete(row.id);
          else if (picked.size < 3) picked.set(row.id, row);
          compare.replaceChildren();
          if (picked.size) {
            const grid = node('div', '', 'route-options');
            for (const selected of picked.values()) {
              const copy = card(selected, true);
              copy.append(button(say('移除', 'Remove'), () => toggles.get(selected.id).click()));
              grid.append(copy);
            }
            compare.append(node('h3', say('路线比较（最多 3 条）', 'Compare up to 3 routes')), grid);
          }
          for (const [id, control] of toggles) {
            control.disabled = picked.size === 3 && !picked.has(id);
            control.setAttribute('aria-pressed', String(picked.has(id)));
            control.textContent = picked.has(id) ? say('取消比较', 'Remove from comparison') : say('加入比较', 'Compare');
          }
        });
        toggle.setAttribute('aria-pressed', 'false');
        toggles.set(row.id, toggle);
        item.append(toggle);
        if (hasWish(row.destination)) {
          const saved = node('a', say('查看机场心愿', 'View airport wish'));
          saved.href = '#/favorites';
          item.append(saved);
        } else if (saveWish && airports.has(row.destination)) {
          const note = [route(row), row.carriers.join(' / '), goal.dateFrom.slice(0, 7)].join(' · ');
          item.append(button(say('收藏目的机场', 'Save destination'), () => {
            if (item.isConnected && !disposed && canResearch()) saveWish(row.destination, note);
          }));
        }
      }
      return item;
    }
    feedback.textContent = goal.dateFrom.slice(0, 7) + ' · ' + say('显示 ' + choices.length + ' 条路线，直飞优先',
      'Showing ' + choices.length + ' routes, nonstop first');
    const labels = { origin: say('出发机场', 'Origin'), cabin: say('舱位', 'Cabin'),
      budget: say('预算', 'Budget'), currency: say('币种', 'Currency'),
      preferredCarriers: say('偏好航司', 'Preferred airlines'), minConnectionMinutes: say('中转分钟数', 'Transfer minutes'),
      weights: say('排序偏好', 'Priorities') };
    for (const pref of plan.preferencesApplied || []) {
      for (const [key, value] of Object.entries(pref.fields)) {
        if (labels[key]) feedback.append(node('p', say('已参考', 'Applied') + ' · ' + labels[key] +
          (key === 'weights' ? '' : ' · ' + String(value))));
      }
    }
    for (const row of choices) results.append(card(row, false));
  }
  form.onsubmit = async event => {
    event.preventDefault();
    if (disposed || !canResearch() || submit.disabled) return;
    reset();
    const version = generation;
    const current = () => !disposed && version === generation && canResearch();
    const from = origin.value.trim().toUpperCase(), to = destination.value.trim().toUpperCase();
    if ((!from && !useMemory.checked) || (from && !airports.has(from)) || (to && (!airports.has(to) || from === to))) {
      feedback.textContent = say('请选择有效且不同的机场。', 'Choose valid, distinct airports.');
      return;
    }
    const excluded = avoid.value.toUpperCase().split(/[,，\s]+/).filter(Boolean);
    if (excluded.some(code => !/^[A-Z0-9]{2,3}$/.test(code))) {
      feedback.textContent = say('请填写两到三位航司代码。', 'Use two or three character airline codes.');
      return;
    }
    const [year, number] = month.value.split('-').map(Number);
    const goal = { discovery: true, origin: from, dateFrom: month.value + '-01',
      dateTo: new Date(Date.UTC(year, number, 0)).toISOString().slice(0, 10),
      maxConnections: Number(stops.value), newCarrier: fresh.checked, limit: 24 };
    goal.useMemory = useMemory.checked;
    if (!from) delete goal.origin;
    if (to) goal.destination = to;
    if (excluded.length) goal.avoidCarriers = excluded;
    submit.disabled = true;
    feedback.textContent = say('正在比较路线…', 'Comparing routes…');
    try {
      const plan = await request('plan', { goal });
      if (!current()) return;
      if (plan.format !== 'aerion-goal-plan-v1' || plan.pack.semantics !== 'observed' ||
          (from && plan.goal.origin !== from) || plan.goal.dateFrom !== goal.dateFrom ||
          (to && plan.goal.destination !== to)) throw Error('Unexpected plan');
      display(plan, goal);
    } catch {
      if (current()) {
        results.replaceChildren();
        feedback.textContent = !from ? say('请填写出发机场后重试。', 'Enter an origin airport and try again.') : say('暂时无法规划，请核对筛选条件后重试。', 'Could not plan. Check filters and try again.');
      }
    } finally { if (current()) submit.disabled = false; }
  };
  return { root, dispose() { disposed = true; for (const widget of widgets) widget.dispose(); } };
}
