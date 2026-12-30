// The Atelier account gate.
//
// When the node answers `auth_required` or `workspace_suspended` while the
// shell starts, the shell used to leave for the classic gate through the
// registered `account.auth-gate` exit. This module mounts the same gate inside
// the Atelier document instead: its own DOM, no classic ids, no iframe and no
// hidden classic boot. It calls the node's own routes (`session/claim`,
// `session/accept`, `session/reenter`) and keeps the classic gate's policy
// for hosted versus local nodes, so no rule is decided here.
//
// Loaded on demand: the first visit never pays for it, and the classic gate
// stays the fallback when this module cannot be loaded.

import { accept, claim, reenter } from '../workspace-api.mjs';
import { ATELIER_RETURN_KEY, joinTokenFromHash, safeReturnHash } from '../shell/return-links.mjs';
import { t } from './messages.mjs';

const STYLE_ID = 'atelier-gate-style';
const STYLE_HREF = 'next/gate.css';
const STYLE_TIMEOUT = 1500;

/**
 * What the gate shows, as data. Pure: no DOM, no storage, no network.
 *
 * `claim` is the node's own answer that it has no owner yet, `hosted` that it
 * is a hosted node, `github` that the provider is configured, `signup` the
 * node's registration mode and `suspended` that the operator suspended the
 * workspace. `reason` is the node's sentence for a failed request, `note` the
 * sentence for a callback the node sent back at the root.
 */
export function accountGateView({
  claim: claimable = false,
  hosted = true,
  github = false,
  signup = 'invite',
  suspended = false,
  reason = '',
  note = '',
  joinToken = '',
} = {}) {
  const canClaim = Boolean(claimable);
  const hostedNode = hosted !== false;
  const allowReentry = !hostedNode && !canClaim;
  const open = signup === 'open';
  const token = String(joinToken || '');
  let deck;
  if (canClaim) {
    deck = hostedNode
      ? t('这是新节点：凭运营方的引导令牌创建第一个所有者档案。')
      : t('创建个人档案，或凭邀请加入已有工作区。');
  } else if (!github) {
    deck = t('凭邀请加入工作区。');
  } else {
    deck = open
      ? t('使用 GitHub 登录即可打开你的飞行档案；首次登录会为你创建个人工作区。')
      : t('使用已关联的 GitHub 账户登录，或凭邀请加入工作区。');
  }
  let status = '';
  if (token) status = t('已从邀请链接读取令牌。确认后即可加入工作区。');
  else if (suspended) status = t('这个工作区已被运营方暂停，暂时无法使用。请联系运营方恢复后再登录。');
  else if (reason) status = reason;
  else if (note) status = note;
  else if (allowReentry) status = t('工作区所有者也可以使用邮箱进入。');
  return Object.freeze({
    canClaim,
    hostedNode,
    allowReentry,
    open,
    suspended: Boolean(suspended),
    showGithub: Boolean(github),
    githubLabel: open ? t('使用 GitHub 登录或注册') : t('使用 GitHub 登录'),
    deck,
    showBootstrapToken: canClaim && hostedNode,
    showClaim: canClaim && !token,
    showAccept: !canClaim || Boolean(token),
    showReenter: allowReentry,
    status,
    // The invitation token the gate was opened with, for the form alone. It is
    // never written to storage and never leaves this document.
    joinToken: token,
    failed: Boolean(reason || suspended || note),
    // The request id is quoted only for a request this document saw fail. A
    // callback sentence came back as a redirect from a request the page never
    // saw, and the routine answer of /api/session is not that request.
    quoteRequest: Boolean(reason || suspended),
  });
}

