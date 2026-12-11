import { snapshotView, validateSnapshot } from './profile-schema.mjs';

const el = (tag, text, cls) => {
  const node = document.createElement(tag);
  node.textContent = text;
  if (cls) node.className = cls;
  return node;
};
const summary = document.getElementById('summary');
const collections = document.getElementById('collections');
const message = document.getElementById('message');

try {
  const response = await fetch('profile.json', { cache: 'no-cache' });
  if (!response.ok) throw new Error('未发布公开档案');
  const dto = validateSnapshot(await response.json());
  const view = snapshotView(dto);
  for (const item of view.summary) {
    const card = el('div', '', 'metric');
    card.append(el('span', item.label), el('strong', item.value.toLocaleString()));
    summary.append(card);
  }
  for (const collection of view.collections) {
    const cards = el('div', '', 'cards');
    for (const row of collection.rows) cards.append(el('div', `${row.code} · ${row.count}`, 'collection'));
    collections.append(el('h3', collection.label), cards);
  }
  message.textContent = '公开聚合统计 · Aerion';
} catch (error) {
  summary.replaceChildren();
  collections.replaceChildren();
  message.textContent = error.code === 'revoked_snapshot' ? error.message : `公开档案不可用：${error.message}`;
  message.dataset.error = error.code || 'invalid_snapshot';
}
