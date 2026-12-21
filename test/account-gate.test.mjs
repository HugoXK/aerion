import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import {
  accountGateView,
  callbackMessage,
  claimMessage,
  inviteMessage,
  reenterMessage,
  rememberedFragment,
} from '../src/next/account-gate.mjs';
import { selectLanguage } from '../src/next/messages.mjs';

// The catalogue resolves the browser language when it is imported, and Node
// reports `en-US`. These tests assert the Chinese catalogue, which is what the
// product ships by default; the last test switches to English to prove the
// parity and switches back.
selectLanguage('zh');
after(() => selectLanguage('auto'));

test('a hosted node without an owner asks for the bootstrap token', () => {
  const view = accountGateView({ claim: true, hosted: true, github: true, signup: 'invite' });
  assert.equal(view.canClaim, true);
  assert.equal(view.hostedNode, true);
  assert.equal(view.showClaim, true);
  assert.equal(view.showAccept, false);
  assert.equal(view.showReenter, false);
  assert.equal(view.showBootstrapToken, true);
  assert.equal(view.showGithub, true);
  assert.equal(view.githubLabel, '使用 GitHub 登录');
  assert.match(view.deck, /引导令牌/);
  assert.equal(view.status, '');
  assert.equal(view.failed, false);
  assert.equal(Object.isFrozen(view), true);
});

test('a local node without an owner never asks for a bootstrap token', () => {
  const view = accountGateView({ claim: true, hosted: false, github: false, signup: 'invite' });
  assert.equal(view.showBootstrapToken, false);
  assert.equal(view.showClaim, true);
  assert.equal(view.showGithub, false);
  assert.match(view.deck, /创建个人档案/);
});

test('a claimed hosted node with open sign-up offers GitHub and an invitation', () => {
  const view = accountGateView({ claim: false, hosted: true, github: true, signup: 'open' });
  assert.equal(view.showClaim, false);
  assert.equal(view.showAccept, true);
  assert.equal(view.showReenter, false);
  assert.equal(view.showBootstrapToken, false);
  assert.equal(view.githubLabel, '使用 GitHub 登录或注册');
  assert.match(view.deck, /首次登录/);
});

test('a claimed node without the provider offers the invitation only', () => {
  const view = accountGateView({ claim: false, hosted: true, github: false, signup: 'invite' });
  assert.equal(view.showGithub, false);
  assert.equal(view.showAccept, true);
  assert.equal(view.deck, '凭邀请加入工作区。');
});

test('a claimed local node offers owner re-entry by email', () => {
  const view = accountGateView({ claim: false, hosted: false, github: true, signup: 'invite' });
  assert.equal(view.allowReentry, true);
  assert.equal(view.showReenter, true);
  assert.equal(view.status, '工作区所有者也可以使用邮箱进入。');
  assert.equal(view.failed, false);
});

test('a suspended workspace says so and counts as a failure', () => {
  const view = accountGateView({ claim: false, hosted: true, github: true, signup: 'invite', suspended: true });
  assert.match(view.status, /暂停/);
  assert.equal(view.failed, true);
  assert.equal(view.showAccept, true);
});

test('an invitation link fills the token and replaces the claim form', () => {
  const view = accountGateView({ claim: true, hosted: true, github: false, signup: 'invite', joinToken: 'abc123' });
  assert.equal(view.showClaim, false);
  assert.equal(view.showAccept, true);
  assert.match(view.status, /已从邀请链接读取令牌/);
  assert.equal(view.failed, false);
});

test('a reason from the node is shown as it is', () => {
  const view = accountGateView({ claim: false, hosted: true, github: true, reason: '节点的原话' });
  assert.equal(view.status, '节点的原话');
  assert.equal(view.failed, true);
  assert.equal(view.quoteRequest, true);
});

test('a callback the node sent back is said in the product words and never invented', () => {
  assert.equal(callbackMessage({ error: 'denied' }), '已取消 GitHub 授权。');
  assert.equal(callbackMessage({ error: 'state' }), '登录请求已过期，请重新登录。');
  assert.equal(callbackMessage({ error: 'workspace_suspended' }), '这个工作区已被运营方暂停，暂时无法登录。');
  assert.equal(callbackMessage({ error: 'a-code-the-node-never-named' }), 'GitHub 授权未完成，请重试。');
  assert.equal(callbackMessage({ github: 'linked' }), '已关联 GitHub 账户。');
  assert.equal(callbackMessage({}), '');
  assert.equal(callbackMessage(), '');
});