// The node's own code for a callback that came back at the root, in the
// product's words. A code the node did not name gets the neutral sentence: the
// gate never invents a reason.
const CALLBACK_MESSAGES = new Map([
  ['identity_unbound', '这个 GitHub 账户尚未关联档案。请先接受工作区邀请，再到账户菜单关联。'],
  ['denied', '已取消 GitHub 授权。'],
  ['identity_in_use', '这个 GitHub 账户已关联其他成员。'],
  ['identity_already_linked', '当前档案已经关联 GitHub。'],
  ['rate_limited', '尝试次数过多，请稍后重试。'],
  ['state', '登录请求已过期，请重新登录。'],
  ['link_session_expired', '会话已过期，请重新登录后再关联。'],
  ['node_unclaimed', '这个节点还没有运营方认领，暂时不能注册。'],
  ['workspace_limit', '这个 GitHub 账户的工作区数量已达上限。'],
  ['node_full', '这个节点的工作区数量已达上限，请联系运营方。'],
  ['workspace_suspended', '这个工作区已被运营方暂停，暂时无法登录。'],
]);

/**
 * The sentence for a callback context, or '' when there is none. Pure.
 */
export function callbackMessage({ error = '', github = '' } = {}) {
  if (error) return t(CALLBACK_MESSAGES.get(error) || 'GitHub 授权未完成，请重试。');
  return github === 'linked' ? t('已关联 GitHub 账户。') : '';
}

// The node's sentences, in the product's words. A sentence the node did not
// write is shown as it is: the gate never invents a reason.
export function claimMessage(message, hostedNode = true) {
  if (/already has an owner/i.test(message)) {
    return hostedNode
      ? t('这个节点已有所有者。请用 GitHub 登录，或凭邀请令牌加入。')
      : t('此工作区已有所有者。请改用邀请令牌加入，或用所有者邮箱重新进入。');
  }
  if (/bootstrap[_ ]token/i.test(message)) return t('引导令牌不正确，请核对后重试。');
  if (/loopback/i.test(message)) return t('首次所有者只能在本机回环地址创建；容器内请先以单用户模式使用。');
  if (/valid email/i.test(message)) return t('请填写有效的邮箱地址。');
  if (/required|at most|control/i.test(message)) return t('请检查姓名与工作区名称：不能为空，也不能包含控制字符。');
  return message;
}

export function inviteMessage(message) {
  if (/expired|invalid|revoked/i.test(message)) return t('邀请令牌无效或已过期。请让所有者重新生成。');
  return message;
}

export function reenterMessage(message) {
  if (/owner membership/i.test(message)) return t('该邮箱不是工作区所有者。请改用邀请令牌，或确认邮箱后重试。');
  if (/loopback/i.test(message)) return t('本机所有者重新进入只在回环地址可用。');
  if (/valid email/i.test(message)) return t('请填写有效的邮箱地址。');
  return message;
}

/**
 * The fragment to restore after a GitHub sign-in, or '' when there is none.
 * An invitation token is never remembered: it is a secret, and it is consumed
 * by the join flow rather than carried across the provider.
 */
