import { versionLabel } from './domain/freshness.mjs';
import { snapshotView, validateSnapshot } from './profile-schema.mjs';
import { formatDateTime, formatNumber, formatPercent } from './i18n.mjs';

const el = (tag, text, cls) => {
  const node = document.createElement(tag);
  node.textContent = text;
  if (cls) node.className = cls;
  return node;
};
const summary = document.getElementById('summary');
const coverage = document.getElementById('coverage');
const collections = document.getElementById('collections');
const message = document.getElementById('message');
const notes = document.getElementById('notes');
const footer = document.getElementById('footer');

function clear() {
  summary.replaceChildren();
  coverage.replaceChildren();
  collections.replaceChildren();
  notes.textContent = '';
  footer.textContent = '';
}

try {
  const response = await fetch('profile.json', { cache: 'no-cache' });
  if (!response.ok) throw new Error('未发布公开档案');
  const dto = validateSnapshot(await response.json());
  const view = snapshotView(dto);
  document.getElementById('profile-title').textContent = view.heading;
  for (const item of view.summary) {
    const card = el('div', '', 'metric');
    card.append(el('span', item.label), el('strong', formatNumber(item.value)));
    summary.append(card);
  }
  const coverageBlock = el('section', '', 'profile-coverage');
  coverageBlock.append(el('h2', '收藏覆盖'));
  for (const item of view.coverage) {
    const row = el('div', '', 'coverage-row');
    const head = el('div', '', 'coverage-head');
    head.append(el('strong', item.label), el('small', `${formatNumber(item.seen)} / ${formatNumber(item.total)}`));
    const meter = el('div', '', 'coverage-meter');
    meter.setAttribute('aria-hidden', 'true');
    const seen = el('span', '', 'coverage-meter-covered');
    seen.style.width = item.percent ? `${item.percent * 100}%` : '0%';
    meter.append(seen);
    row.append(head, meter, el('p', `${formatPercent(item.percent)} 的分类已飞过`, 'muted'));
    coverageBlock.append(row);
  }
  coverage.append(coverageBlock);
  for (const collection of view.collections) {
    const block = el('section', '', 'profile-collection');
    block.append(el('h2', collection.label));
    const cards = el('div', '', 'cards');
    for (const row of collection.rows) {
      const card = el('div', '', 'collection');
      card.append(el('b', row.code), el('small', `${formatNumber(row.count)} 段`));
      cards.append(card);
    }
    if (!collection.rows.length) cards.append(el('p', '尚无记录', 'muted'));
    block.append(cards);
    collections.append(block);
  }
  notes.textContent = view.notes.join(' ');
  footer.textContent = `${versionLabel(dto.taxonomyVersion)} · 生成于 ${formatDateTime(dto.generatedAt)} · 内容一致性哈希 ${dto.signature.slice(0, 12)}…`;
  message.textContent = '内容一致性哈希校验通过 · 公开聚合统计';
} catch (error) {
  clear();
  message.textContent = error.code === 'revoked_snapshot' ? error.message : `公开档案不可用：${error.message}`;
  message.dataset.error = error.code || 'invalid_snapshot';
}
