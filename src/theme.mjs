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
  // The theme button and the edition picker are two controls that happen to
  // share this module; neither is allowed to take the other down with it.
  const button = document.getElementById('theme-toggle');
  if (button) button.addEventListener('click', cycle);
  const dialog = document.getElementById('editions');
  const trigger = document.getElementById('edition-open');
  if (dialog && trigger) {
    const choices = [...dialog.querySelectorAll('[data-choice]')];
    const label = choice => choice.querySelector('strong')?.textContent || '';
    const reflect = () => {
      for (const choice of choices) {
        const selected = choice.dataset.choice === root.dataset.edition;
        choice.setAttribute('aria-checked', String(selected));
        // One stop in the tab order: the checked radio. The arrows move within
        // the group, as a radiogroup is expected to behave.
        choice.tabIndex = selected ? 0 : -1;
        if (selected) {
          trigger.setAttribute('aria-label', '切换界面风格，当前为' + label(choice));
          const text = trigger.querySelector('span');
          if (text) text.textContent = label(choice);
        }
      }
    };
    const choose = (choice, { close = true } = {}) => {
      if (!choice) return;
      root.dataset.edition = choice.dataset.choice;
      try { localStorage.setItem(editionKey, root.dataset.edition); } catch { /* session only */ }
      preference = preferred(read(themeKey()));
      apply();
      reflect();
      if (close) dialog.close();
      window.dispatchEvent(new Event('aerion-edition'));
    };
    reflect();
    trigger.onclick = () => {
      dialog.showModal();
      dialog.querySelector('[aria-checked=true]')?.focus();
    };
    for (const choice of choices) {
      choice.onclick = () => choose(choice);
      choice.onkeydown = event => {
        const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0;
        if (!step) return;
        event.preventDefault();
        // An arrow key moves the selection inside the open dialog, as a
        // radiogroup does; Enter and a click commit and close.
        const next = choices[(choices.indexOf(choice) + step + choices.length) % choices.length];
        choose(next, { close: false });
        next.focus();
      };
    }
  }
  apply();
});
window.aerionSetTheme = set;