export function rememberedFragment(hash = '') {
  const value = String(hash || '');
  if (joinTokenFromHash(value)) return '';
  return safeReturnHash(value);
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function input(props) {
  const field = document.createElement('input');
  for (const [key, value] of Object.entries(props)) {
    if (key === 'maxlength') field.maxLength = value;
    else if (key === 'autocomplete') field.autocomplete = value;
    else if (key === 'spellcheck') field.spellcheck = value;
    else field.setAttribute(key, value === true ? '' : String(value));
  }
  return field;
}

function labelled(text, field) {
  const wrap = document.createElement('label');
  wrap.append(document.createTextNode(text), field);
  return wrap;
}

function button(label, type = 'submit', name = '') {
  const node = element('button', type === 'submit' ? '' : 'secondary', label);
  node.type = type;
  if (name) node.name = name;
  return node;
}

function logo(src, className) {
  const image = element('img', 'brand-logo ' + className);
  image.src = src;
  image.alt = 'Aerion';
  image.width = 132;
  image.height = 31;
  return image;
}

function buildGate() {
  const section = element('section', 'atelier-gate');
  section.id = 'atelier-account-gate';
  section.hidden = true;
  section.setAttribute('aria-labelledby', 'atelier-gate-title');

  const frame = element('div', 'gate-frame');
  const mast = element('div', 'gate-mast');
  mast.append(logo('brand/logo.svg', 'logo-light'), logo('brand/logo-inverse.svg', 'logo-dark'), element('span', '', 'Atelier'));

  const plate = element('div', 'gate-plate');
  const title = element('h2', '', t('打开飞行档案'));
  title.id = 'atelier-gate-title';
  title.tabIndex = -1;
  const deck = element('p', 'gate-deck');
  deck.id = 'atelier-gate-deck';

  const github = element('a', 'button github-entry', t('使用 GitHub 登录'));
  github.id = 'atelier-gate-github';
  github.href = '/api/auth/github/start?intent=signin';
  github.hidden = true;

  const claimForm = element('form', 'gate-form');
  claimForm.id = 'atelier-gate-claim';
  const claimToken = input({ name: 'bootstrapToken', type: 'password', autocomplete: 'off', spellcheck: false, maxlength: 256, disabled: true });
  const claimTokenLabel = labelled(t('节点引导令牌'), claimToken);
  claimTokenLabel.id = 'atelier-gate-token-label';
  claimTokenLabel.hidden = true;
  const claimActions = element('div', 'gate-actions');
  claimActions.append(button(t('创建所有者档案')), button(t('我有邀请令牌'), 'button', 'useInvite'));
  claimForm.append(
    labelled(t('姓名'), input({ name: 'name', autocomplete: 'name', maxlength: 60, required: true })),
    labelled(t('邮箱'), input({ name: 'email', type: 'email', autocomplete: 'email', maxlength: 255, required: true })),
    labelled(t('工作区名称'), input({ name: 'workspaceName', maxlength: 80, value: t('我的航空档案'), required: true })),
    claimTokenLabel,
    claimActions,
  );

  const acceptForm = element('form', 'gate-form');
  acceptForm.id = 'atelier-gate-accept';
  acceptForm.hidden = true;
  const acceptActions = element('div', 'gate-actions');
  acceptActions.append(button(t('接受邀请')), button(t('返回创建'), 'button', 'back'));
  acceptForm.append(labelled(t('邀请令牌'), input({ name: 'token', autocomplete: 'off', spellcheck: false, required: true })), acceptActions);

  const divider = element('p', 'gate-divider', t('或 · 使用所有者身份'));
  divider.id = 'atelier-gate-divider';
  divider.hidden = true;

  const reenterForm = element('form', 'gate-form');
  reenterForm.id = 'atelier-gate-reenter';
  reenterForm.hidden = true;
  const workspace = document.createElement('select');
  workspace.name = 'workspaceId';
  workspace.id = 'atelier-gate-workspace';
  const workspaceLabel = labelled(t('工作区'), workspace);
  workspaceLabel.id = 'atelier-gate-workspace-label';
  workspaceLabel.hidden = true;
  const reenterActions = element('div', 'gate-actions');
  reenterActions.append(button(t('以所有者进入')));
  reenterForm.append(labelled(t('所有者邮箱'), input({ name: 'email', type: 'email', autocomplete: 'username', required: true })), workspaceLabel, reenterActions);

  const status = element('p');
  status.id = 'atelier-gate-status';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  const support = element('p');
  support.id = 'atelier-gate-support';
  support.hidden = true;

  plate.append(
    element('p', 'kicker', 'Aerion Atelier'),
    title,
    deck,
    github,
    claimForm,
    acceptForm,
    divider,
    reenterForm,
    status,
    support,
    element('p', 'gate-note', t('邀请令牌仅可使用一次，24 小时内有效。')),
  );
  frame.append(mast, plate);
  section.append(frame);
  return section;
}

// The stylesheet is loaded only when the gate opens, like the classic gate's.
function loadStyle() {
  const existing = document.getElementById(STYLE_ID);
  if (existing) return Promise.resolve();
  return new Promise((resolve) => {
    const style = document.createElement('link');
    style.id = STYLE_ID;
    style.rel = 'stylesheet';
    style.href = STYLE_HREF;
    const done = () => resolve();
    style.addEventListener('load', done, { once: true });
    style.addEventListener('error', done, { once: true });
    setTimeout(done, STYLE_TIMEOUT);
    document.head.append(style);
  });
}

function wire(section, view, error, onAuthenticated) {
  const $ = (id) => section.querySelector('#' + id);
  const deck = $('atelier-gate-deck');
  const github = $('atelier-gate-github');
  const claimForm = $('atelier-gate-claim');
  const acceptForm = $('atelier-gate-accept');
  const reenterForm = $('atelier-gate-reenter');
  const divider = $('atelier-gate-divider');
  const tokenLabel = $('atelier-gate-token-label');
  const workspaceLabel = $('atelier-gate-workspace-label');
  const workspace = $('atelier-gate-workspace');
  const statusNode = $('atelier-gate-status');
  const supportNode = $('atelier-gate-support');
  const back = acceptForm.querySelector('[name=back]');
  let current = view;

  const setStatus = (text) => {
    statusNode.textContent = text || '';
  };
  const showSupport = (requestId, failed) => {
    import('../support.mjs')
      .then((module) => module.renderSupport(supportNode, {
        requestId: requestId || '',
        failed,
        support: error?.support || '',
        statusPage: error?.statusPage || '',
      }))
      .catch(() => {});
  };
  const apply = (next, { focus = false } = {}) => {
    current = next;
    deck.textContent = next.deck;
    github.textContent = next.githubLabel;
    github.hidden = !next.showGithub;
    claimForm.hidden = !next.showClaim;
    acceptForm.hidden = !next.showAccept;
    reenterForm.hidden = !next.showReenter;
    divider.hidden = !next.showReenter;
    back.hidden = !next.canClaim;
    // The bootstrap token only exists on a hosted node that has no owner yet.
    // The field is disabled everywhere else, so it is never submitted, and its
    // value lives in the form alone: nothing is written to storage.
    tokenLabel.hidden = !next.showBootstrapToken;
    claimForm.elements.bootstrapToken.disabled = !next.showBootstrapToken;
    claimForm.elements.bootstrapToken.required = next.showBootstrapToken;
    if (!next.showBootstrapToken) claimForm.elements.bootstrapToken.value = '';
    if (focus) {
      const first = next.showClaim ? claimForm : next.showAccept ? acceptForm : reenterForm;
      first.elements[0]?.focus();
    }
  };

  claimForm.elements.useInvite.addEventListener('click', () => {
    apply({ ...current, showClaim: false, showAccept: true }, { focus: true });
    setStatus(t('粘贴所有者发给你的邀请令牌。令牌只在一台本机有效，且只能使用一次。'));
  });
  back.addEventListener('click', () => {
    if (!current.canClaim) return;
    apply({ ...current, showClaim: true, showAccept: false }, { focus: true });
    setStatus('');
  });

  claimForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const submit = claimForm.querySelector('button[type=submit]');
    submit.disabled = true;
    setStatus(t('正在创建工作区所有者…'));
    try {
      await claim(Object.fromEntries(new FormData(claimForm)));
      onAuthenticated();
    } catch (failure) {
      // The proof is single-use and never kept: drop it from the page on any failure.
      claimForm.elements.bootstrapToken.value = '';
      setStatus(claimMessage(failure.message, current.hostedNode));
      showSupport(failure.requestId, true);
      if (/already has an owner/i.test(failure.message)) {
        apply({ ...current, canClaim: false, showClaim: false, showAccept: true, showBootstrapToken: false }, { focus: true });
      }
    } finally {
      submit.disabled = false;
    }
  });

  acceptForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const submit = acceptForm.querySelector('button[type=submit]');
    submit.disabled = true;
    setStatus(t('正在接受邀请…'));
    try {
      await accept(new FormData(acceptForm).get('token'));
      onAuthenticated();
    } catch (failure) {
      setStatus(inviteMessage(failure.message));
      showSupport(failure.requestId, true);
    } finally {
      submit.disabled = false;
    }
  });

  reenterForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const submit = reenterForm.querySelector('button[type=submit]');
    submit.disabled = true;
    setStatus(t('正在用工作区所有者邮箱建立会话…'));
    try {
      const data = Object.fromEntries(new FormData(reenterForm));
      await reenter(data.email, data.workspaceId);
      onAuthenticated();
    } catch (failure) {
      if (failure.details?.choices?.length) {
        workspace.replaceChildren(...failure.details.choices.map((choice) => {
          const option = document.createElement('option');
          option.value = choice.id;
          option.textContent = choice.name;
          return option;
        }));
        workspaceLabel.hidden = false;
        setStatus(t('该邮箱属于多个工作区。选择要打开的工作区后重试。'));
      } else {
        setStatus(reenterMessage(failure.message));
      }
      showSupport(failure.requestId, true);
    } finally {
      submit.disabled = false;
    }
  });

  // The GitHub sign-in is a full navigation through the provider; keep the
  // validated Atelier fragment for the callback to restore on this tab.
  github.addEventListener('click', () => {
    try {
      const hash = rememberedFragment(location.hash);
      if (hash) sessionStorage.setItem(ATELIER_RETURN_KEY, hash);
      else sessionStorage.removeItem(ATELIER_RETURN_KEY);
    } catch { /* storage may be unavailable; fall back to the Atelier home */ }
  });

  apply(view);
  // An invitation link's token is read into the form once, as the classic gate
  // does; the field is the only place it is kept.
  if (view.joinToken) acceptForm.elements.token.value = view.joinToken;
  setStatus(view.status);
  showSupport(view.quoteRequest ? error?.requestId : '', view.failed);
}

