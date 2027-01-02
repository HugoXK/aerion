// Self-contained share cards. The SVG is generated from the local ledger and
// the light design tokens; it never references a font file, a network URL or
// a private field. Airport detail is opt-in because a route reveals where the
// owner has been.
import {distance, legDistance, isConfirmed} from './core.mjs';

const esc = value => String(value ?? '')
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;')
  .replaceAll("'", '&apos;');

// The card's copy is English, so its numbers are formatted for English. This
// is the one render site that pins a locale other than the product's; the
// second stage of #114 moves the copy into the catalogue and the locale with it.
const CARD_LOCALE = 'en-US';
const num = value => new Intl.NumberFormat(CARD_LOCALE, {maximumFractionDigits: 0}).format(Number(value) || 0);
const truncate = (value, limit) => {
  const text = String(value ?? '');
  return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
};
const monthLabel = value => {
  const match = /^(\d{4})-(\d{2})/.exec(String(value || ''));
  return match ? match[1] + '-' + match[2] : 'month unknown';
};

function requiredColors(colors) {
  const keys = ['bg', 'surface', 'ink', 'muted', 'line', 'line-strong', 'accent', 'accent-strong', 'brand-dot'];
  for (const key of keys) if (!colors || !/^#[0-9a-f]{6}$/i.test(colors[key] || '')) {
    throw new Error('share card needs the design token colour ' + key);
  }
  return colors;
}

function logo(wordmark, colors, x, y, capHeight) {
  if (!wordmark || !wordmark.path || !Number.isFinite(wordmark.width) || !Number.isFinite(wordmark.capHeight)) {
    throw new Error('share card needs the outlined wordmark');
  }
  const scale = capHeight / wordmark.capHeight;
  const gap = 6 * scale;
  const dotR = 58 * scale;
  const width = wordmark.width * scale;
  const dotX = x + width + gap + dotR;
  const baseline = y + capHeight;
  return {
    width: width + gap + dotR * 2,
    body: `<g transform="translate(${x} ${y}) scale(${scale})"><path d="${wordmark.path}" fill="${colors.ink}"/></g>
  <circle cx="${dotX.toFixed(2)}" cy="${(baseline - dotR).toFixed(2)}" r="${dotR.toFixed(2)}" fill="${colors['brand-dot']}"/>`,
  };
}

function grid(colors) {
  const lines = [];
  for (let x = 0; x <= 1200; x += 48) lines.push(`<line x1="${x}" y1="0" x2="${x}" y2="630"/>`);
  for (let y = 0; y <= 630; y += 48) lines.push(`<line x1="0" y1="${y}" x2="1200" y2="${y}"/>`);
  return `<g stroke="${colors.grid || colors.line}" stroke-width="1">${lines.join('')}</g>`;
}

function row(item, y, colors, labelKey = 'name') {
  return `<text x="820" y="${y}" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="13" fill="${colors.ink}">${esc(item.code)}</text>
  <text x="872" y="${y}" font-family="Georgia, 'Songti SC', 'Noto Serif CJK SC', serif" font-size="15" fill="${colors.muted}">${esc(truncate(item[labelKey], 22))}</text>
  <text x="1128" y="${y}" text-anchor="end" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="12" fill="${colors.muted}">${num(item.count)}</text>`;
}

