// Public passport embed page. Reads the published /passport.json (forwarding a
// workspace query from this page), verifies its Ed25519 signature and
// revocation state client-side, and renders only the allow-listed public
// profile through passport-view.mjs. Signature or revocation failures show a
// typed state and no profile content. Pins are kept per browser only after
// explicit confirmation of the issuer fingerprint.
import { verifyPassport } from './passport-crypto.mjs';
import { formatDateTime, formatNumber, formatPercent } from './i18n.mjs';
import { versionLabel } from './domain/freshness.mjs';
import {
  PIN_STORAGE_KEY,
  STATE_LABELS,
  passportModel,
  pinnedFingerprints,
  unknownIssuerDetails,
  verificationState,
  withPin,
} from './passport-view.mjs';

const $ = (id) => document.getElementById(id);
const el = (tag, text, cls) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = String(text);
  if (cls) node.className = cls;
  return node;
};

const main = $('passport-main');
const statusNode = $('passport-status');
const verificationNode = $('passport-verification');
const actionNode = $('passport-action');
const bodyNode = $('passport-body');

let workspace = '';
try {
  workspace = new URLSearchParams(location.search).get('workspace') || '';
} catch {
  workspace = '';
}
let memoryPins = '';
let currentDocument = null;

function readPins() {
  try {
    return localStorage.getItem(PIN_STORAGE_KEY) || memoryPins;
  } catch {
    return memoryPins;
  }
}

function writePins(raw) {
  memoryPins = raw;
  try {
    localStorage.setItem(PIN_STORAGE_KEY, raw);
  } catch {
    /* A private window can refuse storage; the confirmed key lives for this view only. */
  }
}

function setMeta(key, content) {
  let node = document.querySelector(`meta[property="${key}"],meta[name="${key}"]`);
  if (!node) {
    node = document.createElement('meta');
    node.setAttribute(key.startsWith('og:') ? 'property' : 'name', key);
    document.head.append(node);
  }
  node.setAttribute('content', content);
}

function genericMeta() {
  const description = 'Aerion 公开航空护照：只展示经允许公开的飞行统计、月度记录与发行者验证状态。';
  document.title = 'Aerion 航空护照';
  setMeta('description', description);
  setMeta('og:title', 'Aerion 航空护照');
  setMeta('og:description', description);
  setMeta('og:url', location.href);
  setMeta('og:image', new URL('brand/icon-512.png', location.href).href);
}

function setStatus(state, error) {
  main.dataset.state = state;
  statusNode.dataset.error = String(!!error);
  statusNode.textContent = STATE_LABELS[state] || STATE_LABELS.invalid_passport;
}

function renderBlocked(state) {
  const target = ['revoked_passport', 'tampered_content', 'invalid_passport', 'unpublished', 'error'].includes(state)
    ? state
    : 'invalid_passport';
  setStatus(target, target !== 'unpublished');
  bodyNode.hidden = true;
  verificationNode.textContent = '';
  actionNode.replaceChildren();
  genericMeta();
  if (target === 'revoked_passport') verificationNode.textContent = '撤销后的护照不再展示档案内容。';
  else if (target === 'tampered_content') verificationNode.textContent = '内容与签名不匹配，可能已被修改。';
  else if (target === 'invalid_passport') verificationNode.textContent = '无法按公开护照契约解析该文档。';
  else if (target === 'unpublished') verificationNode.textContent = '该节点当前没有已发布的公开护照。';
  else verificationNode.textContent = '请检查网络连接后重试。';
  if (target === 'error' || target === 'unpublished') {
    const retry = el('button', '重新载入');
    retry.type = 'button';
    retry.onclick = () => load();
    actionNode.append(retry);
  }
}

function renderUnknownIssuer(verification) {
  const details = unknownIssuerDetails(verification);
  setStatus('unknown_issuer', true);
  bodyNode.hidden = true;
  verificationNode.textContent = '该护照由尚未确认的发行者密钥签名；确认前不显示档案内容。';
  actionNode.replaceChildren();
  genericMeta();
  document.title = STATE_LABELS.unknown_issuer + ' · Aerion 航空护照';
  const info = el('dl', undefined, 'passport-issuer');
  info.append(el('dt', '密钥 ID'), el('dd', details.keyId || '未知'), el('dt', '指纹'), el('dd', details.fingerprint || '未知'));
  const note = el(
    'p',
    details.rotation
      ? '密钥已更换：请核对新密钥指纹后再确认。确认只保存在此浏览器。'
      : '请通过可信渠道核对指纹后再确认。确认只保存在此浏览器，不会上传。',
    'muted',
  );
  const confirm = el('button', details.rotation ? '确认新密钥并查看' : '确认并记住此密钥');
  confirm.type = 'button';
  confirm.onclick = () => {
    if (!currentDocument?.passportId || !details.fingerprint) return;
    writePins(withPin(readPins(), currentDocument.passportId, details.fingerprint));
    verify(currentDocument);
  };
  actionNode.append(info, note, confirm);
}

