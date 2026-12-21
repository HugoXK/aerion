// Native Atelier management for signed-v4 Circle passports (#216 Scope 2).
//
// Only the existing node endpoints are used: circle/status, circle/passport,
// circle/passport/publish and circle/passport/revoke. Verification is local
// and read-only (passport-crypto + passport-view) and never writes a pin.
import { buildSnapshot } from '../profile.mjs';
import { passportFingerprint, verifyPassport } from '../passport-crypto.mjs';
import { STATE_LABELS, passportModel, verificationState } from '../passport-view.mjs';

export const PUBLIC_FIELDS = Object.freeze([
  Object.freeze({ key: 'handle', zh: '用户名', en: 'Handle' }),
  Object.freeze({ key: 'displayName', zh: '显示名', en: 'Display name' }),
  Object.freeze({ key: 'avatarTone', zh: '头像色调', en: 'Avatar tone' }),
  Object.freeze({ key: 'monthly', zh: '按月聚合的飞行次数与估算 KM', en: 'Monthly flight counts and estimated km' }),
  Object.freeze({ key: 'aggregates', zh: '汇总统计', en: 'Totals' }),
  Object.freeze({ key: 'coverage', zh: '目录覆盖进度', en: 'Catalogue coverage' }),
  Object.freeze({ key: 'codes', zh: '机型和航司代码列表', en: 'Aircraft and operator code lists' }),
]);

export function publicFieldList(say = (zh) => zh) {
  return PUBLIC_FIELDS.map((field) => say(field.zh, field.en));
}

export const PUBLISH_KEY_LOSS = Object.freeze({
  zh: '护照由本机 Ed25519 密钥签名；密钥丢失后无法恢复。',
  en: 'The passport is signed with a device-local Ed25519 key; a lost key cannot be recovered.',
});
export const PUBLISH_EXCLUSION = Object.freeze({
  zh: '不会公开逐段日期、座位、注册号或备注。',
  en: 'Individual dates, seats, registrations and notes are not included.',
});
export const REVOKE_COPY = Object.freeze({
  zh: '撤销护照？已分享的旧文件只有在对方看到撤销后才会被拒绝；关注关系会失效。本节点的 /passport.json 和嵌入页会立即显示已撤销。',
  en: "Revoke passport? Previously shared files are only rejected after the other party has seen the revocation; follow relationships stop working. This node's /passport.json and embed page show the revocation immediately.",
});
export const ADR_CITATIONS = Object.freeze({
  publish: Object.freeze({ zh: '依据 ADR-0032 §3（第 51–58 行）、§5（第 77–83 行）', en: 'Per ADR-0032 §3 (lines 51–58), §5 (lines 77–83)' }),
  revoke: Object.freeze({ zh: '依据 ADR-0032 §6（第 84–99 行）', en: 'Per ADR-0032 §6 (lines 84–99)' }),
});

const EN_VERIFY_LABELS = Object.freeze({
  valid: 'Public passport verified',
  unsigned: 'Unsigned v3 public passport',
  unknown_issuer: 'Issuer key not confirmed',
  revoked_passport: 'This passport has been revoked',
  tampered_content: 'Content does not match its signature; refusing to display',
  invalid_passport: 'Invalid passport format; refusing to display',
  unpublished: 'No public passport published yet',
  error: 'Unable to read the public passport',
  unavailable: 'Verification unavailable: this browser cannot verify Ed25519 signatures',
});
const ZH_UNAVAILABLE = '无法校验：当前浏览器不支持 Ed25519 签名验证';

export function verificationLabel(state, say = (zh) => zh) {
  return state === 'unavailable'
    ? say(ZH_UNAVAILABLE, EN_VERIFY_LABELS.unavailable)
    : say(STATE_LABELS[state] || STATE_LABELS.error, EN_VERIFY_LABELS[state] || EN_VERIFY_LABELS.error);
}

