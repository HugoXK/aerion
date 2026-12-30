import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { APP_LOCALE, formatClock, formatDateTime, formatNumber, formatPercent, textDirection } from '../src/i18n.mjs';

test('numbers use the app locale explicitly', () => {
  assert.equal(APP_LOCALE, 'zh-CN');
  assert.equal(formatNumber(8455), '8,455');
  assert.equal(formatNumber(8455, 'en-US'), '8,455');
  assert.equal(formatNumber(8455, 'de-DE'), '8.455');
  assert.equal(formatNumber('1265'), '1,265');
  assert.equal(formatNumber(null), '—');
  assert.equal(formatNumber(''), '—');
  assert.equal(formatNumber('unknown'), '—');
});

test('percentages name one decimal and survive a locale change', () => {
  assert.equal(formatPercent(0.8), '80.0%');
  assert.equal(formatPercent(0.81234), '81.2%');
  assert.equal(formatPercent(0.81234, 'en-US'), '81.2%');
  assert.equal(formatPercent(1), '100.0%');
  assert.equal(formatPercent(null), '未知');
  assert.equal(formatPercent('n/a'), '未知');
});

test('month/day timestamps are deterministic and readable', () => {
  const stamp = new Date(2026, 11, 12, 9, 5, 0);
  const formatted = formatDateTime(stamp);
  assert.match(formatted, /2026/);
  assert.match(formatted, /12/);
  assert.match(formatted, /09:05/);
  assert.equal(formatClock(stamp), '09:05');
  assert.equal(formatDateTime('not-a-date'), '未知');
  assert.equal(formatClock(undefined), '未知');
});

test('direction is declared rather than guessed', () => {
  assert.equal(textDirection('zh-CN'), 'ltr');
  assert.equal(textDirection('en-US'), 'ltr');
  assert.equal(textDirection('ar'), 'rtl');
  assert.equal(textDirection('he-IL'), 'rtl');
});

// Every product source is read, so a new render site cannot quietly fall back
// to the browser's or the CI runner's locale.
async function sourceFiles(dir = 'src') {
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = dir + '/' + entry.name;
    if (entry.isDirectory()) files.push(...await sourceFiles(path));
    else if (/\.(?:mjs|js|html)$/.test(entry.name)) files.push(path);
  }
  return files.sort();
}

