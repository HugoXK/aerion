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

test('no file in src/ formats a value with the host locale', async () => {
  const files = await sourceFiles();
  for (const expected of ['src/app.mjs', 'src/i18n.mjs', 'src/next/experience.mjs', 'src/next/main.mjs', 'src/share-card.mjs', 'src/sw.js', 'src/workspace.mjs']) {
    assert.ok(files.includes(expected), `the scan does not read ${expected}`);
  }
  for (const file of files) {
    const source = await readFile(file, 'utf8');
    assert.doesNotMatch(source, /\.toLocale(?:String|DateString|TimeString)\(\s*\)/, `${file} formats a value with the host locale`);
    // `undefined` is the host locale in disguise: Intl reads it exactly as an
    // omitted argument, so a formatter that takes it renders per machine.
    assert.doesNotMatch(source, /new Intl\.(?:NumberFormat|DateTimeFormat|RelativeTimeFormat|Collator|ListFormat|PluralRules)\(\s*(?:\)|\{|undefined\b)/, `${file} builds a formatter without a locale`);
  }
});

test('every formatter outside the locale module takes an explicit locale, and only the share card pins another', async () => {
  const users = [];
  for (const file of await sourceFiles()) {
    if (file === 'src/i18n.mjs') continue;
    if (/new Intl\.(?:NumberFormat|DateTimeFormat)\(/.test(await readFile(file, 'utf8'))) users.push(file);
  }
  assert.deepEqual(users, ['src/next/experience.mjs', 'src/next/main.mjs', 'src/share-card.mjs', 'src/workspace.mjs']);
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
  // The share card is the one exception: its copy is English, so it pins
  // en-US on purpose until the copy moves into the catalogue (#114, stage 2).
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
    "el('td',formatNumber(Math.round(route.km)))", // the atlas route table
    'formatNumber(summary.observations)', // the observed network panel
    'formatNumber(p.km)', // the annual passport card
    'formatNumber(r.km)' // the explore gap list
  ];
  for (const site of sites) assert.ok(source.includes(site), `src/app.mjs no longer formats ${site} through the locale module`);
});

test('the same route distance reads the same on a German and a Chinese host', t => {
  if (process.config.variables.icu_small) {
    t.skip('this Node has small ICU, so the host locale cannot differ; the browser gate covers it');
    return;
  }
  const script = "import('./src/i18n.mjs').then(m=>console.log(JSON.stringify({product:m.formatNumber(10428),host:String((10428).toLocaleString()),locale:new Intl.NumberFormat().resolvedOptions().locale})))";
  const run = locale => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, LC_ALL: locale, LANG: locale }, encoding: 'utf8'
  }));
  const german = run('de_DE.UTF-8');
  const chinese = run('zh_CN.UTF-8');
  assert.equal(german.locale, 'de-DE');
  assert.equal(chinese.locale, 'zh-CN');
  assert.notEqual(german.host, chinese.host, 'the two processes must really disagree about the host format');
  assert.equal(german.product, chinese.product);
  assert.equal(german.product, '10,428');
});
