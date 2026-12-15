// Theme preference: light / dark / system.
//
// Each edition remembers the traveller's colour preference. The journal
// and flight desk start light, the museum starts dark. The original journal
// key remains readable for returning travellers.
//
// The first paint is decided before app modules run. The button cycles the
// preference and persists it; `window.aerionSetTheme` lets a caller set a
// preference directly (the design gates use it to inspect both themes).
const KEY = 'aerion.theme';
const root = document.documentElement;
const media = window.matchMedia?.('(prefers-color-scheme: dark)');
const options = ['light', 'dark', 'system'];
const editions = ['journal', 'flight', 'museum'];
function read(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}
const editionKey = 'aerion.edition';
const savedEdition = read(editionKey);
root.dataset.edition = editions.includes(savedEdition) ? savedEdition : 'journal';
const themeKey = () => root.dataset.edition === 'journal' ? KEY : KEY + '.' + root.dataset.edition;
const stored = read(themeKey());
function preferred(value) {
  return options.includes(value) ? value : root.dataset.edition === 'museum' ? 'dark' : 'light';
}
let preference = preferred(stored);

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
  try { localStorage.setItem(themeKey(), preference); } catch { /* a private window may refuse storage */ }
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
  const dialog = document.getElementById('editions');
  const trigger = document.getElementById('edition-open');
  if (dialog && trigger) {
    const choices = dialog.querySelectorAll('[data-choice]');
    const reflect = () => {
      for (const choice of choices) {
        const selected = choice.dataset.choice === root.dataset.edition;
        choice.setAttribute('aria-pressed', String(selected));
        if (selected) {
          const name = choice.querySelector('strong').textContent;
          trigger.setAttribute('aria-label', '切换界面风格，当前为' + name);
          trigger.querySelector('span').textContent = name;
        }
      }
    };
    reflect();
    trigger.onclick = () => {
      dialog.showModal();
      dialog.querySelector('[aria-pressed=true]').focus();
    };
    for (const choice of choices) choice.onclick = () => {
      root.dataset.edition = choice.dataset.choice;
      try { localStorage.setItem(editionKey, root.dataset.edition); } catch { /* session only */ }
      preference = preferred(read(themeKey()));
      apply();
      reflect();
      dialog.close();
      window.dispatchEvent(new Event('aerion-edition'));
    };
  }
  apply();
});
window.aerionSetTheme = set;
