// The Explore surface: the wishlist, the hand-off of a goal to the research
// agent, and the gap-to-agent entry the Hangar and the gap finder use.
//
// It reads the archive through `window.aerionState()` and writes through
// `window.aerionWishlist`, so the wishlist behaves the same with and without
// the workspace service. Nothing here invents an agent result: a goal is only
// ever written into the research form, and the traveller still creates the
// task.
import { activeAircraftRegistry, activeAirlineRegistry } from './domain/registry.mjs';
import {
  WISH_CABIN_LABELS,
  WISH_KINDS,
  WISH_KIND_LABELS,
  WISH_STATE_LABELS,
  canonicalWishCode,
  wishState,
  wishStateText,
  wishSummary,
} from './domain/wishes.mjs';
import { byId } from './shell/dom.mjs';
import { resolveRoute } from './shell/worlds.mjs';

// A wish reuses the four personal states the rest of the product already
// stamps, so a wish can never invent a fifth vocabulary: achieved reads as a
// confirmed leg, pending as a leg that is not confirmed yet, open as "the
// ledger says nothing about it".
const STATE_STAMPS = Object.freeze({ achieved: 'flown', pending: 'pending', open: 'missing' });

const node = (tag, text, cls) => {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (cls) element.className = cls;
  return element;
};
const say = message => {
  const line = byId('explore-status');
  if (line) line.textContent = message;
};
const button = (text, run, cls) => {
  const element = node('button', text, cls || 'secondary');
  element.type = 'button';
  element.onclick = async () => {
    element.disabled = true;
    try {
      await run();
    } catch (error) {
      say(error.message);
    } finally {
      element.disabled = false;
    }
  };
  return element;
};

const archive = () => window.aerionState?.() || {};

const entityLabel = entity =>
  entity.name || [entity.manufacturer, entity.family].filter(Boolean).join(' ') || entity.code;

/** The display name of a wished entity, or '' when the active registry does not know the code. */
export function wishEntityName(kind, code) {
  if (kind === 'cabin') return WISH_CABIN_LABELS[String(code || '').toUpperCase()] || '';
  if (kind === 'airport') return window.aerionAirports?.get(code)?.[1] || '';
  // The registry lookups resolve an alias, so a wish typed as `788` names the
  // same exhibit the Hangar shows for `B788`.
  const entity = kind === 'aircraft' ? activeAircraftRegistry().type(code) : activeAirlineRegistry().airline(code);
  return entity ? entityLabel(entity) : '';
}

function goalTitle(goal) {
  const name = goal.name || wishEntityName(goal.kind, goal.code);
  return '研究 ' + (name ? name + '（' + goal.code + '）' : goal.code) + ' 的可体验航段';
}

/**
 * Write a goal into the research form and move the traveller to it. The form
 * is never submitted here: a research task is created by the traveller, so the
 * hand-off can never start a run on its own.
 */
export function prefillResearch(goal) {
  const form = byId('research-form');
  if (!form || !goal?.code) return false;
  // The form is filled with the canonical code, so a wish typed as an alias
  // (`788`) still creates a task the runtime can match.
  const code = canonicalWishCode(goal.kind, goal.code) || String(goal.code).trim().toUpperCase();
  if (goal.kind === 'aircraft' && form.elements.targetVariant) form.elements.targetVariant.value = code;
  if (goal.kind === 'airline' && form.elements.targetAirline) form.elements.targetAirline.value = code;
  if (goal.kind === 'cabin' && form.elements.cabin) form.elements.cabin.value = code;
  if (goal.kind === 'airport' && form.elements.origins) {
    const origins = form.elements.origins.value.split(/[\s,，]+/).filter(Boolean);
    if (!origins.includes(code)) origins.push(code);
    form.elements.origins.value = origins.join(' ').slice(0, 120);
  }
  if (form.elements.title) form.elements.title.value = goal.title || goalTitle({ ...goal, code });
  window.aerionPendingGoal = { ...goal, code };
  if (resolveRoute(location.hash).page === 'research') applyPendingGoal();
  else location.hash = '#/research';
  return true;
}

/** Focus the prefilled goal once the router has mounted the research page. */
export function applyPendingGoal() {
  const goal = window.aerionPendingGoal;
  if (!goal) return;
  window.aerionPendingGoal = null;
  const form = byId('research-form');
  if (!form) return;
  say(
    '已把「' + (WISH_KIND_LABELS[goal.kind] || '目标') + ' ' + goal.code + '」写入研究任务，核对后创建。' +
      (window.aerionService ? '' : '研究服务未启动时无法执行；心愿单与本地任务不依赖服务。'),
  );
  form.scrollIntoView({ block: 'start' });
  form.elements.title?.focus();
}

