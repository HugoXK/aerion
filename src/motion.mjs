// Motion is an accent, never a carrier of meaning.
//
// Every state this module animates is also written in text, and
// prefers-reduced-motion collapses all of it to an instant change. The scroll
// reveal is pure CSS (animation-timeline: view()), so a browser without it
// simply shows the final state and nothing is ever hidden by a script that
// failed to run.

import { formatNumber } from './i18n.mjs';

const root = document.documentElement;
const reduceQuery = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;

export const reducedMotion = () => Boolean(reduceQuery?.matches);

// A route change cross-fades through the View Transitions API when the browser
// has it. `data-view-transition` on the root says a transition is in flight, so
// a caller — and the design gates — can wait for the settled frame instead of
// measuring a mid-transition one.
//
// A route change can arrive while a transition is still in flight, and the two
// cases must not be confused. Before the pending update callback has run, the
// newest state replaces the one the transition captured — otherwise the older
// route would be applied last and the page would disagree with the address bar.
// Once the callback has run the fade is only playing, so the newest state is
// applied at once and the fade is simply dropped.
let active = null;
export function withViewTransition(update) {
  if (reducedMotion() || typeof document.startViewTransition !== 'function') { update(); return; }
  if (active) {
    if (!active.ran) active.pending = update;
    else update();
    return;
  }
  const slot = { pending: update, ran: false };
  let transition;
  try {
    transition = document.startViewTransition(() => {
      slot.ran = true;
      slot.pending();
    });
  } catch {
    update();
    return;
  }
  active = slot;
  root.dataset.viewTransition = 'active';
  const settle = () => {
    if (active !== slot) return;
    active = null;
    delete root.dataset.viewTransition;
    // A transition that was skipped before its callback ran must still leave
    // the newest state on the page.
    if (!slot.ran) {
      slot.ran = true;
      slot.pending();
    }
  };
  // `ready` rejects when a transition is skipped or the callback throws: that
  // is the expected end of a dropped fade, not an error to report.
  transition.ready?.catch(() => {});
  transition.finished?.then(settle, settle);
  // A background tab can leave `finished` pending; the flag must never outlive
  // the fade, or a caller would wait for a frame that already settled.
  setTimeout(settle, 1200);
}

// A readout counts from its previous value to the new one. The final text is
// always the real number: the animation only changes how it arrives, and a
// hidden tab or a dropped frame still ends on the exact value.
const lastValue = new Map();
export function countUp(node, value, key) {
  const target = Number(value);
  const id = key || node.dataset.countKey || node.textContent;
  const previous = lastValue.get(id);
  lastValue.set(id, target);
  const text = Number.isFinite(target) ? formatNumber(Math.round(target)) : String(value ?? '');
  if (!Number.isFinite(target) || previous === target || reducedMotion()) { node.textContent = text; return; }
  const from = Number.isFinite(previous) ? previous : 0;
  const duration = 520;
  const started = performance.now();
  const finish = () => { node.textContent = text; };
  const step = now => {
    const t = Math.min(1, (now - started) / duration);
    node.textContent = formatNumber(Math.round(from + (target - from) * (1 - Math.pow(1 - t, 3))));
    if (t < 1) requestAnimationFrame(step); else finish();
  };
  node.textContent = formatNumber(Math.round(from));
  requestAnimationFrame(step);
  setTimeout(finish, duration + 160);
}

// A collection that has just been unlocked gets one stamp. The state itself is
// written as a word on the exhibit and in the collection history, so the stamp
// never carries the meaning — it only marks the moment.
const lastState = new Map();
export function stampUnlocks(scope) {
  const fresh = [];
  for (const node of scope.querySelectorAll('[data-entity-key]')) {
    const key = node.dataset.entityKey, state = node.dataset.entityState;
    if (!key) continue;
    const before = lastState.get(key);
    lastState.set(key, state);
    if (before && before !== state && state === 'flown') { node.dataset.unlock = 'new'; fresh.push(node); }
  }
  return fresh;
}