/**
 * Mount the gate and take over the document. The gate is revealed as soon as it
 * is appended, and the returned promise settles once it is on screen and its
 * stylesheet has answered — loaded, failed, or the fallback elapsed. Nothing
 * waits for that stylesheet before the gate is shown: a slow or missing one
 * must never leave the visitor looking at an empty shell behind a hidden gate.
 * The promise never resolves on a sign-in, because a sign-in reloads the shell,
 * which re-bootstraps and re-validates the session binding before it restores
 * the destination. No pending mutation is replayed.
 */
export async function mountAccountGate({
  error = null,
  hash = location.hash,
  reload = () => location.reload(),
  joinToken = joinTokenFromHash(hash),
  note = '',
} = {}) {
  const existing = document.getElementById('atelier-account-gate');
  if (existing) return existing;
  const view = accountGateView({
    claim: error?.claim,
    hosted: error?.hosted !== false,
    github: error?.github,
    signup: error?.signup,
    suspended: error?.code === 'workspace_suspended',
    // A gate that only asks for a sign-in shows no status line: the node's
    // sentence for `auth_required` is the heading, not a failure.
    reason: '',
    note,
    joinToken,
  });
  const section = buildGate();
  document.body.append(section);
  document.documentElement.dataset.atelierAuth = 'required';
  // Requested before the reveal and never awaited before it. The gate is the
  // answer to the visitor, so it is on screen before its stylesheet has
  // answered, and a slow or missing stylesheet can never leave the visitor
  // looking at an empty shell behind a hidden gate. Asking first keeps the
  // unstyled moment as short as the network allows.
  const styled = loadStyle();
  section.hidden = false;
  wire(section, view, error, reload);
  section.querySelector('#atelier-gate-title')?.focus();
  // An invitation token is a single-use secret. Once it is in the form it is
  // removed from the address bar, so it does not linger in history or in a link
  // the traveller might share; the field keeps it for the confirmation, and a
  // reload after the sign-in lands on the Atelier home.
  if (joinTokenFromHash(location.hash)) {
    try { history.replaceState(history.state ?? null, '', location.pathname + location.search); } catch {}
  }
  // Requested once, and still bounded by its own fallback: a caller that awaits
  // this mount gets a gate whose stylesheet has answered, without the reveal
  // ever having waited for it.
  await styled;
  return section;
}