export function wishCard(wish, flights) {
  const derived = wishState(wish, flights);
  const name = wishEntityName(wish.kind, wish.code);
  const card = node('article', undefined, 'wish-card');
  card.dataset.state = derived.state;
  card.append(node('p', (WISH_KIND_LABELS[wish.kind] || wish.kind) + ' · ' + wish.code, 'eyebrow'));
  card.append(node('h3', name || '未知实体'));
  if (!name) card.append(node('p', '当前分类不包含这个代码；心愿照常保留，状态只按档案计算。', 'muted'));
  const line = node('p', undefined, 'wish-state');
  line.append(
    node('span', WISH_STATE_LABELS[derived.state], 'state state-' + (STATE_STAMPS[derived.state] || 'missing')),
    ' ' + wishStateText(derived),
  );
  card.append(line);
  if (wish.note) card.append(node('p', wish.note, 'muted'));
  const tools = node('div', undefined, 'tools');
  tools.append(
    button('交给 Agent 研究', () => {
      prefillResearch({ kind: wish.kind, code: wish.code, name });
    }),
    button('删除', async () => {
      await window.aerionWishlist?.remove(wish.id);
    }),
  );
  card.append(tools);
  return card;
}

export function renderWishlist() {
  const root = byId('wish-list');
  if (!root) return;
  const state = archive();
  const flights = state.flights || [];
  // Newest first, so a wish written today is the first thing the traveller sees.
  const wishes = [...(state.wishes || [])].sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  const summary = wishSummary(wishes, flights);
  const count = byId('wishlist-count');
  if (count) {
    count.textContent = summary.total
      ? '共 ' + summary.total + ' 个 · 已达成 ' + summary.achieved + ' · 待确认 ' + summary.pending + ' · 未达成 ' + summary.open
      : '还没有心愿';
  }
  root.replaceChildren(...wishes.map(wish => wishCard(wish, flights)));
  if (!wishes.length) {
    root.append(
      node(
        'p',
        '还没有心愿。写下想飞的机型、想体验的航司、想去的机场或想坐一次的舱位；心愿不会解锁任何收藏。',
        'muted wish-empty',
      ),
    );
  }
}

function fillWishCodes(kind) {
  const list = byId('wish-code-list');
  const input = byId('wish-code');
  if (!list || !input) return;
  input.placeholder = { aircraft: 'B78X', airline: 'CX', airport: 'PVG', cabin: 'J' }[kind] || '';
  if (kind === 'cabin') {
    list.replaceChildren(...Object.entries(WISH_CABIN_LABELS).map(([code, label]) => new Option(label, code)));
    return;
  }
  // An airport code is checked against the airport table on submit instead of
  // being offered from a nine-thousand-entry list: the table is complete, so a
  // code it does not know is a typo rather than an entity outside the
  // denominator. Aircraft and airline codes stay free, because the registry is
  // a curated denominator and not the world.
  if (kind === 'airport') {
    list.replaceChildren();
    return;
  }
  const registry = kind === 'aircraft' ? activeAircraftRegistry() : activeAirlineRegistry();
  list.replaceChildren(
    ...registry.entities
      .filter(entity => entity.included !== false)
      .map(entity => new Option(entityLabel(entity), entity.code)),
  );
}

export function mountWishlist() {
  const form = byId('wish-form');
  if (!form) return;
  fillWishCodes(form.elements.kind?.value || 'aircraft');
  form.elements.kind?.addEventListener('change', () => fillWishCodes(form.elements.kind.value));
  form.onsubmit = async event => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(form));
    const code = String(data.code || '').trim().toUpperCase();
    if (data.kind === 'airport' && window.aerionAirports && !window.aerionAirports.has(code)) {
      say('机场表里没有「' + code + '」，请填写三字码。');
      return;
    }
    try {
      const added = await window.aerionWishlist?.add({ kind: data.kind, code, note: data.note });
      if (added) {
        form.reset();
        fillWishCodes(form.elements.kind.value);
        say('');
      } else if (!window.aerionWishlist) say('心愿单当前不可用：档案尚未载入。');
    } catch (error) {
      say(error.message);
    }
  };
}

/** Add a wish from anywhere (a gap row, an exhibit) without opening the form. */
export async function addWish(goal) {
  return Boolean(await window.aerionWishlist?.add(goal));
}

export { WISH_KINDS, WISH_KIND_LABELS };