function renderProfile(model) {
  const p = model.profile;
  setStatus(model.state, false);
  document.title = `${p.displayName}（@${p.handle}） · Aerion 航空护照`;
  $('passport-title').textContent = p.displayName;
  $('passport-handle').textContent = p.handle ? '@' + p.handle : '';
  const avatar = $('passport-avatar');
  avatar.textContent = p.avatar.initials;
  avatar.dataset.tone = p.avatar.tone;
  verificationNode.textContent =
    model.state === 'unsigned'
      ? '未签名 v3 护照仅提供内容一致性哈希，无法核对签发者或证明本人乘机。'
      : 'Ed25519 签发密钥已确认，文档内容与签名一致。航程来自个人档案，签名不能证明持有人身份或本人乘机。';
  actionNode.replaceChildren();

  const summary = $('passport-summary');
  summary.replaceChildren();
  for (const item of p.snapshot.summary) {
    const card = el('div', undefined, 'metric');
    card.append(el('span', item.label), el('strong', formatNumber(item.value)));
    summary.append(card);
  }
  $('passport-notes').textContent = p.snapshot.notes.join(' ');

  const coverage = $('passport-coverage');
  coverage.replaceChildren();
  for (const item of p.snapshot.coverage) {
    const row = el('div', undefined, 'coverage-row');
    const head = el('div', undefined, 'coverage-head');
    head.append(el('strong', item.label), el('small', `${formatNumber(item.seen)} / ${formatNumber(item.total)}`));
    const meter = el('div', undefined, 'coverage-meter');
    meter.setAttribute('aria-hidden', 'true');
    const seen = el('span', undefined, 'coverage-meter-covered');
    seen.style.width = item.percent ? `${(item.percent * 100).toFixed(1)}%` : '0%';
    meter.append(seen);
    row.append(head, meter, el('p', `${formatPercent(item.percent)} 的分类已飞过`, 'muted'));
    coverage.append(row);
  }

  const collections = $('passport-collections');
  collections.replaceChildren();
  for (const collection of p.snapshot.collections) {
    const block = el('div', undefined, 'profile-collection');
    block.append(el('h3', collection.label));
    const cards = el('div', undefined, 'cards');
    for (const row of collection.rows) {
      const card = el('div', undefined, 'collection');
      card.append(el('b', row.code), el('small', `${formatNumber(row.count)} 段`));
      cards.append(card);
    }
    if (!collection.rows.length) cards.append(el('p', '尚无记录', 'muted'));
    block.append(cards);
    collections.append(block);
  }

  const months = $('passport-months');
  months.replaceChildren();
  if (p.months.length) {
    for (const month of p.months) {
      const row = el('div', undefined, 'passport-month');
      row.append(el('b', month.month), el('span', `${formatNumber(month.flights)} 段`), el('span', `${formatNumber(month.km)} km`));
      months.append(row);
    }
  } else {
    months.append(el('p', '尚无月度记录。', 'muted'));
  }

  const issuerSection = $('passport-issuer-section');
  const issuerList = $('passport-issuer');
  issuerList.replaceChildren();
  if (p.issuer) {
    issuerSection.hidden = false;
    for (const [label, value] of [['算法', p.issuer.algorithm], ['密钥 ID', p.issuer.keyId], ['指纹', p.issuer.fingerprint]]) {
      issuerList.append(el('dt', label), el('dd', value || '未知'));
    }
  } else {
    issuerSection.hidden = true;
  }

  $('passport-footer').textContent = `${versionLabel(p.taxonomyVersion)} · 生成于 ${formatDateTime(p.generatedAt)} · 发布 ${formatDateTime(p.publishedAt)}`;
  const title = `${p.displayName}（@${p.handle}） · Aerion 航空护照`;
  const description = `${p.displayName} 的 Aerion 公开航空护照：${formatNumber(p.aggregates.flights)} 段已飞航段、${formatNumber(p.aggregates.airports)} 个机场、${formatNumber(p.aggregates.km)} km；仅公开聚合统计。`;
  setMeta('description', description);
  setMeta('og:title', title);
  setMeta('og:description', description);
  setMeta('og:url', location.href);
  setMeta('og:image', new URL('brand/icon-512.png', location.href).href);
  bodyNode.hidden = false;
}

async function verify(document) {
  currentDocument = document;
  let verification;
  try {
    verification = await verifyPassport(document, {
      pinnedFingerprints: pinnedFingerprints(readPins(), document?.passportId),
    });
  } catch {
    verification = { ok: false, code: 'invalid_passport' };
  }
  const state = verificationState(verification);
  if (state === 'unknown_issuer') {
    renderUnknownIssuer(verification);
    return;
  }
  if (state === 'valid' || state === 'unsigned') {
    const model = passportModel(document, verification);
    if (!model.profile) {
      renderBlocked('invalid_passport');
      return;
    }
    renderProfile(model);
    return;
  }
  renderBlocked(state);
}

async function load() {
  setStatus('loading', false);
  bodyNode.hidden = true;
  verificationNode.textContent = '';
  actionNode.replaceChildren();
  genericMeta();
  let response;
  try {
    const query = workspace ? '?workspace=' + encodeURIComponent(workspace) : '';
    response = await fetch('passport.json' + query, { cache: 'no-cache', credentials: 'omit' });
  } catch {
    renderBlocked('error');
    return;
  }
  if (response.status === 404) {
    renderBlocked('unpublished');
    return;
  }
  if (!response.ok) {
    renderBlocked('error');
    return;
  }
  let document;
  try {
    document = await response.json();
  } catch {
    renderBlocked('invalid_passport');
    return;
  }
  await verify(document);
}

load();