// 404/405/501 means an older or non-Circle node: degrade honestly, never fall
// back to an unsigned publish. Only session/auth errors follow the existing
// invalidation path; a 409 unknown_issuer (revoke key missing or mismatched)
// stays a typed failure with Retry. 403 is a read-only refusal.
export function classifyProbeError(error) {
  const status = Number.isInteger(error?.status) ? error.status : 0;
  const code = typeof error?.code === 'string' ? error.code : '';
  if (code === 'auth_required' || code === 'workspace_suspended' || code === 'session_binding_changed') return 'auth';
  if (status === 401) return 'auth';
  if ([404, 405, 501].includes(status)) return 'unsupported';
  if (status === 403) return 'readonly';
  return 'error';
}

// Derive all management state from the node status question, never from client
// memory. A viewer, mirror or static archive never gets write controls.
export function deriveState(status, { canEdit = false, role = '', cryptoSupported = true } = {}) {
  const identity = status?.identity && typeof status.identity === 'object' ? status.identity : {};
  const edit = canEdit === true && role !== 'viewer';
  const published = identity.published === true;
  const revoked = Boolean(identity.revokedAt);
  const signed = published && identity.signed !== false && identity.format === 'aerion-passport-v4';
  const v3 = published && !signed;
  const handle = typeof identity.handle === 'string' ? identity.handle.trim() : '';
  const stale = status?.monthsStale === true;
  const phase = !published ? 'unpublished' : revoked ? 'revoked' : v3 ? 'legacy-v3' : 'published-v4';
  return Object.freeze({
    phase,
    identity,
    published,
    revoked,
    signed,
    v3,
    stale,
    handle,
    identityMissing: !handle,
    canEdit: edit,
    readOnly: !edit,
    canPublish: edit && !!handle,
    canRevoke: edit && published && !revoked,
    canDownload: published,
    canVerify: published && cryptoSupported === true,
  });
}

export async function probeWebCrypto(subtle = globalThis.crypto?.subtle) {
  try {
    if (!subtle || typeof subtle.importKey !== 'function') return false;
    await subtle.importKey('raw', new Uint8Array(32), { name: 'Ed25519' }, false, ['verify']);
    return true;
  } catch {
    return false;
  }
}

// Verify the fetched own document locally. The issuer key id/fingerprint must
// match the node identity key; nothing is pinned or stored. An unsigned v3
// passport maps to `unsigned` and is never labelled verified.
export async function verificationModel(document, identity, {
  cryptoSupported = true,
  verify = verifyPassport,
  fingerprintOf = passportFingerprint,
} = {}) {
  if (!cryptoSupported) {
    return { state: 'unavailable', verification: null, model: { state: 'unavailable', profile: null } };
  }
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    const verification = { ok: false, code: 'invalid_passport' };
    return { state: verificationState(verification), verification, model: passportModel(null, verification) };
  }
  try {
    const ownKey = identity?.key && typeof identity.key === 'object' ? identity.key : {};
    let pinned = [];
    if (document.format === 'aerion-passport-v4') {
      let ownFingerprint = typeof ownKey.fingerprint === 'string' && /^[0-9a-f]{64}$/.test(ownKey.fingerprint)
        ? ownKey.fingerprint
        : '';
      if (!ownFingerprint && typeof ownKey.publicKey === 'string') {
        try { ownFingerprint = fingerprintOf(ownKey.publicKey); } catch { ownFingerprint = ''; }
      }
      if (ownFingerprint) pinned = [ownFingerprint];
    }
    let verification = await verify(document, { pinnedFingerprints: pinned });
    if (document.format === 'aerion-passport-v4' && verification?.ok) {
      const ownId = typeof ownKey.keyId === 'string' ? ownKey.keyId : '';
      const ownFingerprint = typeof ownKey.fingerprint === 'string'
        ? ownKey.fingerprint
        : (typeof ownKey.publicKey === 'string' ? fingerprintOf(ownKey.publicKey) : '');
      const issuer = document.issuer && typeof document.issuer === 'object' ? document.issuer : {};
      if ((ownId && issuer.keyId !== ownId) || (ownFingerprint && verification.fingerprint !== ownFingerprint)) {
        verification = {
          ok: false,
          code: 'unknown_issuer',
          details: { keyId: String(issuer.keyId || ''), fingerprint: String(verification.fingerprint || ''), rotation: false, requiresConfirmation: true },
        };
      }
    }
    return { state: verificationState(verification), verification, model: passportModel(document, verification) };
  } catch {
    const verification = { ok: false, code: 'invalid_passport' };
    return { state: verificationState(verification), verification, model: passportModel(null, verification) };
  }
}

