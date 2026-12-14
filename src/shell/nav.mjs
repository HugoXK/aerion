// Shell navigation: which world the document is in, which link is current, the
// sub-tab strip and the account menu. No page content is rendered here; the
// router in workspace.mjs decides which page is shown and what it loads.
import { subtabsFor, worldOf } from './worlds.mjs';

const byId = id => document.getElementById(id);

function renderSubtabs(page, world) {
  const strip = byId('subtabs');
  if (!strip) return;
  const tabs = subtabsFor(page);
  strip.hidden = !tabs.length;
  if (!tabs.length) {
    strip.replaceChildren();
    return;
  }
  strip.setAttribute('aria-label', world.label + ' · 二级导航');
  strip.replaceChildren(...tabs.map(tab => {
    const link = document.createElement('a');
    link.href = tab.href;
    link.textContent = tab.label;
    link.dataset.navPage = tab.page;
    return link;
  }));
}

export function closeAccount() {
  const menu = byId('account-menu');
  if (menu?.open) menu.open = false;
}

// Marks the document with its world and surface, marks the current link in
// every navigation (brand row, tab bar, sub-tabs, account menu) and closes the
// account menu. `aria-current` is set to the string "false" rather than removed
// so a stylesheet can never depend on the attribute being absent.
export function applyWorld(page) {
  const world = worldOf(page);
  const root = document.documentElement;
  root.dataset.world = world.id;
  root.dataset.surface = world.surface;
  renderSubtabs(page, world);
  for (const link of document.querySelectorAll('[data-nav-world]')) {
    link.setAttribute('aria-current', link.dataset.navWorld === world.id ? 'page' : 'false');
  }
  for (const link of document.querySelectorAll('[data-nav-page]')) {
    link.setAttribute('aria-current', link.dataset.navPage === page ? 'page' : 'false');
  }
  closeAccount();
  return world;
}

// A native <details> is the account menu: it opens with the keyboard, works
// without JavaScript and needs no focus trap. The script only adds the two
// behaviours a disclosure lacks — Escape closes it and a click elsewhere closes
// it — and keeps aria-expanded in step with the open state.
export function mountAccountMenu() {
  const menu = byId('account-menu');
  if (!menu) return;
  const summary = menu.querySelector('summary');
  const sync = () => summary?.setAttribute('aria-expanded', String(menu.open));
  menu.addEventListener('toggle', sync);
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !menu.open) return;
    menu.open = false;
    summary?.focus();
  });
  document.addEventListener('pointerdown', event => {
    if (menu.open && !menu.contains(event.target)) menu.open = false;
  });
  sync();
}