export function annualCard(review, {wordmark, colors, includeAirports = false} = {}) {
  const c = requiredColors(colors);
  const mark = logo(wordmark, c, 72, 62, 40);
  const empty = review.state === 'empty';
  const title = empty ? 'No confirmed flights' : num(review.flights) + ' confirmed legs';
  const metrics = [
    ['LEGS', empty ? '0' : num(review.flights)],
    ['EST. KM', empty ? '0' : num(review.km)],
    ['AIRPORTS', empty ? '0' : num(review.airports)],
    ['COUNTRIES', empty ? '0' : num(review.countries)],
  ];
  const metricSvg = metrics.map(([label, value], index) =>
    `<text x="${72 + index * 176}" y="404" font-family="Georgia, 'Songti SC', 'Noto Serif CJK SC', serif" font-size="42" fill="${c.ink}">${value}</text>
  <text x="${72 + index * 176}" y="428" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="11" letter-spacing="2" fill="${c.muted}">${label}</text>`).join('\n  ');
  const secondary = empty
    ? 'The ledger has no operated leg in this year.'
    : `${num(review.airlines)} airlines · ${num(review.aircraft)} aircraft · ${num(review.newAirports)} new airports · ${num(review.newAircraft)} new types`;
  const topAirlines = review.topAirlines.slice(0, 3);
  const topAircraft = review.topAircraft.slice(0, 3);
  const right = empty
    ? `<text x="820" y="220" font-family="Georgia, 'Songti SC', 'Noto Serif CJK SC', serif" font-size="26" fill="${c.muted}">A logbook</text>
  <text x="820" y="256" font-family="Georgia, 'Songti SC', 'Noto Serif CJK SC', serif" font-size="26" fill="${c.muted}">with a horizon.</text>`
    : `<text x="820" y="188" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="11" letter-spacing="2" fill="${c.accent}">TOP AIRLINES</text>
  ${topAirlines.map((item, index) => row(item, 218 + index * 30, c)).join('\n  ')}
  <text x="820" y="326" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="11" letter-spacing="2" fill="${c.accent}">TOP AIRCRAFT</text>
  ${topAircraft.map((item, index) => row(item, 356 + index * 30, c)).join('\n  ')}`;
  const airportStrip = includeAirports && !empty
    ? `<text x="72" y="500" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="11" letter-spacing="2" fill="${c.accent}">AIRPORTS</text>
  <text x="72" y="528" font-family="Georgia, 'Songti SC', 'Noto Serif CJK SC', serif" font-size="20" fill="${c.ink}">${esc(review.topAirports.slice(0, 5).map(item => item.code).join(' · '))}</text>`
    : `<text x="72" y="500" font-family="Georgia, 'Songti SC', 'Noto Serif CJK SC', serif" font-size="24" fill="${c.muted}">A logbook with a horizon.</text>`;
  const pending = review.pending ? `<text x="72" y="466" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="11" fill="${c.muted}">${num(review.pending)} leg(s) await confirmation and are not counted.</text>` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 630" width="1200" height="630" role="img" aria-label="Aerion annual review ${esc(review.year)}">
  <title>Aerion annual review ${esc(review.year)}</title>
  <desc>${esc(title)}. ${esc(secondary)}. Distances are great-circle estimates.</desc>
  <rect width="1200" height="630" fill="${c.bg}"/>
  ${grid(c)}
  ${mark.body}
  <text x="1128" y="88" text-anchor="end" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="12" letter-spacing="3" fill="${c.muted}">ANNUAL REVIEW</text>
  <line x1="72" y1="132" x2="1128" y2="132" stroke="${c.line}" stroke-width="2"/>
  <text x="72" y="266" font-family="Georgia, 'Songti SC', 'Noto Serif CJK SC', serif" font-size="132" letter-spacing="-4" fill="${c.ink}">${esc(review.year)}<tspan fill="${c.accent}">.</tspan></text>
  <text x="76" y="304" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="13" letter-spacing="2" fill="${c.muted}">${esc(title.toUpperCase())}</text>
  ${metricSvg}
  <text x="72" y="452" font-family="Georgia, 'Songti SC', 'Noto Serif CJK SC', serif" font-size="17" fill="${c.muted}">${esc(secondary)}</text>
  ${pending}
  <line x1="820" y1="152" x2="820" y2="484" stroke="${c.line}" stroke-width="1"/>
  ${right}
  ${airportStrip}
  <line x1="72" y1="548" x2="1128" y2="548" stroke="${c.ink}" stroke-width="2"/>
  <text x="72" y="578" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="11" letter-spacing="1.5" fill="${c.muted}">AERION · ${esc(review.year)} · GREAT-CIRCLE ESTIMATES · TAXONOMY ${esc(review.taxonomyVersion)}</text>
  <text x="1128" y="578" text-anchor="end" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="11" letter-spacing="1.5" fill="${c.muted}">PERSONAL RECORD · NOT PROOF OF TRAVEL</text>
</svg>
`;
}

export function flightCard(flight, airports = new Map(), {wordmark, colors, note = ''} = {}) {
  const c = requiredColors(colors);
  if (!flight || !isConfirmed(flight)) {
    throw new Error('only a confirmed flight can become a share card');
  }
  const mark = logo(wordmark, c, 72, 62, 40);
  const from = airports.get(flight.from);
  const to = airports.get(flight.to);
  const fromName = from?.[1] || 'airport unknown';
  const toName = to?.[1] || 'airport unknown';
  const km = from && to ? distance(from, to) : null;
  const aircraft = flight.aircraftActual || 'Unknown aircraft';
  const airline = flight.operatingCarrier || flight.marketingCarrier || 'Unknown airline';
  const month = monthLabel(flight.date);
  const diverted = flight.status === 'diverted' ? ' · DIVERTED' : '';
  const noteText = note ? `<text x="72" y="474" font-family="Georgia, 'Songti SC', 'Noto Serif CJK SC', serif" font-size="20" fill="${c.muted}">${esc(truncate(note, 37))}</text>` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 630" width="1200" height="630" role="img" aria-label="Aerion flight card ${esc(flight.from)} to ${esc(flight.to)}">
  <title>Aerion flight card ${esc(flight.from)} → ${esc(flight.to)}</title>
  <desc>${esc(airline)} ${esc(aircraft)} in ${esc(month)}. Distance is a great-circle estimate.</desc>
  <rect width="1200" height="630" fill="${c.bg}"/>
  <rect x="28" y="26" width="1144" height="578" rx="32" fill="${c.surface}"/>
  <path d="M900 26H1140Q1172 26 1172 58V572Q1172 604 1140 604H900Z" fill="${c.ink}"/>
  <path d="M900 26V604" stroke="${c.line}" stroke-width="3" stroke-dasharray="7 9"/>
  <g fill="${c.bg}"><circle cx="900" cy="26" r="18"/><circle cx="900" cy="604" r="18"/></g>
  ${mark.body}
  <g font-family="ui-monospace, Menlo, monospace">
  <text x="850" y="88" text-anchor="end" font-size="15" letter-spacing="3" fill="${c.muted}">FLIGHT CARD${diverted}</text>
  <path d="M72 130H850" stroke="${c.line}" stroke-width="2"/>
  <g font-size="106" font-weight="700" fill="${c.ink}">
    <text x="72" y="276">${esc(flight.from)}</text>
    <text x="850" y="276" text-anchor="end">${esc(flight.to)}</text>
  </g>
  <g fill="${c.accent}">
    <path d="M312 237H612" stroke="${c.accent}" stroke-dasharray="5 7" stroke-width="2"/>
    <path transform="translate(462 237)" d="M-38-5H-12L-30-46H-20L10-5H38Q58 0 38 5H10L-20 46H-30L-12 5H-38L-47 17H-53L-49 0L-53-17H-47Z"/>
  </g>
  <g font-size="17" fill="${c.muted}">
    <text x="72" y="320">${esc(truncate(fromName, 21))}</text>
    <text x="850" y="320" text-anchor="end">${esc(truncate(toName, 21))}</text>
  </g>
  <text x="72" y="392" font-size="15" letter-spacing="2" fill="${c.accent}">CARRIER   /   AIRCRAFT</text>
  <text x="72" y="432" font-size="28" fill="${c.ink}">${esc(airline)} · ${esc(aircraft)}</text>
  <g fill="${c.surface}" text-anchor="middle">
    <text x="1036" y="94" font-size="16" letter-spacing="2">BOARDING PASS</text>
    <text x="1036" y="212" font-size="30">${esc(month)}</text>
    <text x="1036" y="318" font-size="46">${km == null ? '—' : num(Math.round(km))}</text>
    <text x="1036" y="354" font-size="14" letter-spacing="3">EST. KM</text>
    <path d="M942 486H1130" stroke="${c.surface}" stroke-width="68" stroke-dasharray="2 5 4 3 1 2 7 4 3 4"/>
    <text x="1036" y="566" font-size="12" letter-spacing="2">SOUVENIR ONLY</text>
  </g></g>
  ${noteText}
  <line x1="72" y1="548" x2="850" y2="548" stroke="${c.ink}" stroke-width="2"/>
  <text x="72" y="570" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="11" letter-spacing="1.5" fill="${c.muted}">AERION · ${esc(month)} · GREAT-CIRCLE ESTIMATE · NOT A LIVE TRACK · NOT PROOF OF TRAVEL</text>
</svg>
`;
}

