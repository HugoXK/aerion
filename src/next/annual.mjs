// Native #/annual route. Loaded on demand by main.mjs; this module in turn
// statically imports ../annual.mjs and ../share-card.mjs, so a cold unrelated
// visit loads none of the annual review or card code. The pure seams
// (annualYears, annualStory, annualCardSvg) keep year selection, review data
// and card rendering separate so a future story surface (#135) can build on
// the same data without changing the route. No film surface ships here.
import { years, annualReview } from '../annual.mjs';
import { annualCard } from '../share-card.mjs';

const NOTES_EN = Object.freeze([
  'Only flown and diverted legs are counted; planned, cancelled and unconfirmed records are excluded from the main totals.',
  'Distance is a great-circle estimate, not an actual track, fare or current schedule.',
  'Legs without a recorded actual aircraft still count toward legs and distance but not aircraft types.',
  'Codeshare flights count the operating carrier only; when it is missing the ticketed carrier is used.',
]);

let assetsPromise;
export async function loadAnnualAssets() {
  if (!assetsPromise) {
    assetsPromise = Promise.all([
      fetch('design/wordmark.json').then((response) => {
        if (!response.ok) throw new Error('wordmark unavailable');
        return response.json();
      }),
      fetch('design/tokens.json').then((response) => {
        if (!response.ok) throw new Error('design tokens unavailable');
        return response.json();
      }),
    ]).then(([wordmark, tokens]) => ({ wordmark, colors: tokens.color }), (error) => {
      assetsPromise = null;
      throw error;
    });
  }
  return assetsPromise;
}

// Supported #135 extension point: the year list, the review model and the
// card SVG are pure functions over the local archive and validated assets.
export function annualYears(flights, fallbackYear = '') {
  const available = years(flights);
  if (!available.length) available.push(String(fallbackYear || new Date().getFullYear()));
  return available;
}

export function annualStory(flights, airports, year) {
  return annualReview(flights, airports, year);
}

export function annualCardSvg(review, assets, { includeAirports = false } = {}) {
  return annualCard(review, {
    wordmark: assets.wordmark,
    colors: assets.colors,
    includeAirports: includeAirports === true,
  });
}

function annualNotes(review, say) {
  return review.notes.map((note, index) => index === 0
    ? say(note, NOTES_EN[0])
    : index === 1 ? say(note, NOTES_EN[1])
      : index === 2 ? say(note, NOTES_EN[2])
        : index === 3 ? say(note, NOTES_EN[3])
          : say(note, NOTES_EN[index] || note));
}

export function pngFromSvg(svg, name, el, active = () => true) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => {
      if (!active()) return resolve();
      try {
        const canvas = document.createElement('canvas');
        canvas.width = 1200;
        canvas.height = 630;
        const context = canvas.getContext('2d');
        if (!context) throw new Error('canvas unavailable');
        context.drawImage(image, 0, 0, 1200, 630);
        const anchor = el('a');
        anchor.href = canvas.toDataURL('image/png');
        anchor.download = name;
        anchor.hidden = true;
        document.body.append(anchor);
        anchor.click();
        anchor.remove();
        resolve();
      } catch (error) {
        reject(error);
      }
    };
    image.onerror = () => reject(new Error('the browser could not render the share card'));
    image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  });
}

