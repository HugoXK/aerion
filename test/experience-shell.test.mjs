import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const html = await readFile('test/fixtures/retired/workspace.html.txt', 'utf8');
const script = await readFile('src/workspace.mjs', 'utf8');
const css = await readFile('src/style.css', 'utf8');
const nav = await readFile('src/shell/nav.mjs', 'utf8');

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
  assert.match(source, /暂未连接云端/);
  assert.match(source, /root\.dataset\.state='ready'/);
  assert.match(source, /观测 '\+data\.latestMonth/);
  assert.match(source, /数据延迟 '\+\(lag==null\?'未知':lag\+' 个月'\)/);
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
  assert.match(script, /applyWorld\(page\)/);
  assert.match(script, /window\.addEventListener\('hashchange',route\)/);
  assert.match(nav, /link\.dataset\.navWorld === world\.id \? 'page' : 'false'/);
  assert.match(nav, /link\.dataset\.navPage === page \? 'page' : 'false'/);
});

test('the shell carries six worlds, an account menu, a sub-tab strip and a palette', () => {
  assert.match(html, /<nav class="world-nav" aria-label="主导航">/);
  for (const world of ['journey', 'atlas', 'logbook', 'hangar', 'explore', 'passport']) {
    assert.match(html, new RegExp(`href="#/${world}" data-nav-world="${world}"`));
  }
  assert.match(html, /<details class="account" id="account-menu">/);
  assert.match(html, /<nav class="subtabs" id="subtabs" aria-label="二级导航" hidden>/);
  assert.match(html, /<dialog class="palette" id="command-palette" aria-label="命令面板">/);
  assert.match(html, /id="palette-open"[^>]*aria-haspopup="dialog"/);
  assert.match(html, /id="palette-input"[^>]*type="search"/);
  for (const page of ['coverage', 'knowledge', 'billing', 'settings']) {
    assert.match(html, new RegExp(`href="#/${page}" data-nav-page="${page}"`));
  }
});

test('the phone tab bar carries five worlds and never Explore', () => {
  const start = html.indexOf('<nav class="tabbar"');
  const tabbar = html.slice(start, html.indexOf('</nav>', start));
  assert.ok(start > 0);
  assert.match(tabbar, /aria-label="底部导航"/);
  assert.equal((tabbar.match(/data-nav-world=/g) || []).length, 5);
  assert.doesNotMatch(tabbar, /data-nav-world="explore"/);
  assert.match(css, /\.tabbar \{ display: none; \}/);
  assert.match(css, /@media \(max-width: 760px\) \{[^}]*\.world-nav \{ display: none; \}/s);
});

test('the account menu is a native disclosure with an honest name', () => {
  assert.match(html, /<summary aria-label="账户与设置" aria-expanded="false">账户<\/summary>/);
  assert.match(nav, /menu\.addEventListener\('toggle', sync\)/);
  assert.match(nav, /event\.key !== 'Escape'/);
  assert.match(nav, /menu\.open && !menu\.contains\(event\.target\)/);
});
