// Theme preference: system / light / dark.
//
// The first paint is decided before app modules run. The button cycles the
// preference and persists it; the system mode follows the OS live.
const KEY = 'aerion.theme';
const root = document.documentElement;
const media = window.matchMedia?.('(prefers-color-scheme: dark)');
const options = ['system', 'light', 'dark'];
let preference = localStorage.getItem(KEY) || 'system';
if (!options.includes(preference)) preference = 'system';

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
    button.title = '切换主题：跟随系统 / 浅色 / 深色';
  }
}
function cycle() {
  preference = options[(options.indexOf(preference) + 1) % options.length];
  localStorage.setItem(KEY, preference);
  apply();
}
apply();
media?.addEventListener?.('change', () => { if (preference === 'system') apply(); });
document.addEventListener('DOMContentLoaded', () => {
  const button = document.getElementById('theme-toggle');
  if (!button) return;
  button.addEventListener('click', cycle);
  apply();
});
