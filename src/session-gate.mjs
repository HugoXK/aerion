import { accept, api, claim, reenter } from './workspace-api.mjs';
import { atelierReturnTarget, rememberAtelierReturn } from './shell/worlds.mjs';

const $ = id => document.getElementById(id);
let canClaim = true;
let allowReentry = false;
let hostedNode = true;
// The operator's own links, as the node stated them when the gate was opened.
let links = {};
// The support line is loaded on demand: it is only needed when something failed.
function showSupport(requestId, failed) {
  import('./support.mjs').then(module => module.renderSupport($('gate-support'), { requestId, failed, ...links })).catch(() => {});
}
const callback = new URL(location.href);
const result = callback.searchParams.get('github');
const failure = callback.searchParams.get('github_error');
if (result || failure) {
  callback.searchParams.delete('github');
  callback.searchParams.delete('github_error');
  history.replaceState(history.state, '', callback);
}
const errors = new Map([
  ['identity_unbound','这个 GitHub 账户尚未关联档案。请先接受工作区邀请，再到账户菜单关联。'],
  ['denied','已取消 GitHub 授权。'],
  ['identity_in_use','这个 GitHub 账户已关联其他成员。'],
  ['identity_already_linked','当前档案已经关联 GitHub。'],
  ['rate_limited','尝试次数过多，请稍后重试。'],
  ['state','登录请求已过期，请重新登录。'],
  ['link_session_expired','会话已过期，请重新登录后再关联。'],
  ['node_unclaimed','这个节点还没有运营方认领，暂时不能注册。'],
  ['workspace_limit','这个 GitHub 账户的工作区数量已达上限。'],
  ['node_full','这个节点的工作区数量已达上限，请联系运营方。'],
  ['workspace_suspended','这个工作区已被运营方暂停，暂时无法登录。'],
]);
const message = failure ? errors.get(failure) || 'GitHub 授权未完成，请重试。' : '';

window.addEventListener('aerion-ready', async () => {
  const session = window.aerionSession;
  if (!window.aerionService || !session?.github?.configured) return;
  if (message || result === 'linked') $('status').textContent = message || '已关联 GitHub 账户。';
  try {
    const info = await api('session/identity');
    const account = info.identities.find(identity => identity.provider === 'github');
    if (account) {
      $('github-account').textContent = 'GitHub · @' + account.login;
      $('github-account').hidden = false;
    } else $('github-link').hidden = false;
  } catch { /* Leave the action hidden until identity information is available. */ }
}, {once:true});

function status(message) {
  const node = $('gate-status');
  if (node) node.textContent = message;
}

function joinToken() {
  const match = /^#\/join\/(.+)$/.exec(location.hash);
  return match ? decodeURIComponent(match[1]) : '';
}

function fillWorkspaces(choices) {
  const label = $('reenter-workspace-label');
  const select = $('reenter-workspace');
  if (!label || !select) return;
  select.replaceChildren(...choices.map(choice => {
    const option = document.createElement('option');
    option.value = choice.id;
    option.textContent = choice.name;
    return option;
  }));
  label.hidden = false;
}

function showAccept({ focus = true } = {}) {
  const claimForm = $('claim-form');
  const acceptForm = $('accept-form');
  const reenterForm = $('reenter-form');
  const divider = $('gate-divider');
  if (claimForm) claimForm.hidden = true;
  if (acceptForm) acceptForm.hidden = false;
  if (reenterForm) reenterForm.hidden = !allowReentry;
  if (divider) divider.hidden = !allowReentry;
  const back = acceptForm?.querySelector('[name=back]');
  if (back) back.hidden = !canClaim;
  if (focus) $('accept-form')?.elements.token.focus();
}

function showClaim() {
  const claimForm = $('claim-form');
  const acceptForm = $('accept-form');
  const reenterForm = $('reenter-form');
  const divider = $('gate-divider');
  if (claimForm) claimForm.hidden = false;
  if (acceptForm) acceptForm.hidden = true;
  if (reenterForm) reenterForm.hidden = true;
  if (divider) divider.hidden = true;
}

function claimMessage(message) {
  if (/already has an owner/i.test(message)) return hostedNode ? '这个节点已有所有者。请用 GitHub 登录，或凭邀请令牌加入。'
    : '此工作区已有所有者。请改用邀请令牌加入，或用所有者邮箱重新进入。';
  if (/bootstrap[_ ]token/i.test(message)) return '引导令牌不正确，请核对后重试。';
  if (/loopback/i.test(message)) return '首次所有者只能在本机回环地址创建；容器内请先以单用户模式使用。';
  if (/valid email/i.test(message)) return '请填写有效的邮箱地址。';
  if (/required|at most|control/i.test(message)) return '请检查姓名与工作区名称：不能为空，也不能包含控制字符。';
  return message;
}

function inviteMessage(message) {
  if (/expired|invalid|revoked/i.test(message)) return '邀请令牌无效或已过期。请让所有者重新生成。';
  return message;
}

function reenterMessage(message) {
  if (/owner membership/i.test(message)) return '该邮箱不是工作区所有者。请改用邀请令牌，或确认邮箱后重试。';
  if (/loopback/i.test(message)) return '本机所有者重新进入只在回环地址可用。';
  if (/valid email/i.test(message)) return '请填写有效的邮箱地址。';
  return message;
}

/**
 * The bootstrap token only exists on a hosted node that has no owner yet.
 * The field is disabled everywhere else, so it is never submitted, and its
 * value lives in the form alone: nothing is written to storage.
 */
