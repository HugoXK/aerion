import { activeAircraftRegistry, activeAirlineRegistry, loadRegistries, lifecycleFor } from '../domain/registry.mjs';
import { libraryEntity, libraryAddresses, libraryLabel, libraryState, loadLibrary } from '../domain/library.mjs';
import { assetFor } from '../domain/assets.mjs';
import { isConfirmed } from '../domain/semantics.mjs';
import { buildReport, REPORT_NOTE_LIMIT, REPORT_REASONS } from '../domain/report.mjs';
import { ensureAssets } from './airframe.mjs';

const httpUrl = (value) => {
  const text = String(value || '');
  const lower = text.toLowerCase();
  return lower.startsWith('http://') || lower.startsWith('https://') ? text : '';
};

const DESIGNATOR_STATE = {
  ambiguous: ['候选代号被多个机型共用', 'candidate designators are shared by more than one type'],
  unverified: ['候选代号未经产品目录核对', 'candidate designators are not verified against the catalogue'],
  none: ['库中没有它的代号', 'the library has no designator for it'],
};

const ART_REASON = {
  noPack: ['未加载素材包', 'the asset pack is not loaded'],
  missing: ['素材包中没有这个条目', 'the entry is not in the asset pack'],
  orientation: ['素材朝向为机头朝左，且未声明可镜像', 'the asset faces left and is not declared mirrorable'],
  invalid: ['素材条目缺少来源或许可声明', 'the asset entry lacks a source or licence'],
};

const REPORT_EN = {
  stale: ['Stale data', 'The entry was retired, renamed or no longer matches'],
  wrong: ['Wrong data', 'A code, name, manufacturer, family, seats or ownership is wrong'],
  missing: ['Missing entry', 'This entry should be in the library'],
  artwork: ['Wrong or missing artwork', 'The image is not this entry, or the image is missing'],
};

// A marketing code is not proof of who flew the aircraft. Keep both roles
// visible, count each leg once and never unlock a planned type.
export function exhibitHistory(kind, codes, flights) {
  const aircraft = activeAircraftRegistry();
  const operator = activeAirlineRegistry();
  const marketing = activeAirlineRegistry('marketing');
  const matches = (reg, code) => code && codes.some(c => reg.resolve(c) === reg.resolve(code));
  const rows = [];
  for (const f of flights) {
    const confirmed = isConfirmed(f);
    let role = '';
    if (kind === 'aircraft') {
      if (!matches(aircraft, f.aircraftActual || (!confirmed && f.aircraftPlanned))) continue;
    } else if (kind === 'airport') {
      if (!codes.includes(f.from) && !codes.includes(f.to)) continue;
    } else if (operator.pick(f).some(c => matches(operator, c))) {
      role = operator.assumed(f) ? 'assumed' : 'operator';
    } else if (marketing.pick(f).some(c => matches(marketing, c))) role = 'marketing';
    else continue;
    rows.push({ f, confirmed, role });
  }
  return rows.sort((a, b) => b.f.date.localeCompare(a.f.date));
}