// Project only aggregate facts and optional IATA codes into the artwork.
// The arcs are a sequence of legs, never coordinates or an aircraft track.
export function tripCard(legs, airports, {wordmark, colors, includeAirports = false, english = false} = {}) {
  if (!legs.length || legs.some(f => !isConfirmed(f) || f.status === 'cancelled' || f.occurrence === 'cancelled'))
    throw Error('Every flight must be confirmed');
  const c = requiredColors(colors);
  const say = (zh,en) => english ? en : zh;
  const codes = [legs[0].from, ...legs.map(f => f.to)];
  if (codes.some(code => !/^[A-Z]{3}$/.test(code)) ||
      legs.some((f,i) => codes[i] !== f.from)) throw Error('Disconnected route');
  const distances = legs.map(f => legDistance(airports,f));
  const complete = distances.every(Number.isFinite);
  const total = complete ? num(distances.reduce((a,b) => a+b,0)) + ' km' : say('距离待补充','Distance unavailable');
  const stats = [
    [legs.length, say('已飞航段','FLIGHTS')],
    [new Set(codes).size, say('到访机场','AIRPORTS')],
    [total, say('大圆距离估算','ESTIMATED DISTANCE')],
  ];
  const title = say('我的飞行回顾','My flight journal');
  const nodes = codes.length > 8 ? [...codes.slice(0,3), '…', ...codes.slice(-3)] : codes;
  const step = 960 / (nodes.length - 1);
  const route = nodes.map((code,i) => {
    const x = 120 + i * step;
    const arc = i ? `<path d="M${x-step} 324 Q${x-step/2} ${324-Math.min(210,step*.65)} ${x} 324" fill="none" stroke="${c.accent}" stroke-width="5"/>` : '';
    const label = code === '…' || includeAirports === true ? code : String(i < 3 ? i+1 : codes.length-nodes.length+i+1).padStart(2,'0');
    return arc + `<circle cx="${x}" cy="324" r="11" fill="${c.surface}" stroke="${c['accent-strong']}" stroke-width="5"/>
      <text x="${x}" y="377" text-anchor="middle" font-size="27" font-weight="600">${esc(label)}</text>`;
  }).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630" role="img">
    <title>${title}</title>
    <rect width="1200" height="630" fill="${c.bg}"/>
    ${grid(c)}${logo(wordmark,c,72,60,38).body}
    <g fill="${c.ink}" font-family="system-ui, sans-serif">
      <text x="1128" y="94" text-anchor="end" font-size="33">${title}</text>
      <rect x="64" y="144" rx="24" width="1072" height="270" fill="${c.surface}" stroke="${c.line}"/>
      ${route}
      ${stats.map(([value,label],i) => `<text x="${86+i*320}" y="513" font-size="42" font-weight="600">${esc(value)}</text>
      <text x="${86+i*320}" y="560" font-size="18" fill="${c.muted}" letter-spacing="2">${label}</text>`).join('')}
    </g>
  </svg>`;
}
