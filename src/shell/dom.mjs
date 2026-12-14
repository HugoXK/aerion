// Page mounting. The document carries the active world's section only: every
// other page is detached, so the DOM budget measures what the user is looking
// at instead of the whole application, and a deep link never paints a page the
// user did not ask for.
//
// A detached section is never destroyed. It keeps its state, its listeners and
// its ids, so the existing renderers keep working on a page the user cannot see
// yet, and the registry below resolves an id whether or not its section is in
// the document.
const sections = [];
const ids = new Map();

function register() {
  if (sections.length) return;
  for (const section of document.querySelectorAll('[data-page]')) {
    sections.push(section);
    for (const node of section.querySelectorAll('[id]')) if (!ids.has(node.id)) ids.set(node.id, node);
  }
}

// An id in the document, or in a detached section.
export const byId = id => ids.get(id) || document.getElementById(id);

// Every match in the document and in the detached sections.
export function queryAll(selector) {
  register();
  const found = [...document.querySelectorAll(selector)];
  for (const section of sections) if (!section.isConnected) found.push(...section.querySelectorAll(selector));
  return found;
}

export function sectionFor(page) {
  register();
  return sections.find(section => section.dataset.page.split(' ').includes(page)) || null;
}

// Attaches the page's section in its original position and detaches every other
// one. Returns the active section, or null when the route names no section.
export function showPage(page) {
  register();
  const active = sectionFor(page);
  const anchor = document.getElementById('recovery');
  const host = anchor?.parentNode || document.getElementById('main-content');
  for (const section of sections) {
    const on = section === active;
    section.hidden = !on;
    if (on && !section.isConnected) host.insertBefore(section, anchor || null);
    else if (!on && section.isConnected) section.remove();
  }
  // A control inside the page the user just left must not keep the focus.
  if (document.activeElement && !document.activeElement.isConnected) document.getElementById('main-content')?.focus();
  return active;
}