// Identifiers a visitor can use to recognise the entity across sources.
// Library rows are addressed by their Wikidata id; registry rows keep their
// catalogue codes and any BTS/reporting codes. Shared codes never pretend to
// be an address for one row.
export function exhibitIdentifiers(kind, { id = '', entity = null, type = null, carrier = null, airport = null, say = (zh) => zh } = {}) {
  const rows = [];
  const seen = new Set();
  const push = (label, value) => {
    if (value === undefined || value === null) return;
    const text = String(value).trim();
    if (!text) return;
    const key = label + '\u0000' + text;
    if (seen.has(key)) return;
    seen.add(key);
    rows.push({ label, value: text });
  };
  const aliases = (row) => [...new Set([...(row?.aliases?.en || []), ...(row?.aliases?.zh || [])])];
  const libraryCodes = entity
    ? kind === 'aircraft'
      ? (entity.designator ? [entity.designator] : [])
      : [...(entity.iata || []), ...(entity.icao || [])]
    : [];
  if (entity) {
    push('Q-id', entity.id || id);
    if (kind === 'aircraft') {
      if (entity.designator) push(say('型号代码', 'Designator'), entity.designator);
      else {
        const why = DESIGNATOR_STATE[entity.designatorState] || DESIGNATOR_STATE.none;
        push(say('型号代码', 'Designator'), say('未发布：', 'Not published: ') + say(why[0], why[1]));
      }
      if (entity.designators?.length) push(say('候选型号代码', 'Candidate designators'), entity.designators.join(' · '));
      if (entity.makers?.length) push(say('制造商', 'Manufacturer'), entity.makers.join(' · '));
    } else if (kind === 'airline') {
      push('IATA', entity.iata?.length ? entity.iata.join(' · ') : say('无', 'None'));
      push('ICAO', entity.icao?.length ? entity.icao.join(' · ') : say('无', 'None'));
      if (entity.countries?.length) push(say('国家/地区', 'Countries'), entity.countries.map(c => c.label).join(' · '));
      if (entity.dissolved) push(say('停运日期', 'Dissolved'), entity.dissolved);
    }
    if (aliases(entity).length) push(say('别名', 'Aliases'), aliases(entity).slice(0, 12).join(' · '));
  }
  if (kind === 'aircraft' && type) {
    if (!libraryCodes.includes(type.code)) push(say('图鉴代码', 'Catalogue code'), type.code);
    if (type.iata && type.iata !== type.code && !libraryCodes.includes(type.iata)) push('IATA', type.iata);
    const built = [type.manufacturer, type.family, type.maxSeats ? say('最多 ' + type.maxSeats + ' 座', 'up to ' + type.maxSeats + ' seats') : '']
      .filter(Boolean).join(' · ');
    if (built && !entity) push(say('制造商 / 家族', 'Manufacturer / family'), built);
    else if (built && entity && (!entity.makers?.length || type.maxSeats)) push(say('图鉴资料', 'Catalogue record'), built);
    if (type.aliases?.length) push(say('目录别名', 'Catalogue aliases'), type.aliases.join(' · '));
    if (type.inService === false) push(say('状态', 'Status'), say('已退出服役', 'Out of service'));
  }
  if (kind === 'airline' && carrier) {
    if (!libraryCodes.includes(carrier.code)) push(say('图鉴代码', 'Catalogue code'), carrier.code);
    if (carrier.iata && carrier.iata !== carrier.code && !libraryCodes.includes(carrier.iata)) push('IATA', carrier.iata);
    if (carrier.icao && !libraryCodes.includes(carrier.icao)) push('ICAO', carrier.icao);
    if (carrier.btsCode) push(say('BTS 代码', 'BTS code'), carrier.btsCode);
    if (carrier.reportingCodes?.length) push(say('报告代码', 'Reporting codes'), carrier.reportingCodes.join(' · '));
    if (carrier.country && !entity) push(say('国家/地区', 'Country'), carrier.country);
    const lifecycle = carrier.lifecycle?.status === 'ceased' ? carrier.lifecycle : lifecycleFor(carrier.code);
    if (lifecycle?.status === 'ceased') {
      push(say('状态', 'Status'), [say('已停运', 'Ceased'), lifecycle.date, lifecycle.basis].filter(Boolean).join(' · '));
    }
  }
  if (kind === 'airport' && airport) {
    push(say('代码', 'Code'), airport[0] || id);
    if (airport[4]) push(say('国家/地区', 'Country'), airport[4]);
    if (Number.isFinite(airport[2]) && Number.isFinite(airport[3])) {
      push(say('坐标', 'Coordinates'), airport[2].toFixed(3) + ', ' + airport[3].toFixed(3));
    }
  }
  if (!rows.length && id) push(say('请求编号', 'Requested id'), id);
  return rows;
}