export async function mountAnnual(root, {
  flights, airports, locale, el, append, say, number, fallbackYear = '',
}) {
  const header = append(el('div', undefined, 'annual-head'),
    el('p', say('统计已飞和备降航段，航程按机场间的大圆距离估算。', 'Counts flown and diverted legs; distance is a great-circle estimate between airports.'), 'muted'));

  const yearSelect = el('select');
  yearSelect.id = 'annual-year';
  const yearLabel = append(el('label', undefined, 'annual-field'), el('span', say('年份', 'Year')), yearSelect);
  const includeInput = el('input');
  includeInput.type = 'checkbox';
  includeInput.id = 'annual-include-airports';
  includeInput.checked = false;
  const includeLabel = append(el('label', undefined, 'annual-check'), includeInput,
    el('span', say('分享卡包含机场代码', 'Include airport codes in share card')));
  const controls = append(el('div', undefined, 'annual-controls'), yearLabel, includeLabel);

  const status = el('p', undefined, 'annual-status muted');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');

  const previewImage = el('img');
  previewImage.id = 'annual-preview';
  previewImage.alt = say('年度分享卡预览', 'Annual share card preview');
  previewImage.hidden = true;
  const previewFigure = append(el('figure', undefined, 'annual-preview'), previewImage,
    el('figcaption', say('1200 × 630 · 自包含 SVG · 分享卡不写入云端', '1200 × 630 · Self-contained SVG · share card writes nothing to the cloud')));
  const privacy = el('p', say('分享卡预览：机场代码默认隐藏，仅在勾选“分享卡包含机场代码”后出现。', 'Share card preview: airport codes stay hidden unless “Include airport codes” is checked.'), 'annual-privacy muted');

  const svgButton = el('button', say('下载 SVG', 'Download SVG'), 'secondary');
  svgButton.type = 'button';
  svgButton.id = 'annual-download-svg';
  const pngButton = el('button', say('下载 PNG', 'Download PNG'), 'secondary');
  pngButton.type = 'button';
  pngButton.id = 'annual-download-png';
  const downloads = append(el('div', undefined, 'action-row annual-downloads'), svgButton, pngButton);

  const previewPanel = append(el('section', undefined, 'annual-preview-panel'),
    el('p', say('分享卡预览', 'Share card preview'), 'annual-kicker'),
    previewFigure, privacy, downloads);

  const metricsTitle = el('h3', say('数字', 'Numbers'));
  const metrics = el('div', undefined, 'annual-metrics');
  metrics.setAttribute('role', 'group');
  metrics.setAttribute('aria-label', say('年度指标', 'Annual metrics'));
  const metricsSection = append(el('section', undefined, 'annual-section'), metricsTitle, metrics);

  const firstsTitle = el('h3', say('第一次', 'Firsts'));
  const firsts = el('div', undefined, 'annual-firsts');
  const monthsTitle = el('h3', say('月度分布', 'Monthly distribution'));
  monthsTitle.className = 'annual-sub';
  const months = el('div', undefined, 'annual-months');
  months.setAttribute('role', 'img');
  const firstsSection = append(el('section', undefined, 'annual-section'), firstsTitle, firsts, monthsTitle, months);

  const ranksTitle = el('h3', say('常飞', 'Most flown'));
  const ranks = el('div', undefined, 'annual-ranks');
  const ranksSection = append(el('section', undefined, 'annual-section'), ranksTitle, ranks);

  const notes = el('ul', undefined, 'annual-notes');
  const version = el('p', undefined, 'annual-version muted');
  const notesSection = append(el('section', undefined, 'annual-section annual-notes-section'), notes, version);

  root.replaceChildren(header, controls, status,
    append(el('div', undefined, 'annual-top'), previewPanel, append(el('div', undefined, 'annual-summary'), metricsSection, firstsSection)),
    ranksSection, notesSection);

  let previewToken = 0;
  let currentReview = null;
  let busy = false;

  const setStatus = (text, error = false) => {
    status.textContent = text;
    status.dataset.error = String(error);
  };

  const updateButtons = () => {
    const empty = !currentReview || currentReview.state === 'empty';
    svgButton.disabled = busy || empty;
    pngButton.disabled = busy || empty;
  };

  const refreshPreview = async () => {
    const token = ++previewToken;
    const review = currentReview;
    if (!review) return;
    const includeAirports = includeInput.checked === true;
    try {
      const assets = await loadAnnualAssets();
      if (!root.isConnected || token !== previewToken) return;
      const svg = annualCardSvg(review, assets, { includeAirports });
      if (!root.isConnected || token !== previewToken) return;
      previewImage.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
      previewImage.alt = say(`年度分享卡预览 ${review.year}`, `Annual share card preview ${review.year}`);
      previewImage.hidden = false;
    } catch (error) {
      if (!root.isConnected || token !== previewToken) return;
      previewImage.hidden = true;
      setStatus(say('无法生成年度分享卡：', 'Could not generate the annual share card: ') + error.message, true);
    }
  };

  const renderReview = (review) => {
    const empty = review.state === 'empty';
    const metric = (label, value) => {
      const box = el('div', undefined, 'annual-metric');
      box.append(el('span', label), el('strong', number(value)));
      return box;
    };
    metrics.replaceChildren(
      metric(say('已飞航段', 'Confirmed legs'), review.flights),
      metric(say('估算公里', 'Estimated km'), review.km),
      metric(say('到访机场', 'Airports'), review.airports),
      metric(say('国家 / 地区', 'Countries & regions'), review.countries),
      metric(say('承运航司', 'Operators'), review.airlines),
      metric(say('实际机型', 'Aircraft types'), review.aircraft),
    );

    const card = (code, title, detail) => {
      const node = el('div', undefined, 'annual-card');
      node.append(el('b', code), el('strong', title), el('small', detail));
      return node;
    };
    const firstCards = [];
    if (review.newAirports) firstCards.push(card('airport', say(`+${number(review.newAirports)} 座机场`, `+${number(review.newAirports)} airports`), review.newAirportCodes.slice(0, 8).join(' · ') || '—'));
    if (review.newAircraft) firstCards.push(card('aircraft', say(`+${number(review.newAircraft)} 种机型`, `+${number(review.newAircraft)} aircraft types`), review.newAircraftCodes.slice(0, 8).join(' · ') || '—'));
    if (review.newAirlines) firstCards.push(card('airline', say(`+${number(review.newAirlines)} 家航司`, `+${number(review.newAirlines)} airlines`), review.newAirlineCodes.slice(0, 8).join(' · ') || '—'));
    if (review.diverted) firstCards.push(card('diverted', say(`备降 ${number(review.diverted)} 段`, `${number(review.diverted)} diverted legs`), say('已计入已飞航段', 'Included in confirmed legs')));
    if (review.pending) firstCards.push(card('unknown', say(`待确认 ${number(review.pending)} 段`, `${number(review.pending)} pending legs`), say('不计入主要数字', 'Not counted in the main totals')));
    if (review.unknownAircraft) firstCards.push(card('unknown', say(`未记录机型 ${number(review.unknownAircraft)} 段`, `${number(review.unknownAircraft)} legs without a recorded type`), say('仍计入次数与距离', 'Still counted in legs and distance')));
    firsts.replaceChildren(...(firstCards.length
      ? firstCards
      : [el('p', say('该年度没有已飞航段', 'No flown legs in this year'), 'muted')]));

    const maxFlights = Math.max(1, ...review.months.map((month) => month.flights));
    months.replaceChildren(...review.months.map((month) => {
      const cell = el('div', undefined, 'annual-month');
      cell.dataset.month = month.month;
      const bar = el('span', undefined, 'annual-bar');
      bar.style.height = (month.flights ? Math.max(8, (month.flights / maxFlights) * 100) : 3) + '%';
      bar.setAttribute('aria-hidden', 'true');
      cell.append(bar, el('small', say(`${Number(month.month)}月`, month.month)));
      cell.title = say(
        `${Number(month.month)}月 · ${number(month.flights)} 段 · ${number(month.km)} km`,
        `${month.month} · ${number(month.flights)} legs · ${number(month.km)} km`,
      );
      return cell;
    }));
    months.setAttribute('aria-label', say(
      `${review.year} 年月度已飞航段：` + review.months.map((month) => `${Number(month.month)}月 ${month.flights} 段`).join('，'),
      `${review.year} monthly flown legs: ` + review.months.map((month) => `${month.month} ${month.flights} legs`).join(', '),
    ));

    const rankList = (label, items, detailOf) => {
      const col = el('div', undefined, 'annual-rank-col');
      col.append(el('h4', label));
      const list = el('div', undefined, 'annual-ranks-list');
      if (!items.length) list.append(el('p', say('尚无记录', 'No records yet'), 'muted'));
      for (const item of items) {
        const row = append(el('div', undefined, 'annual-rank'), el('b', item.code), el('span', detailOf(item)));
        list.append(row);
      }
      col.append(list);
      return col;
    };
    ranks.replaceChildren(
      rankList(say('机场', 'Airports'), empty ? [] : review.topAirports, (item) => say(`${number(item.count)} 次 · ${item.name}`, `${number(item.count)} × ${item.name}`)),
      rankList(say('航司', 'Operators'), review.topAirlines, (item) => say(`${number(item.count)} 次 · ${item.name}`, `${number(item.count)} × ${item.name}`)),
      rankList(say('机型', 'Aircraft types'), review.topAircraft, (item) => say(`${number(item.count)} 次 · ${item.name}`, `${number(item.count)} × ${item.name}`)),
    );

    notes.replaceChildren(...annualNotes(review, say).map((note) => el('li', note)));
    version.textContent = `Taxonomy v${review.taxonomyVersion}`;
    if (empty) {
      setStatus(say(
        `${review.year} 年没有已飞航段；年度卡不会用计划、取消或待确认记录填充。`,
        `${review.year} has no flown legs; the annual card will not be filled with planned, cancelled or unconfirmed records.`,
      ));
    } else {
      setStatus(say(
        `${review.year} 年 · ${number(review.flights)} 段已飞 · ${number(review.km)} km 估算距离`,
        `${review.year} · ${number(review.flights)} flown legs · ${number(review.km)} km estimated distance`,
      ));
    }
  };

  const available = annualYears(flights, fallbackYear);
  yearSelect.replaceChildren(...available.map((year) => {
    const option = el('option', year);
    option.value = year;
    return option;
  }));
  yearSelect.value = available[0];

  const updateYear = () => {
    currentReview = annualStory(flights, airports, yearSelect.value);
    renderReview(currentReview);
    updateButtons();
    void refreshPreview();
  };

  const runDownload = async (format) => {
    if (busy || !currentReview || currentReview.state === 'empty') return;
    busy = true;
    updateButtons();
    try {
      const review = currentReview;
      const assets = await loadAnnualAssets();
      if (!root.isConnected) return;
      const svg = annualCardSvg(review, assets, { includeAirports: includeInput.checked === true });
      if (format === 'svg') {
        const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
        const anchor = el('a');
        anchor.href = url;
        anchor.download = `aerion-annual-${review.year}.svg`;
        anchor.hidden = true;
        document.body.append(anchor);
        anchor.click();
        anchor.remove();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
        setStatus(say('年度卡 SVG 已生成；机场代码仅在勾选后出现。', 'Annual card SVG generated; airport codes appear only when opted in.'));
      } else {
        await pngFromSvg(svg, `aerion-annual-${review.year}.png`, el);
        setStatus(say('年度卡 PNG 已生成；机场代码仅在勾选后出现。', 'Annual card PNG generated; airport codes appear only when opted in.'));
      }
    } catch (error) {
      setStatus(say('无法生成年度卡：', 'Could not generate the annual card: ') + error.message, true);
    } finally {
      busy = false;
      if (root.isConnected) updateButtons();
    }
  };

  yearSelect.addEventListener('change', updateYear);
  includeInput.addEventListener('change', () => { void refreshPreview(); });
  svgButton.addEventListener('click', () => { void runDownload('svg'); });
  pngButton.addEventListener('click', () => { void runDownload('png'); });

  updateYear();
  // Keep the locale in the signature so a future caller can reuse the module.
  root.dataset.locale = locale || '';
}