export function downloadFilename(identity) {
  const handle = String(identity?.handle || 'aerion').replace(/[^a-z0-9_-]+/gi, '') || 'aerion';
  return 'aerion-passport-' + handle + '.json';
}

function statusBadge(derived, say) {
  if (derived.phase === 'unpublished') return say('未发布', 'Not published');
  if (derived.phase === 'revoked') return say('已撤销', 'Revoked');
  if (derived.phase === 'legacy-v3') return say('已发布 · 未签名 v3', 'Published · unsigned v3');
  return say('已发布 · Ed25519 签名', 'Published · Ed25519 signed');
}

function publishButtonLabel(derived, say) {
  if (!derived.published) return say('发布签名护照', 'Publish signed passport');
  if (derived.v3) return say('重新发布为已签名护照', 'Re-publish as signed passport');
  if (derived.revoked) return say('重新发布签名护照', 'Re-publish signed passport');
  if (derived.stale) return say('重新发布更新', 'Re-publish to update');
  return say('重新发布签名护照', 'Re-publish signed passport');
}

export async function circlePassport(root, ctx) {
  const { el, append, say } = ctx;
  const request = typeof ctx.request === 'function' ? ctx.request : null;
  const role = typeof ctx.role === 'string' ? ctx.role : '';
  const canEdit = typeof ctx.canEdit === 'function' ? ctx.canEdit() === true : ctx.canEdit === true;
  const subtle = Object.prototype.hasOwnProperty.call(ctx, 'cryptoSubtle') ? ctx.cryptoSubtle : globalThis.crypto?.subtle;
  const cryptoSupported = await probeWebCrypto(subtle);

  const state = {
    loading: true,
    unavailable: '',
    status: null,
    document: null,
    verification: null,
    verificationStateKey: '',
    model: null,
    error: null,
    notice: '',
    busy: false,
    confirmation: null,
    focus: null,
    pendingSnapshot: null,
    derived: null,
    serverReadOnly: false,
  };
  const refs = {};
  const live = el('p', undefined, 'passport-notice');
  live.setAttribute('role', 'status');
  live.setAttribute('aria-live', 'polite');
  const content = el('div', undefined, 'passport-signed-content');
  root.replaceChildren(live, content);
  root.addEventListener?.('keydown', (event) => {
    if (event.key === 'Escape' && state.confirmation && !state.busy) {
      event.preventDefault?.();
      cancelConfirmation();
    }
  });

  const readOnlyCopy = () => say(
    '只读成员可以预览和核验护照，不能发布或撤销',
    'Viewers can preview and verify the passport but cannot publish or revoke it.',
  );
  const errorPrefix = (kind) => ({
    publish: say('发布失败：', 'Publish failed: '),
    revoke: say('撤销失败：', 'Revoke failed: '),
    load: say('无法读取签名护照状态：', 'Unable to read signed passport status: '),
    verify: say('核验失败：', 'Verification failed: '),
    download: say('下载失败：', 'Download failed: '),
  }[kind] || say('操作失败：', 'Action failed: '));

  function render() {
    live.textContent = state.error ? state.error.message : (state.notice || '');
    live.dataset.error = String(Boolean(state.error));
    const nodes = [];
    for (const key of Object.keys(refs)) delete refs[key];
    if (state.unavailable) {
      const box = el('section', undefined, 'passport-unavailable');
      box.dataset.state = 'unavailable';
      box.dataset.reason = state.unavailable;
      box.append(el('p', state.unavailable === 'no-node'
        ? say('未连接正式节点（离线或静态模式），签名护照的发布、核验和撤销不可用。本地预览和下载仍可使用。',
          'Not connected to a hosted node (offline or static mode); signed passport publishing, verification and revocation are unavailable. Local preview and download remain available.')
        : state.unavailable === 'readonly'
          ? readOnlyCopy()
          : say('当前节点不支持签名护照接口；不会伪造签名，也不会回退到未签名发布。本地预览和下载仍可使用。',
            'This node does not support the signed passport endpoints. No signature is fabricated and no unsigned publish fallback is used. Local preview and download remain available.'), 'muted'));
      if (state.error) nodes.push(errorBox());
      nodes.push(box);
    } else if (state.loading && !state.status) {
      const loading = el('p', say('正在读取签名护照状态…', 'Loading signed passport status…'), 'muted passport-loading');
      loading.dataset.state = 'loading';
      nodes.push(loading);
      if (state.error) nodes.push(errorBox());
    } else if (state.derived) {
      const derived = state.derived;
      const section = el('section', undefined, 'passport-signed');
      section.dataset.state = derived.phase;
      const head = el('div', undefined, 'passport-status');
      head.dataset.state = derived.phase;
      head.append(el('strong', statusBadge(derived, say)));
      const identity = derived.identity;
      if (identity.handle) head.append(el('small', say('用户名 ', 'Handle ') + identity.handle));
      if (identity.passportId) head.append(el('small', say('护照 ', 'Passport ') + String(identity.passportId).slice(0, 13) + '…'));
      if (identity.publishedAt) head.append(el('small', say('发布时间 ', 'Published ') + identity.publishedAt));
      if (identity.revokedAt) head.append(el('small', say('撤销时间 ', 'Revoked ') + identity.revokedAt));
      if (derived.published) {
        const key = identity.key && typeof identity.key === 'object' ? identity.key : (identity.issuer || {});
        if (derived.signed) {
          head.append(el('small', say('Ed25519 签名 ', 'Ed25519 signature ') + String(identity.signature || '').slice(0, 12) + '…'));
          head.append(el('small', say('密钥 ', 'Key ') + String(key.keyId || '').replace(/^pk_/, '').slice(0, 10) + '…'));
          head.append(el('small', say('指纹 ', 'Fingerprint ') + String(key.fingerprint || '').slice(0, 12) + '…'));
        } else {
          head.append(el('small', say('未签名 v3 · 内容一致性哈希 ', 'Unsigned v3 · content-consistency hash ') + String(identity.signature || '').slice(0, 12) + '…'));
          head.append(el('p', say('旧版 v3 文档仅由内容一致性哈希校验，不验证身份；重新发布可升级为已签名 v4（ADR-0032 §8，第 109–117 行）。',
            'Legacy v3 documents use only a content-consistency hash and do not verify identity; re-publish to upgrade to signed v4 (ADR-0032 §8, lines 109–117).'), 'muted passport-legacy-note'));
        }
      }
      if (derived.stale) head.append(el('p', say('有新的已飞航段，重新发布可更新月度聚合。', 'New flown legs exist; re-publish to update the monthly totals.'), 'muted passport-stale-note'));
      if (derived.readOnly) head.append(el('p', readOnlyCopy(), 'passport-readonly'));
      if (derived.identityMissing) {
        head.append(el('p', say('发布签名护照前需要先设置用户名（handle）。', 'A handle is required before signed publishing.'), 'passport-warning'));
      }
      section.append(head);

      // D2: identity/handle is managed only in classic, never inline here.
      const identityNote = el('div', undefined, 'passport-identity-notice');
      identityNote.append(
        el('span', derived.identityMissing
          ? say('身份与用户名只读：请在经典界面管理用户名和身份。', 'Identity and handle are read-only here: manage them in the classic interface.')
          : say('身份与用户名由经典界面管理（只读提示）。', 'Identity and handle are managed in the classic interface (read-only note).')),
        ctx.link(say('管理身份与用户名 (Classic)', 'Manage identity and handle (Classic)'), ctx.classicIdentityHref),
      );
      section.append(identityNote);
      const legacyNote = el('div', undefined, 'passport-legacy-bridge');
      legacyNote.append(
        el('span', say('旧版 v3 公开档案仍由经典界面管理。', 'Legacy v3 public profile management stays in the classic interface.')),
        ctx.link(say('管理旧版 v3 公开档案 (Classic)', 'Manage legacy v3 public profile (Classic)'), ctx.classicLegacyHref),
      );
      section.append(legacyNote);

      const actions = el('div', undefined, 'action-row passport-actions');
      const publishDisabled = !derived.canPublish || state.busy;
      const publish = el('button', publishButtonLabel(derived, say), 'passport-publish' + (publishDisabled ? '' : ' primary'));
      publish.type = 'button';
      publish.disabled = publishDisabled;
      publish.setAttribute('aria-expanded', String(state.confirmation === 'publish'));
      publish.onclick = () => { if (!state.busy && !publish.disabled) openConfirmation('publish'); };
      refs.publish = publish;

      const download = el('button', say('下载护照文件', 'Download passport file'), 'passport-download');
      download.type = 'button';
      download.disabled = !derived.published || state.busy;
      download.onclick = () => { if (!state.busy && !download.disabled) downloadDocument(); };
      refs.download = download;

      const verify = el('button', say('重新核验', 'Re-verify'), 'passport-verify');
      verify.type = 'button';
      verify.disabled = !derived.canVerify || state.busy;
      verify.onclick = () => { if (!state.busy && !verify.disabled) verifyNow(); };
      refs.verify = verify;

      const revoke = el('button', say('撤销护照', 'Revoke passport'), 'passport-revoke');
      revoke.type = 'button';
      revoke.disabled = !derived.canRevoke || state.busy;
      revoke.setAttribute('aria-expanded', String(state.confirmation === 'revoke'));
      revoke.onclick = () => { if (!state.busy && !revoke.disabled) openConfirmation('revoke'); };
      refs.revoke = revoke;

      actions.append(publish, download, verify, revoke);
      section.append(actions);

      if (state.confirmation) section.append(confirmationBox());
      if (state.error) section.append(errorBox());
      nodes.push(section, verifyBox(derived));
    } else {
      nodes.push(el('p', say('暂无可读取的签名护照状态。', 'No signed passport status available.'), 'muted'));
      if (state.error) nodes.push(errorBox());
    }
    content.replaceChildren(...nodes);
    if (state.focus) {
      const target = refs[state.focus];
      state.focus = null;
      target?.focus?.();
    }
  }

  function errorBox() {
    const box = el('div', undefined, 'passport-error');
    box.dataset.retry = state.error?.retry || 'load';
    box.append(el('p', state.error?.message || '', 'passport-error-text'));
    const retry = el('button', say('重试', 'Retry'), 'passport-retry');
    retry.type = 'button';
    retry.disabled = state.busy;
    retry.onclick = () => { if (!state.busy) retryError(); };
    box.append(retry);
    return box;
  }

  function verifyBox(derived) {
    const box = el('section', undefined, 'passport-verify-result');
    if (!derived.published) {
      box.dataset.verificationState = 'unpublished';
      box.append(el('h3', say('核验', 'Verification')), el('p', verificationLabel('unpublished', say), 'muted'));
      return box;
    }
    if (!cryptoSupported) {
      box.dataset.verificationState = 'unavailable';
      box.append(el('h3', say('核验', 'Verification')), el('p', verificationLabel('unavailable', say), 'passport-verify-unavailable'));
      return box;
    }
    const key = state.verificationStateKey || 'error';
    box.dataset.verificationState = key;
    box.append(el('h3', say('核验', 'Verification')), el('p', verificationLabel(key, say), 'passport-verify-label'));
    const profile = state.model?.profile;
    if (!profile) {
      box.append(el('p', say('未显示任何公开护照内容。', 'No public passport content is displayed.'), 'muted'));
      return box;
    }
    const fields = el('dl', undefined, 'passport-verify-fields');
    const row = (name, value) => { if (value !== undefined && value !== null && value !== '') fields.append(el('dt', name), el('dd', String(value))); };
    row(say('用户名', 'Handle'), profile.handle);
    row(say('显示名', 'Display name'), profile.displayName);
    row(say('头像', 'Avatar'), profile.avatar ? [profile.avatar.initials, profile.avatar.tone].filter(Boolean).join(' · ') : '');
    row(say('签发密钥 ID', 'Issuer key id'), profile.issuer?.keyId || '');
    row(say('签发密钥指纹', 'Issuer fingerprint'), profile.issuer?.fingerprint || '');
    row(say('发布时间', 'Published'), profile.publishedAt);
    row(say('格式', 'Format'), [profile.format, profile.passportVersion ? 'v' + profile.passportVersion : ''].filter(Boolean).join(' · '));
    const months = (profile.months || []).map(m => m.month + ' · ' + m.flights + ' / ' + m.km + ' km').join(' · ');
    row(say('月度聚合', 'Monthly totals'), months);
    const agg = profile.aggregates
      ? ['flights', 'airports', 'airlines', 'aircraft', 'km'].map(key => key + ': ' + profile.aggregates[key]).join(' · ')
      : '';
    row(say('汇总统计', 'Totals'), agg);
    row(say('快照内容一致性哈希', 'Snapshot content-consistency hash'), profile.snapshot?.signature || '');
    box.append(fields);
    if (state.verificationStateKey === 'unsigned') {
      box.append(el('p', say('未签名 v3 内容一致性哈希，不验证身份；重新发布可升级为已签名 v4。',
        'Unsigned v3 content-consistency hash; identity is not verified. Re-publish to upgrade to signed v4.'), 'muted'));
    }
    return box;
  }

  function confirmationBox() {
    const kind = state.confirmation;
    const box = el('section', undefined, 'passport-confirm');
    box.dataset.kind = kind;
    box.setAttribute('role', 'region');
    box.setAttribute('aria-labelledby', 'passport-confirm-title');
    const title = el('h3', kind === 'publish'
      ? say('发布公开护照？', 'Publish public passport?')
      : say('撤销护照？', 'Revoke passport?'), 'passport-confirm-title');
    title.id = 'passport-confirm-title';
    title.tabIndex = -1;
    refs.confirmTitle = title;
    box.append(title);
    if (kind === 'publish') {
      const copy = el('p', say(
        '发布后，任何拿到 /passport.json 或嵌入页链接的人都能看到下列公开内容。',
        'After publishing, anyone with the /passport.json or embed link can see the public content listed below.'));
      const list = el('ul', undefined, 'passport-public-fields');
      for (const item of publicFieldList(say)) list.append(el('li', item));
      box.append(copy, list,
        el('p', say(PUBLISH_EXCLUSION.zh, PUBLISH_EXCLUSION.en)),
        el('p', say(PUBLISH_KEY_LOSS.zh, PUBLISH_KEY_LOSS.en), 'passport-key-loss'),
        el('small', say(ADR_CITATIONS.publish.zh, ADR_CITATIONS.publish.en), 'passport-cite'));
    } else {
      box.append(
        el('p', say(REVOKE_COPY.zh, REVOKE_COPY.en), 'passport-revoke-copy'),
        el('small', say(ADR_CITATIONS.revoke.zh, ADR_CITATIONS.revoke.en), 'passport-cite'));
    }
    const actions = el('div', undefined, 'action-row passport-confirm-actions');
    const confirm = el('button', kind === 'publish' ? say('发布护照', 'Publish passport') : say('撤销护照', 'Revoke passport'), 'passport-confirm-action primary');
    confirm.type = 'button';
    confirm.disabled = state.busy;
    confirm.onclick = () => { if (!state.busy) (kind === 'publish' ? performPublish() : performRevoke()); };
    refs.confirmAction = confirm;
    const cancel = el('button', say('取消', 'Cancel'), 'passport-cancel');
    cancel.type = 'button';
    cancel.disabled = state.busy;
    cancel.onclick = () => { if (!state.busy) cancelConfirmation(); };
    actions.append(confirm, cancel);
    box.append(actions);
    return box;
  }

  function openConfirmation(kind) {
    state.confirmation = kind;
    state.error = null;
    state.focus = 'confirmTitle';
    render();
  }

  function cancelConfirmation() {
    if (state.busy) return;
    const kind = state.confirmation;
    state.confirmation = null;
    state.focus = kind === 'publish' ? 'publish' : 'revoke';
    render();
  }

  async function fetchState() {
    let status;
    try {
      status = await request('circle/status');
    } catch (error) {
      if (error && typeof error === 'object') error.probeStage = 'status';
      throw error;
    }
    let document = null;
    let verification = null;
    let model = null;
    let verificationStateKey = 'unpublished';
    if (status?.identity?.published === true) {
      try {
        document = await request('circle/passport');
      } catch (error) {
        if (error && typeof error === 'object') error.probeStage = 'passport';
        throw error;
      }
      const verified = await verificationModel(document, status.identity, { cryptoSupported });
      verification = verified.verification;
      model = verified.model;
      verificationStateKey = verified.state;
    }
    return { status, document, verification, model, verificationStateKey };
  }

  function refreshDerived() {
    state.derived = state.status
      ? deriveState(state.status, { canEdit: canEdit && !state.serverReadOnly, role, cryptoSupported })
      : null;
  }

  async function load() {
    if (!request) {
      state.unavailable = 'no-node';
      state.loading = false;
      state.error = null;
      render();
      return;
    }
    if (!state.status) state.loading = true;
    state.error = null;
    state.notice = '';
    render();
    try {
      const next = await fetchState();
      Object.assign(state, next);
      state.loading = false;
      state.unavailable = '';
      state.error = null;
      state.serverReadOnly = false;
      refreshDerived();
      render();
    } catch (error) {
      if (handleActionError('load', error)) return;
    }
  }

  // Returns true when the error was handled here; false for an auth error the
  // existing Atelier session conventions handle by invalidating the page.
  function handleActionError(kind, error) {
    const classification = classifyProbeError(error);
    if (classification === 'auth') {
      state.busy = false;
      return false;
    }
    state.busy = false;
    state.loading = false;
    if (classification === 'unsupported' && kind === 'load' && error?.probeStage !== 'passport') {
      state.unavailable = 'unsupported-node';
      state.loading = false;
      state.error = null;
      refreshDerived();
      render();
      return true;
    }
    if (classification === 'readonly') {
      state.error = null;
      state.confirmation = null;
      state.serverReadOnly = true;
      if (!state.status) state.unavailable = 'readonly';
      else {
        state.notice = readOnlyCopy();
        refreshDerived();
      }
      render();
      return true;
    }
    state.error = { message: errorPrefix(kind) + (error?.message || String(error)), retry: kind };
    render();
    return true;
  }

  function retryError() {
    const retry = state.error?.retry || 'load';
    if (retry === 'publish') return performPublish();
    if (retry === 'revoke') return performRevoke();
    if (retry === 'verify') return verifyNow();
    if (retry === 'download') return downloadDocument();
    return load();
  }

  async function performPublish() {
    if (state.busy) return;
    state.busy = true;
    state.error = null;
    state.confirmation = null;
    state.notice = '';
    render();
    try {
      if (typeof ctx.ensureRegistries === 'function') await ctx.ensureRegistries();
      const snapshot = state.pendingSnapshot || buildSnapshot(ctx.flights, ctx.airports);
      state.pendingSnapshot = snapshot;
      const result = await request('circle/passport/publish', { snapshot });
      state.pendingSnapshot = null;
      const passport = result?.passport || {};
      const signature = String(passport.signature || '').slice(0, 12);
      const keyId = String(passport.issuer?.keyId || '').replace(/^pk_/, '').slice(0, 10);
      const notice = say(
        '护照已发布；Ed25519 签名 ' + signature + '…；密钥 ' + keyId + '…；/passport.json 已更新。',
        'Passport published; Ed25519 signature ' + signature + '…; key ' + keyId + '…; /passport.json updated.');
      try {
        const next = await fetchState();
        Object.assign(state, next);
        state.loading = false;
        state.unavailable = '';
        state.error = null;
        refreshDerived();
        state.notice = notice;
      } catch (refreshError) {
        if (classifyProbeError(refreshError) === 'auth') {
          state.busy = false;
          return;
        }
        state.error = {
          message: say('护照已发布，但无法刷新节点状态：', 'Passport published, but status refresh failed: ') + (refreshError?.message || String(refreshError)),
          retry: 'load',
        };
        state.notice = notice;
        state.busy = false;
        render();
        return;
      }
      state.busy = false;
      render();
    } catch (error) {
      handleActionError('publish', error);
    }
  }

  async function performRevoke() {
    if (state.busy) return;
    state.busy = true;
    state.error = null;
    state.confirmation = null;
    state.notice = '';
    render();
    try {
      await request('circle/passport/revoke', {});
      const notice = say(
        '护照已撤销；/passport.json 已更新；重新发布可生成新的有效护照。',
        'Passport revoked; /passport.json updated; re-publish to create a new valid passport.');
      try {
        const next = await fetchState();
        Object.assign(state, next);
        state.loading = false;
        state.unavailable = '';
        state.error = null;
        refreshDerived();
        state.notice = notice;
      } catch (refreshError) {
        if (classifyProbeError(refreshError) === 'auth') {
          state.busy = false;
          return;
        }
        state.error = {
          message: say('护照已撤销，但无法刷新节点状态：', 'Passport revoked, but status refresh failed: ') + (refreshError?.message || String(refreshError)),
          retry: 'load',
        };
        state.notice = notice;
        state.busy = false;
        render();
        return;
      }
      state.busy = false;
      render();
    } catch (error) {
      handleActionError('revoke', error);
    }
  }

  async function verifyNow() {
    if (state.busy || !state.status?.identity?.published) return;
    state.busy = true;
    state.error = null;
    state.notice = '';
    render();
    try {
      const document = await request('circle/passport');
      const verified = await verificationModel(document, state.status.identity, { cryptoSupported });
      state.document = document;
      state.verification = verified.verification;
      state.model = verified.model;
      state.verificationStateKey = verified.state;
      state.notice = say('已重新核验公开护照。', 'Public passport re-verified.');
      state.busy = false;
      render();
    } catch (error) {
      handleActionError('verify', error);
    }
  }

  async function downloadDocument() {
    if (state.busy || !request) return;
    state.error = null;
    state.notice = '';
    if (!state.document) {
      state.busy = true;
      render();
      try {
        state.document = await request('circle/passport');
      } catch (error) {
        handleActionError('download', error);
        return;
      }
      state.busy = false;
    }
    try {
      if (typeof ctx.download === 'function') {
        ctx.download(downloadFilename(state.status?.identity), JSON.stringify(state.document, null, 2));
      }
      state.notice = say('已下载公开护照文件。', 'Downloaded the public passport file.');
      render();
    } catch (error) {
      handleActionError('download', error);
    }
  }

  // Initial render is synchronous; the node probe and verification follow.
  render();
  await load();
  return { reload: load };
}