// src/share-card.mjs is the one declared exception to the product locale: the
// card's copy is English, so it pins en-US on purpose until the copy moves into
// the catalogue in stage 2 of #114.
const DECLARED_LOCALE_EXCEPTIONS = new Map([['src/share-card.mjs', 'en-US']]);
// A host-locale call omits the locale, passes `undefined` (which Intl reads
// exactly as omitted), or passes only an options object.
const HOST_LOCALE_CALL = /\.toLocale(?:String|DateString|TimeString)\(\s*(?:\)|undefined\b|\{)/;
const LOCALE_LESS_FORMATTER = /\bIntl\.(?:NumberFormat|DateTimeFormat|RelativeTimeFormat|Collator|ListFormat|PluralRules)\(\s*(?:\)|undefined\b|\{)/;

test('no file in src/ formats a value with the host locale', async () => {
  const files = await sourceFiles();
  for (const expected of ['src/app.mjs', 'src/i18n.mjs', 'src/next/experience.mjs', 'src/next/lounge.mjs', 'src/next/main.mjs', 'src/share-card.mjs', 'src/sw.js', 'src/workspace.mjs']) {
    assert.ok(files.includes(expected), `the scan does not read ${expected}`);
  }
  for (const declared of DECLARED_LOCALE_EXCEPTIONS.keys()) {
    assert.ok(files.includes(declared), `the scan does not read the declared exception ${declared}`);
  }
  // The patterns catch omitted, `undefined` and options-only locales, and do
  // not flag an explicit locale.
  assert.match("value.toLocaleString()", HOST_LOCALE_CALL);
  assert.match("value.toLocaleString(undefined, {maximumFractionDigits: 2})", HOST_LOCALE_CALL);
  assert.match("value.toLocaleDateString({month: 'long'})", HOST_LOCALE_CALL);
  assert.doesNotMatch("value.toLocaleString('zh-CN')", HOST_LOCALE_CALL);
  assert.match('new Intl.DateTimeFormat()', LOCALE_LESS_FORMATTER);
  assert.match('Intl.NumberFormat(undefined, {})', LOCALE_LESS_FORMATTER);
  assert.match('Intl.NumberFormat({style: "percent"})', LOCALE_LESS_FORMATTER);
  assert.doesNotMatch('new Intl.NumberFormat(APP_LOCALE, {})', LOCALE_LESS_FORMATTER);
  assert.doesNotMatch('new Intl.DateTimeFormat(locale, {})', LOCALE_LESS_FORMATTER);
  for (const file of files) {
    const source = await readFile(file, 'utf8');
    // src/share-card.mjs is the declared English exception; it is still
    // checked here because its en-US pin is explicit, not omitted.
    assert.doesNotMatch(source, HOST_LOCALE_CALL, `${file} formats a value with the host locale`);
    assert.doesNotMatch(source, LOCALE_LESS_FORMATTER, `${file} builds a formatter without a locale`);
  }
});

test('every formatter outside the locale module takes an explicit locale, and only the share card pins another', async () => {
  const users = [];
  for (const file of await sourceFiles()) {
    if (file === 'src/i18n.mjs') continue;
    if (/new Intl\.(?:NumberFormat|DateTimeFormat)\(/.test(await readFile(file, 'utf8'))) users.push(file);
  }
  assert.deepEqual(users, ['src/next/experience.mjs', 'src/next/main.mjs', 'src/next/next-flight.mjs', 'src/share-card.mjs', 'src/workspace.mjs']);
  const workspace = await readFile('src/workspace.mjs', 'utf8');
  assert.match(workspace, /new Intl\.NumberFormat\(APP_LOCALE,/);
  // The Atelier shell selects one interface language for itself (#114), so its
  // two formatters take that language; the clock redraws when it changes.
  const shell = await readFile('src/next/main.mjs', 'utf8');
  assert.match(shell, /import \{ t, locale, selectLanguage, preference \} from '\.\/messages\.mjs'/);
  assert.match(shell, /new Intl\.NumberFormat\(locale\)/);
  assert.match(shell, /clock = environmentClock\(/);
  const experience = await readFile('src/next/experience.mjs', 'utf8');
  assert.match(experience, /import \{ locale \} from '\.\/messages\.mjs'/);
  assert.match(experience, /new Intl\.DateTimeFormat\(locale, \{/);
  // The share card is the declared English exception: its copy is English, so
  // it pins en-US on purpose until stage 2 moves the copy into the catalogue.
  assert.deepEqual([...DECLARED_LOCALE_EXCEPTIONS], [['src/share-card.mjs', 'en-US']]);
  // The pure next-flight selector reads numeric wall-clock parts in a stated
  // IANA zone; this is not display text, and the explicit en-US pin keeps the
  // extracted parts deterministic across hosts.
  const nextFlight = await readFile('src/next/next-flight.mjs', 'utf8');
  assert.match(nextFlight, /new Intl\.DateTimeFormat\('en-US', \{/);
  assert.match(nextFlight, /timeZone: zone/);
  assert.match(nextFlight, /hourCycle: 'h23'/);
  const card = await readFile('src/share-card.mjs', 'utf8');
  assert.match(card, /const CARD_LOCALE = 'en-US';/);
  assert.match(card, /new Intl\.NumberFormat\(CARD_LOCALE,/);
  assert.match(card, /the one render site that pins a locale other than the product's/);
});

test('workspace formatting does not fall back to the host locale', async () => {
  const source = await readFile('src/workspace.mjs', 'utf8');
  assert.match(source, /import \{APP_LOCALE,formatClock,formatDateTime,formatNumber,formatPercent\} from '\.\/i18n\.mjs'/);
  assert.match(source, /const percent=value=>value==null\?'—':formatPercent\(value\)/);
  assert.match(source, /const numberText=value=>formatNumber\(value\|\|0\)/);
  assert.match(source, /formatClock\(new Date\(\)\)/);
});

test('the surfaces that once used the host locale now format through the locale module', async () => {
  const source = await readFile('src/app.mjs', 'utf8');
  assert.match(source, /import \{formatDateTime,formatNumber,formatPercent\} from '\.\/i18n\.mjs'/);
  const sites = [
    "tr.append(name,el('td',routeStatusText(route)),el('td',String(route.flights.length)),el('td',formatNumber(Math.round(route.km))),action)", // the atlas route table
    'formatNumber(summary.observations)', // the observed network panel
    'formatNumber(p.km)', // the annual passport card
    'formatNumber(r.km)' // the explore gap list
  ];
  for (const site of sites) assert.ok(source.includes(site), `src/app.mjs no longer formats ${site} through the locale module`);
  const dateSites = [
    'formatDateTime(set.createdAt)',
    'formatDateTime(view.generatedAt)',
    'formatDateTime(dto.revokedAt)',
    'formatDateTime(new Date(mirror.at))'
  ];
  for (const site of dateSites) assert.ok(source.includes(site), `src/app.mjs no longer formats ${site} through the locale module`);
});

test('route-table values read the same on a German and a Chinese host in different time zones', t => {
  if (process.config.variables.icu_small) {
    t.skip('this Node has small ICU, so the host locale cannot differ; the browser gate covers it');
    return;
  }
  // The route table draws the status, the leg count and the distance. The
  // distance goes through formatNumber; the status and leg count are plain
  // strings, and the route detail prints the recorded date string. Run those
  // expressions in a German host in Europe/Berlin and a Chinese host in
  // Asia/Shanghai: the values must not move with either the host locale or its
  // time zone. The host's own number formatting is read too, so a comparison
  // that can no longer fail is not mistaken for a pass.
  const script = `import('./src/i18n.mjs').then(m=>{
    const route={from:'SFO',to:'PVG',km:9877,flights:[{date:'2024-12-01'},{date:'2024-12-02'}]};
    const stamp=new Date(2026,11,12,9,5,0);
    console.log(JSON.stringify({
      zone:Intl.DateTimeFormat('en-US').resolvedOptions().timeZone,
      host:{locale:new Intl.NumberFormat().resolvedOptions().locale,number:String((10428).toLocaleString())},
      route:{status:'已飞',legs:String(route.flights.length),date:route.flights[0].date,distance:m.formatNumber(Math.round(route.km)),observed:m.formatNumber(10428)},
      dateTime:m.formatDateTime(stamp),
      expectedDateTime:new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}).format(stamp),
      clock:m.formatClock(stamp),
      expectedClock:new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false}).format(stamp)
    }));
  })`;
  const run = (locale, zone) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, LC_ALL: locale, LANG: locale, TZ: zone }, encoding: 'utf8'
  }));
  const german = run('de_DE.UTF-8', 'Europe/Berlin');
  const chinese = run('zh_CN.UTF-8', 'Asia/Shanghai');
  assert.equal(german.host.locale, 'de-DE');
  assert.equal(chinese.host.locale, 'zh-CN');
  assert.equal(german.zone, 'Europe/Berlin');
  assert.equal(chinese.zone, 'Asia/Shanghai');
  assert.notEqual(german.host.number, chinese.host.number, 'the two processes must really disagree about the host number format');
  assert.deepEqual(german.route, chinese.route, 'the route-table values must not follow the host locale or time zone');
  assert.equal(german.route.distance, '9,877');
  assert.equal(german.route.observed, '10,428');
  assert.equal(german.route.date, '2024-12-01');
  // Instants render through the product locale, not the host locale; which
  // zone an instant renders in is a pending maintainer decision (#114).
  assert.equal(german.dateTime, german.expectedDateTime);
  assert.equal(chinese.dateTime, chinese.expectedDateTime);
  assert.equal(german.clock, german.expectedClock);
  assert.equal(chinese.clock, chinese.expectedClock);
});
