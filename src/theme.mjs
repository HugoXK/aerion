// Theme preference: light / dark / system.
//
// The product opens on the paper theme. A traveller who wants the night chart
// asks for it: `dark` is an explicit choice, never the default a dark-mode
// operating system imposes on the first visit. `system` is still offered and
// follows the OS live.
//
// The first paint is decided before app modules run. The button cycles the
// preference and persists it; `window.aerionSetTheme` lets a caller set a
// preference directly (the design gates use it to inspect both themes).
const KEY = 'aerion.theme';
const root = document.documentElement;
const media = window.matchMedia?.('(prefers-color-scheme: dark)');
const options = ['light', 'dark', 'system'];
const stored = localStorage.getItem(KEY);
let preference = options.includes(stored) ? stored : 'light';

function resolve() {
  return preference === 'system' ? (media?.matches ? 'dark' : 'light') : preference;
}
function apply() {
  const resolved = resolve();
  root.dataset.theme = resolved;
  root.dataset.themePreference = preference;
  root.style.colorScheme = resolved;
  const button = document.getElementById('theme-toggle');
  if (button) {
    button.textContent = preference === 'system' ? '主题：跟随系统' : preference === 'light' ? '主题：浅色' : '主题：深色';
    button.setAttribute('aria-label', button.textContent + '，点击切换');
    button.title = '切换主题：浅色 / 深色 / 跟随系统';
  }
}
function set(next) {
  preference = options.includes(next) ? next : 'light';
  try { localStorage.setItem(KEY, preference); } catch { /* a private window may refuse storage */ }
  apply();
}
function cycle() {
  set(options[(options.indexOf(preference) + 1) % options.length]);
}
apply();
media?.addEventListener?.('change', () => { if (preference === 'system') apply(); });
document.addEventListener('DOMContentLoaded', () => {
  const button = document.getElementById('theme-toggle');
  if (!button) return;
  button.addEventListener('click', cycle);
  apply();
});
window.aerionSetTheme = set;