// Source, licence, cutoff, observation evidence and artwork credit: what the
// visitor needs to judge where the detail came from.
export function exhibitReferences(kind, { id = '', entity = null, type = null, carrier = null, airport = null, asset = null, registry = null, library = null, say = (zh) => zh } = {}) {
  const rows = [];
  const push = (label, value, href = '') => {
    if (value === undefined || value === null) return;
    const text = String(value).trim();
    if (!text) return;
    const row = { label, value: text };
    const safe = httpUrl(href);
    if (safe) row.href = safe;
    rows.push(row);
  };
  if (kind !== 'airport') {
    if (asset?.state === 'ready') {
      push(say('素材来源', 'Asset credit'), [asset.attribution, asset.licence].filter(Boolean).join(' · '), asset.source);
    } else if (asset) {
      const why = ART_REASON[asset.reason] || [asset.reason || '未知原因', asset.reason || 'unknown reason'];
      push(say('素材', 'Artwork'), say('素材待补：', 'Missing artwork: ') + say(why[0], why[1]));
    } else {
      push(say('素材', 'Artwork'), say('这个条目没有可单独寻址的代码，无法对应素材。缺失素材不会隐藏条目，也不影响收藏。',
        'This entry has no individually addressable code, so no artwork can be matched. Missing artwork does not hide the entry or affect collections.'));
    }
  }
  if (entity) {
    const pack = library || {};
    if (pack.sourceUrl) push(say('来源', 'Source'), pack.sourceUrl, pack.sourceUrl);
    if (pack.licence) push(say('许可', 'Licence'), pack.licence);
    if (pack.retrievedAt) push(say('检索于', 'Retrieved'), pack.retrievedAt);
    if (pack.rule) push(say('规则', 'Rule'), pack.rule);
    const wikidata = 'https://www.wikidata.org/wiki/' + encodeURIComponent(entity.id || id);
    push('Wikidata', wikidata, wikidata);
  } else if (carrier?.identity?.entity) {
    const wikidata = 'https://www.wikidata.org/wiki/' + encodeURIComponent(carrier.identity.entity);
    push('Wikidata', wikidata, wikidata);
  }
  if (registry) {
    if (registry.freshness?.date) push(say('数据截止', 'Data cutoff'), registry.freshness.date);
    const sources = (registry.sources || [])
      .map(source => [source.id, source.version].filter(Boolean).join(' '))
      .filter(Boolean).join(' · ');
    if (sources) push(say('来源', 'Source'), sources);
  }
  const evidence = type?.evidence || carrier?.evidence;
  if (evidence) {
    push(say('观测证据', 'Observation evidence'), [
      [evidence.datasetId, evidence.datasetVersion].filter(Boolean).join(' '),
      say('执行班次 ', 'departures ') + evidence.departures,
      say('座位 ', 'seats ') + evidence.seats,
      say('平均每班 ', 'average ') + evidence.averageSeats,
      evidence.months + say(' 个月', ' months'),
      [evidence.firstMonth, evidence.lastMonth].filter(Boolean).join('–'),
    ].filter(Boolean).join(' · '));
  }
  if (kind === 'airport') {
    push(say('来源', 'Source'), say('OurAirports 数据快照。机场运营与航班信息需另行核验。',
      'OurAirports data snapshot. Airport operations and flight information require separate verification.'), 'https://ourairports.com/data/');
  } else if (kind === 'aircraft' || kind === 'airline') {
    push(say('历史观测来源', 'Historical observations source'), say('BTS T-100 历史报告值，不是实时班表。',
      'BTS T-100 historical reported values, not a live schedule.'));
  }
  return rows;
}

function renderEntries(parent, heading, entries, { el, append, link }) {
  if (!entries.length) return;
  const section = append(el('section', undefined, 'sheet-section'), el('h3', heading));
  for (const row of entries) {
    const line = append(el('p', undefined, 'sheet-entry'), el('span', row.label, 'sheet-label'));
    if (row.href) {
      const a = link(row.value, row.href);
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      line.append(a);
    } else line.append(el('span', row.value));
    section.append(line);
  }
  parent.append(section);
}

