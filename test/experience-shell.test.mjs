import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const html = await readFile('src/index.html', 'utf8');
const script = await readFile('src/workspace.mjs', 'utf8');
const css = await readFile('src/style.css', 'utf8');

test('the shell exposes one persistent context band', () => {
  assert.match(html, /<div class="workspace-context" id="workspace-context" data-state="loading" aria-label="工作区状态">/);
  assert.match(html, /<p class="context-status" role="status" aria-live="polite">/);
  assert.match(html, /<span id="context-mode">正在读取工作区…<\/span>/);
  assert.match(html, /id="context-observation"/);
  assert.match(html, /id="context-updated"/);
  assert.match(html, /id="context-refresh"[^>]*type="button"/);
  assert.match(html, /class="context-link"[^>]*href="#\/coverage"|href="#\/coverage"[^>]*class="context-link"/);
  assert.ok(html.indexOf('id="workspace-context"') < html.indexOf('<main id="main-content"'), 'the band sits above the page content');
});

test('the shell keeps skip navigation and a no-script fallback', () => {
  assert.match(html, /<a class="skip-link" href="#main-content">/);
  assert.match(html, /<main id="main-content" tabindex="-1">/);
  assert.match(html, /<noscript><p class="noscript">/);
  assert.match(html, /JavaScript/);
  assert.match(css, /\.noscript\{/);
});

test('the context band reports every mode without inventing data', () => {
  const start = script.indexOf('async function loadContext');
  const end = script.indexOf('const capabilityLabels=', start);
  const source = script.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.match(source, /root\.dataset\.state='loading'/);
  assert.match(source, /root\.dataset\.state='static'/);
  assert.match(source, /无服务端观测数据/);
  assert.match(source, /root\.dataset\.state='ready'/);
  assert.match(source, /观测 '\+data\.latestMonth/);
  assert.match(source, /源检索滞后 '\+\(lag==null\?'未知':lag\+' 个月'\)/);
  assert.match(source, /root\.dataset\.state='unknown'/);
  assert.match(source, /观测状态未知/);
  assert.doesNotMatch(source, /Math\.random|setInterval|fake/i);
});

test('refresh is wired and disabled while loading', () => {
  assert.match(script, /\$\('context-refresh'\)\.onclick=loadContext/);
  assert.match(script, /if\(refresh\)refresh\.disabled=true/);
  assert.match(script, /if\(refresh\)refresh\.disabled=false/);
  assert.match(script, /^loadContext\(\);/m);
});

test('loading, static and unknown states are visually distinct beyond colour', () => {
  assert.match(css, /\.workspace-context\{[^}]*border-left:3px solid/);
  assert.match(css, /\.workspace-context\[data-state=static\]\{[^}]*border-left-style:dashed/);
  assert.match(css, /\.workspace-context\[data-state=unknown\]\{[^}]*border-left-style:dotted/);
  assert.match(css, /\.workspace-context\[data-state=loading\]\{[^}]*border-left-style:dotted/);
  assert.match(css, /\.context-status #context-mode\{[^}]*font-weight:700/);
});

test('routing keeps the document title and current link in sync', () => {
  assert.match(script, /\$\('page-title'\)\.textContent=labels\[page\];document\.title=labels\[page\]\+' · Aerion'/);
  assert.match(script, /setAttribute\('aria-current',a\.hash==='#\/'\+page\?'page':'false'\)/);
  assert.match(script, /window\.addEventListener\('hashchange',route\)/);
});
