import { glyph } from './lounge.mjs';
import { t } from './messages.mjs';

// Native popovers provide light dismiss and Escape without a document trap.
// Keep the original selects as the fallback on older webviews.
export function preferences(scope) {
  const scene = document.getElementById('scene');
  const language = document.getElementById('language');
  try {
    const saved = localStorage.getItem('aerion.scene');
    if (['day', 'night', 'dusk'].includes(saved)) scene.value = saved;
  } catch {}
  scope.listen(scene, 'change', (event) => {
    if (event.detail === 'storage') return;
    try {
      if (scene.value === 'auto') localStorage.removeItem('aerion.scene');
      else localStorage.setItem('aerion.scene', scene.value);
    } catch {}
  });
  scope.listen(window, 'storage', (event) => {
    if (event.key !== 'aerion.scene' && event.key !== null) return;
    if (event.storageArea !== localStorage) return;
    scene.value = ['day', 'night', 'dusk'].includes(event.newValue) ? event.newValue : 'auto';
    scene.dispatchEvent(new CustomEvent('change', { detail: 'storage' }));
  });
  if (!HTMLElement.prototype.showPopover) return () => {};
  const refresh = [];
  for (const select of [language, scene]) {
    const isScene = select === scene;
    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.id = select.id + '-trigger';
    trigger.className = 'preference';
    const panel = document.createElement('div');
    panel.id = select.id + '-choices';
    panel.popover = 'auto';
    panel.className = 'choices';
    panel.setAttribute('role', 'group');
    trigger.popoverTargetElement = panel;
    select.before(trigger, panel);
    select.hidden = true;
    if (isScene) document.querySelector('label[for=scene]').hidden = true;
    const choices = Array.from(select.options, (option) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.value = option.value;
      const icon = option.value === 'auto' ? 'auto' : isScene ? option.value : 'language';
      const text = document.createElement('span');
      button.append(glyph(icon), text, glyph('check'));
      panel.append(button);
      scope.listen(button, 'click', () => {
        panel.hidePopover();
        trigger.focus({ preventScroll: true });
        select.value = option.value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
        update();
      });
      return { option, button, text };
    });
    function update() {
      const title = t(isScene ? '场景' : '语言');
      trigger.title = title + ' · ' + select.selectedOptions[0].textContent;
      trigger.setAttribute('aria-label', trigger.title);
      trigger.replaceChildren(glyph(isScene ? document.body.dataset.scene || 'auto' : 'language'));
      trigger.dataset.auto = String(select.value === 'auto');
      panel.setAttribute('aria-label', title);
      for (const { option, button, text } of choices) {
        text.textContent = option.textContent;
        button.setAttribute('aria-pressed', String(option.selected));
      }
    }
    function position() {
      const rect = trigger.getBoundingClientRect();
      panel.style.left = Math.max(8, Math.min(innerWidth - panel.offsetWidth - 8, rect.right - panel.offsetWidth)) + 'px';
      panel.style.top = (rect.bottom + panel.offsetHeight < innerHeight - 12
        ? rect.bottom + 8 : Math.max(8, rect.top - panel.offsetHeight - 8)) + 'px';
    }
    scope.listen(panel, 'toggle', () => {
      if (panel.matches(':popover-open')) {
        position();
        panel.querySelector('[aria-pressed=true]').focus({ preventScroll: true });
      }
    });
    scope.listen(panel, 'keydown', (event) => {
      const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
      if (!step) return;
      event.preventDefault();
      const i = choices.findIndex(({button}) => button === document.activeElement);
      choices[(i + step + choices.length) % choices.length].button.focus();
    });
    scope.listen(window, 'resize', () => { if (panel.matches(':popover-open')) position(); });
    scope.listen(window, 'scroll', () => { if (panel.matches(':popover-open')) panel.hidePopover(); });
    scope.listen(select, 'change', update);
    scope.listen(document, 'aerion-scene', update);
    refresh.push(update);
  }
  return () => refresh.forEach((update) => update());
}