function mountReport(ctx, { kind, code, name, asOf, tier, submitReport }) {
  const { body, say, el, append, button, link } = ctx;
  const section = append(el('section', undefined, 'sheet-section sheet-reports'), el('h3', say('报告', 'Reports')));
  const details = append(el('details', undefined, 'sheet-report'),
    el('summary', say('发现数据过时或有误？', 'Found stale or wrong data?')));
  const reasonLabel = el('label', say('问题类型', 'Problem type'));
  const reason = el('select');
  for (const [value, zh, zhHint] of REPORT_REASONS) {
    const [en, enHint] = REPORT_EN[value] || [value, ''];
    const option = el('option', say(zh + ' — ' + zhHint, en + ' — ' + enHint));
    option.value = value;
    reason.append(option);
  }
  reasonLabel.append(reason);
  const noteLabel = el('label', say('说明（可选，' + REPORT_NOTE_LIMIT + ' 字以内）', 'Note (optional, up to ' + REPORT_NOTE_LIMIT + ' characters)'));
  const note = el('textarea');
  note.rows = 3;
  note.maxLength = REPORT_NOTE_LIMIT;
  noteLabel.append(note);
  const preview = el('pre', undefined, 'data-report-preview');
  const reportStatus = el('p', undefined, 'muted report-status');
  reportStatus.setAttribute('role', 'status');
  reportStatus.setAttribute('aria-live', 'polite');
  const open = link(say('在 GitHub 提交问题单', 'Open a GitHub issue'), '#');
  open.target = '_blank';
  open.rel = 'noopener noreferrer';
  const copy = button(say('复制内容', 'Copy text'), async () => {
    const draft = buildReport(reportInput(kind, code, name, reason.value, note.value, asOf, tier));
    try {
      await navigator.clipboard.writeText(draft.title + '\n\n' + draft.body);
      reportStatus.textContent = say('已复制反馈内容；尚未提交。', 'Feedback copied; nothing has been submitted.');
    } catch {
      reportStatus.textContent = say('浏览器拒绝了复制，请手动选中上面的文本。', 'The browser refused to copy; please select the text above manually.');
    }
  });
  copy.classList.add('secondary');
  const actions = append(el('div', undefined, 'action-row'), copy, open);
  let reportState = 'idle';
  const submit = submitReport ? button(say('提交给节点运营方', 'Submit to the node operator'), async () => {
    if (reportState === 'sending') return;
    reportState = 'sending';
    submit.disabled = true;
    try {
      const receipt = await submitReport(buildReport(reportInput(kind, code, name, reason.value, note.value, asOf, tier)).parts);
      const id = /^rp_[0-9a-f]{16}$/.test(receipt?.report?.id || '') ? receipt.report.id : '';
      reportState = 'sent';
      submit.textContent = say('已提交', 'Submitted');
      reportStatus.textContent = say('已提交给节点运营方', 'Submitted to the node operator') +
        (id ? say('，回执 ', ' · receipt ') + id : '') +
        say('；内容里没有你的飞行记录。', '; no flight records are included.');
    } catch (error) {
      reportState = 'idle';
      submit.disabled = false;
      const why = {
        report_rate_limited: say('提交得太频繁，请稍后再试', 'Submitted too often; please try again later'),
        report_queue_full: say('这个节点的报告队列已满', 'The node report queue is full'),
        report_invalid: say('内容不符合节点的要求', 'The content does not meet the node requirements'),
      }[error.code] || error.message;
      reportStatus.textContent = say('提交失败：', 'Submission failed: ') + why +
        say('。内容仍然可以复制，或在 GitHub 上打开问题单。', '. You can still copy it or open a GitHub issue.');
    }
  }) : null;
  if (submit) {
    submit.classList.add('secondary');
    submit.type = 'button';
    actions.append(submit);
  }
  const refresh = () => {
    const draft = buildReport(reportInput(kind, code, name, reason.value, note.value, asOf, tier));
    preview.textContent = draft.title + '\n\n' + draft.body;
    open.href = draft.url;
    if (reportState === 'sent') {
      reportState = 'idle';
      if (submit) {
        submit.disabled = false;
        submit.textContent = say('提交给节点运营方', 'Submit to the node operator');
      }
    }
  };
  reason.onchange = refresh;
  note.oninput = refresh;
  details.append(
    el('p', say('应用不会自动上传任何内容，也不会带上你的飞行记录。写完后可以复制，或在 GitHub 上打开一条预填的问题单。',
      'Nothing is uploaded automatically and no flight record is included. When finished you can copy the text or open a pre-filled GitHub issue.'), 'muted'),
    reasonLabel, noteLabel, preview, reportStatus, actions,
  );
  refresh();
  section.append(details);
  if (ctx.advanced) {
    const classic = link(say('高级报告（经典版）', 'Advanced report (Classic)'), ctx.advanced);
    const bridge = append(el('p', undefined, 'sheet-classic-bridge'), classic);
    section.append(bridge);
  }
  body.append(section);
}

function reportInput(kind, code, name, reason, note, asOf, tier) {
  return { kind, code: code || '', name: name || '', reason, note, asOf, tier };
}

