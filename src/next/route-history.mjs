// A comparison is explicitly requested, never promoted into the trip shortlist.
export function mountRouteHistory({ request, airports, locale, canResearch, doc = document }) {
  const say = (zh, en) => locale === 'en' ? en : zh;
  const node = (tag, text = '', cls = '') => {
    const element = doc.createElement(tag);
    element.textContent = text;
    if (cls) element.className = cls;
    return element;
  };
  const root = node('details', '', 'panel');
  const title = node('summary', say('查询历史直飞记录', 'Compare direct flight history'), 'plan-heading');
  const form = node('form', '', 'plan-review');
  const fields = node('div', '', 'plan-fields');
  const status = node('p', '', 'plan-feedback');
  status.setAttribute('role', 'status');
  const results = node('div');
  results.className = 'plan-history-results';
  const controls = {};
  for (const [name, label, type] of [
    ['origin', say('出发机场代码', 'Origin IATA'), 'text'],
    ['destination', say('到达机场代码', 'Destination IATA'), 'text'],
    ['dateFrom', say('出发日期下限', 'Travel from'), 'date'],
    ['dateTo', say('出发日期上限', 'Travel through'), 'date'],
  ]) {
    const field = node('label', label, 'plan-field');
    const input = node('input');
    input.name = name;
    input.type = type;
    input.required = true;
    if (type === 'text') {
      input.maxLength = 3;
      input.autocapitalize = 'characters';
      input.placeholder = name === 'origin' ? 'PVG' : 'LAX';
    }
    controls[name] = input;
    field.append(input);
    fields.append(field);
  }
  const actions = node('div', '', 'plan-actions');
  const submit = node('button', say('查看历史记录', 'Check past flights'));
  submit.type = 'submit';
  actions.append(submit);
  form.append(node('p', say('对照美国国际航段月报。历史记录无法确认未来班次、机型或票价。',
    'US international monthly data. Past flights cannot confirm future schedules, aircraft or fares.'), 'plan-hint'),
    fields, actions, status, results);
  root.append(title, form);

  let generation = 0;
  let disposed = false;
  function clear() {
    generation++;
    submit.disabled = false;
    results.replaceChildren();
    status.textContent = '';
  }
  form.oninput = clear;
  form.onsubmit = async event => {
    event.preventDefault();
    if (disposed || submit.disabled || !canResearch()) return;
    clear();
    const id = generation;
    const current = () => !disposed && id === generation && canResearch();
    const goal = { historyOnly: true };
    for (const [name, input] of Object.entries(controls)) goal[name] = input.value.trim().toUpperCase();
    const { origin, destination, dateFrom, dateTo } = goal;
    if (!airports.has(origin) || !airports.has(destination) || origin === destination) {
      status.textContent = say('请填写两个不同的有效机场代码。', 'Enter two distinct, valid airport codes.');
      return;
    }
    if (dateTo < dateFrom || Date.parse(dateTo) - Date.parse(dateFrom) > 366 * 86400000) {
      status.textContent = say('结束日期应在开始日期之后或当天，间隔最多 366 天。',
        'Use an end date 0–366 days after the start.');
      return;
    }
    submit.disabled = true;
    status.textContent = say('正在核对观测月份…', 'Checking observation months…');
    try {
      const data = await request('plan', { goal });
      if (!current()) return;
      if (data.format !== 'aerion-direct-history-v1' || data.pack.source.semantics !== 'observed' ||
          !['origin', 'destination', 'dateFrom', 'dateTo'].every(key => data.goal[key] === goal[key])) {
        throw Error('Incompatible history response');
      }
      const { history, pack } = data;
      const months = pack.matchingMonths.join(', ') || say('无重叠月份', 'No overlap');
      results.append(node('p', origin + ' → ' + destination + ' · ' + dateFrom + ' – ' + dateTo),
        node('p', say('出行窗口内有数据的月份 · ', 'Dataset overlap · ') + months, 'plan-source'),
        node('p', pack.source.name + ' · ' + pack.source.version, 'plan-source'));
      if (history.segments.length === 0) {
        status.textContent = history.status === 'outside_us_scope'
          ? say('此航线两端均在美国以外。请查航司时刻表，无法据此判断是否有航班。',
            'Both airports are outside the US. Check airline timetables for this route.')
          : say('未找到此方向的直飞记录。请核对机场或查询航司。', 'No direct observations in this direction. Check airports or airline timetables.');
        return;
      }
      status.textContent = say('以下为整个数据集中的历史记录，请向航司核实出行日期的航班。',
        'Historical records across the dataset. Check travel dates with the airline.');
      const groups = new Map();
      for (const row of history.segments) {
        if (row.origin !== origin || row.destination !== destination || !(row.departuresPerformed > 0))
          throw Error('Unexpected segment');
        if (!groups.has(row.month)) {
          const section = node('details');
          section.append(node('summary', row.month));
          groups.set(row.month, section);
        }
        const group = groups.get(row.month);
        group.append(node('p', row.carrier + ' · ' + (row.aircraftType || say('机型未知', 'Unknown type')) +
          ' · ' + row.departuresPerformed + say(' 次执飞', ' departures')),
          node('p', row.evidenceRef, 'plan-source'));
      }
      groups.values().next().value.open = true;
      results.append(...groups.values());
      if (history.truncated) results.append(node('p', say('仅显示最近 200 条记录。', 'Showing the latest 200 records.')));
    } catch (error) {
      if (!current()) return;
      results.replaceChildren();
      status.textContent = error.status === 404
        ? say('请先在节点装载观测数据包。', 'Load the observation pack on this node first.')
        : say('无法读取历史数据，请检查节点版本和连接后重试。', 'Check the node version and connection, then retry.');
    } finally {
      if (current()) submit.disabled = false;
    }
  };
  return { root, dispose() { disposed = true; clear(); root.remove(); } };
}