test('a callback sentence counts as a failure and never quotes a request id', () => {
  const note = accountGateView({ claim: false, hosted: true, github: true, note: '已取消 GitHub 授权。' });
  assert.equal(note.status, '已取消 GitHub 授权。');
  assert.equal(note.failed, true);
  assert.equal(note.quoteRequest, false, 'the routine answer of /api/session is not the request that failed');
  const suspended = accountGateView({ claim: false, hosted: true, github: true, suspended: true, note: '已取消 GitHub 授权。' });
  assert.match(suspended.status, /暂停/);
  assert.equal(suspended.quoteRequest, true);
  const joined = accountGateView({ claim: false, hosted: true, github: true, joinToken: 'abc123', note: '已取消 GitHub 授权。' });
  assert.match(joined.status, /已从邀请链接读取令牌/);
  assert.equal(joined.joinToken, 'abc123', 'the token is carried to the form and nowhere else');
  assert.equal(accountGateView({}).joinToken, '');
  assert.equal(joined.failed, true);
  assert.equal(joined.quoteRequest, false);
});

test('the node sentences are mapped to the product words and never invented', () => {
  assert.match(claimMessage('Node already has an owner'), /这个节点已有所有者/);
  assert.match(claimMessage('Node already has an owner', false), /此工作区已有所有者/);
  assert.match(claimMessage('The bootstrap token is wrong'), /引导令牌不正确/);
  assert.match(claimMessage('loopback only'), /回环/);
  assert.match(claimMessage('A valid email is required'), /邮箱/);
  assert.match(claimMessage('name is required'), /不能为空/);
  assert.equal(claimMessage('Something else entirely'), 'Something else entirely');
  assert.match(inviteMessage('Invite expired'), /无效或已过期/);
  assert.match(inviteMessage('Invite revoked'), /无效或已过期/);
  assert.equal(inviteMessage('Invite limit'), 'Invite limit');
  assert.match(reenterMessage('Not an owner membership'), /不是工作区所有者/);
  assert.match(reenterMessage('loopback only'), /回环/);
  assert.equal(reenterMessage('Unknown sentence'), 'Unknown sentence');
});

test('the fragment remembered for a GitHub return is validated and never an invitation token', () => {
  assert.equal(rememberedFragment('#/flights'), '#/flights');
  assert.equal(rememberedFragment('#/detail/aircraft/B789'), '#/detail/aircraft/B789');
  assert.equal(rememberedFragment(''), '');
  assert.equal(rememberedFragment('#/bad hash'), '');
  assert.equal(rememberedFragment('#/ledger/%2F%2Fevil.example'), '');
  assert.equal(rememberedFragment('#/join/secret-token'), '', 'an invitation token is never carried across the provider');
});

test('the gate has English strings for every sentence it shows', () => {
  try {
    selectLanguage('en');
    const view = accountGateView({ claim: true, hosted: true, github: true, signup: 'open' });
    assert.equal(view.githubLabel, 'Sign in or sign up with GitHub');
    assert.equal(view.deck, 'This is a new node: create the first owner with the bootstrap token the operator gave you.');
    assert.equal(callbackMessage({ error: 'denied' }), 'GitHub authorization was cancelled.');
    assert.equal(callbackMessage({ github: 'linked' }), 'GitHub account linked.');
    for (const code of [
      'identity_unbound', 'denied', 'identity_in_use', 'identity_already_linked', 'rate_limited', 'state',
      'link_session_expired', 'node_unclaimed', 'workspace_limit', 'node_full', 'workspace_suspended',
      'a-code-the-node-never-named',
    ]) {
      assert.doesNotMatch(callbackMessage({ error: code }), /[\u4e00-\u9fff]/, code);
    }
    selectLanguage('zh');
    assert.equal(accountGateView({ claim: true, hosted: true, github: true, signup: 'open' }).githubLabel, '使用 GitHub 登录或注册');
  } finally {
    selectLanguage('zh');
  }
});