export async function showExhibit(ctx) {
  const { detail: { kind, id }, body, active, say, el, append, button, link, locale, flightRow,
    flights, airports, request, advanced, submitReport } = ctx;
  const byId = kind !== 'airport' && /^Q[0-9]+$/.test(id);
  await Promise.allSettled([loadRegistries(), ensureAssets(), byId && loadLibrary()]);
  if (!active()) return;
  const entity = byId && libraryEntity(kind, id);
  const codes = byId ? libraryAddresses(kind, entity) : [id.toUpperCase()];
  const type = kind === 'aircraft' && activeAircraftRegistry().type(codes[0]);
  const carrier = kind === 'airline' && activeAirlineRegistry().airline(codes[0]);
  const airport = kind === 'airport' && airports.get(codes[0]);
  const code = type?.code || carrier?.code || codes[0];
  const name = entity?.names?.[locale] || libraryLabel(entity) || type?.name || carrier?.name || airport?.[1];
  const label = { aircraft: say('机型', 'Aircraft'), airline: say('航空公司', 'Airline'), airport: say('机场', 'Airport') };
  body.replaceChildren(el('small', [label[kind], type?.manufacturer, type?.family, carrier?.country,
    byId && codes.join(' / ')].filter(Boolean).join('  ·  ')), el('h2', name || say('名称未知', 'Name unavailable')));
  const registry = kind === 'aircraft' ? activeAircraftRegistry()
    : kind === 'airline' ? activeAirlineRegistry() : null;
  const library = libraryState();
  const asset = code && kind !== 'airport' ? assetFor(kind, code) : null;
  renderEntries(body, say('标识', 'Identifiers'),
    exhibitIdentifiers(kind, { id, entity, type, carrier, airport, say }),
    { el, append, link });
  if (asset?.state === 'ready' && asset.src?.startsWith('assets/')) {
    const img = el('img');
    img.alt = name || code;
    const figure = append(el('figure'), append(el('div', undefined,
      'plate' + (asset.mirror ? ' mirror' : '') + (asset.tone === 'light' ? ' inverse' : '')), img));
    img.onerror = () => figure.remove();
    img.src = asset.src;
    if (asset.attribution) figure.append(el('figcaption', asset.attribution));
    body.append(figure);
  }
  const history = exhibitHistory(kind, codes, flights);
  const roles = { assumed: say('推定承运', 'Assumed operator'), operator: say('承运', 'Operator'),
    marketing: say('仅营销', 'Marketing only') };
  if (!codes.length) body.append(el('p', say('缺少唯一对应代码，未关联个人记录。', 'No unique code to match personal records.')));
  else {
    for (const confirmed of [true, false]) {
      const rows = history.filter(row => row.confirmed === confirmed);
      if (!confirmed && !rows.length) continue;
      body.append(el('h3', (confirmed ? say('已确认航段', 'Confirmed legs') : say('未确认 · 不计入体验', 'Unconfirmed · not counted')) + ' · ' + rows.length));
      if (!rows.length) body.append(el('p', say('还没有确认乘坐的记录。', 'No confirmed journeys yet.')));
      const list = el('div');
      let offset = 0;
      const more = button(say('显示更多', 'Show more'), draw);
      function draw() {
        for (const { f, role } of rows.slice(offset, offset + 10)) {
          const row = flightRow(f);
          if (role) row.firstChild.append(el('small', roles[role]));
          list.append(row);
        }
        offset += 10;
        more.hidden = offset >= rows.length;
      }
      draw();
      body.append(list, more);
    }
  }
  const observation = el('p', undefined, 'muted');
  observation.setAttribute('aria-live', 'polite');
  body.append(observation);
  const cutoff = registry?.freshness?.date || '';
  const tier = entity ? say('客运库', 'Passenger library')
    : kind === 'airport' ? say('机场目录', 'Airport directory')
    : registry?.complete ? say('证据包', 'Evidence pack') : say('精选核心', 'Curated core');
  const asOf = entity ? library.retrievedAt : cutoff;
  const references = exhibitReferences(kind, { id, entity, type, carrier, airport, asset, registry, library, say });
  renderEntries(body, say('参考', 'References'), references, { el, append, link });
  mountReport(ctx, { kind, code, name, asOf, tier, submitReport });
  if (!request || !code || !/^[A-Z0-9]{2,5}$/.test(code) || (!type && !carrier && !airport)) return;
  try {
    const data = await request('intelligence/' + kind + '?code=' + encodeURIComponent(code));
    if (!active()) return;
    const count = data.summary?.observations;
    if (data.month && Number.isSafeInteger(count) && count > 0) {
      observation.textContent = data.month + ' · ' + say('历史观测行数 ', 'Historical observations ') +
        count.toLocaleString(locale) + say('（非实时班表）', ' (not a live schedule)');
    } else observation.textContent = say('暂无匹配的历史观测。', 'No matching historical observations.');
  } catch {
    if (active()) observation.textContent = say('历史观测暂不可用。', 'Historical observations unavailable.');
  }
}