function syncClaimToken() {
  const label = $('claim-token-label');
  const input = label?.querySelector('input');
  const wanted = canClaim && hostedNode;
  if (label) label.hidden = !wanted;
  if (input) {
    input.disabled = !wanted;
    input.required = wanted;
    if (!wanted) input.value = '';
  }
}

function deckText(github, open) {
  if (canClaim) return hostedNode ? '这是新节点：凭运营方的引导令牌创建第一个所有者档案。'
    : '创建个人档案，或凭邀请加入已有工作区。';
  if (!github) return '凭邀请加入工作区。';
  return open ? '使用 GitHub 登录即可打开你的飞行档案；首次登录会为你创建个人工作区。'
    : '使用已关联的 GitHub 账户登录，或凭邀请加入工作区。';
}

export function showSessionGate({ claimable = true, reason = '', github = false, hosted = true, signup = 'invite', suspended = false } = {}, error = null) {
  document.documentElement.dataset.auth = 'required';
  links = { support: error?.support || links.support, statusPage: error?.statusPage || links.statusPage };
  // A gate that only asks for a sign-in shows the links and nothing else. When
  // something failed it also shows the id of the request that failed — but only
  // of a request this page saw fail. A GitHub sign-in that came back as a
  // redirect failed in a request this page never saw, and the routine answer
  // of /api/session is not that request: then there is no id to quote, and the
  // links still show.
  const failed = Boolean(message || reason || suspended);
  showSupport(reason || suspended ? error?.requestId : '', failed);
  canClaim = Boolean(claimable);
  hostedNode = hosted !== false;
  allowReentry = !hostedNode && !canClaim;
  const open = signup === 'open';
  syncClaimToken();
  const signin = $('github-signin');
  if (signin) {
    signin.hidden = !github;
    signin.textContent = open ? '使用 GitHub 登录或注册' : '使用 GitHub 登录';
  }
  document.querySelector('.gate-deck').textContent = deckText(github, open);
  const gate = $('session-gate');
  if (gate && !document.getElementById('atelier-gate')) {
    const style = document.createElement('link');
    style.id = 'atelier-gate';
    style.rel = 'stylesheet';
    style.href = 'next/gate.css';
    document.head.append(style);
  }
  if (gate) gate.hidden = false;
  if (canClaim) showClaim();
  else {
    showAccept({ focus: false });
    status(allowReentry ? '工作区所有者也可以使用邮箱进入。' : '');
  }
  const token = joinToken();
  if (token) {
    const input = $('accept-form')?.elements.token;
    if (input) input.value = token;
    showAccept();
    status('已从邀请链接读取令牌。确认后即可加入工作区。');
  } else if (suspended) {
    status('这个工作区已被运营方暂停，暂时无法使用。请联系运营方恢复后再登录。');
  } else if (reason || message) {
    status(reason || message);
  }
}

export function initSessionGate() {
  const claimForm = $('claim-form');
  const acceptForm = $('accept-form');
  const reenterForm = $('reenter-form');
  if (!claimForm || !acceptForm || !reenterForm) return;
  claimForm.elements.useInvite?.addEventListener('click', () => {
    showAccept();
    status('粘贴所有者发给你的邀请令牌。令牌只在一台本机有效，且只能使用一次。');
  });
  claimForm.addEventListener('submit', async event => {
    event.preventDefault();
    const button = claimForm.querySelector('button[type=submit]');
    button.disabled = true;
    status('正在创建工作区所有者…');
    try {
      await claim(Object.fromEntries(new FormData(claimForm)));
      enterArchive();
    } catch (error) {
      const token = claimForm.elements.bootstrapToken;
      // The proof is single-use and never kept: drop it from the page on any failure.
      if (token) token.value = '';
      status(claimMessage(error.message));
      showSupport(error.requestId, true);
      if (/already has an owner/i.test(error.message)) {
        canClaim = false;
        syncClaimToken();
        showAccept({ focus: false });
      }
    } finally {
      button.disabled = false;
    }
  });
  acceptForm.addEventListener('submit', async event => {
    event.preventDefault();
    const button = acceptForm.querySelector('button[type=submit]');
    button.disabled = true;
    status('正在接受邀请…');
    try {
      await accept(new FormData(acceptForm).get('token'));
      enterArchive();
    } catch (error) {
      status(inviteMessage(error.message));
      showSupport(error.requestId, true);
    } finally {
      button.disabled = false;
    }
  });
  acceptForm.elements.back?.addEventListener('click', () => {
    if (!canClaim) return;
    showClaim();
    status('');
  });
  reenterForm.addEventListener('submit', async event => {
    event.preventDefault();
    const button = reenterForm.querySelector('button[type=submit]');
    button.disabled = true;
    status('正在用工作区所有者邮箱建立会话…');
    try {
      const data = Object.fromEntries(new FormData(reenterForm));
      await reenter(data.email, data.workspaceId);
      enterArchive();
    } catch (error) {
      if (error.details?.choices?.length) {
        fillWorkspaces(error.details.choices);
        status('该邮箱属于多个工作区。选择要打开的工作区后重试。');
      } else {
        status(reenterMessage(error.message));
      }
      showSupport(error.requestId, true);
    } finally {
      button.disabled = false;
    }
  });
  // The GitHub sign-in is a full navigation through the provider; keep the
  // validated Atelier fragment for the callback to restore on this tab.
  const githubSignin = $('github-signin');
  githubSignin?.addEventListener('click', () => {
    try { rememberAtelierReturn(sessionStorage, location.search); } catch {}
  });
  if (joinToken()) showSessionGate({ claimable: false });
}

initSessionGate();

function enterArchive() {
  const target = atelierReturnTarget(location.search);
  if (target) {
    location.replace(target);
    return;
  }
  location.hash = '#/overview';
  location.reload();
}
