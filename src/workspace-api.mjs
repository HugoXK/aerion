let sessionToken = null;
let info = null;

/** Raised when the local node is in workspace mode and no session exists. */
export class AuthRequiredError extends Error {
  constructor(claim, details = {}) {
    super('需要打开飞行档案');
    this.name = 'AuthRequiredError';
    this.code = 'auth_required';
    this.claim = Boolean(claim);
    this.hosted = details.hosted === true;
    this.github = details.github?.configured === true;
    this.signup = details.signup === 'open' ? 'open' : 'invite';
  }
}

/** Raised when the operator suspended the workspace a session belongs to. */
export class WorkspaceSuspendedError extends Error {
  constructor(details = {}) {
    super('这个工作区已被运营方暂停');
    this.name = 'WorkspaceSuspendedError';
    this.code = 'workspace_suspended';
    this.claim = Boolean(details.claim);
    this.hosted = details.hosted === true;
    this.github = details.github?.configured === true;
    this.signup = details.signup === 'open' ? 'open' : 'invite';
  }
}

function reset() {
  sessionToken = null;
  info = null;
}

async function json(response) {
  try {
    return await response.json();
  } catch {
    return {};
  }
}

function authHeaders(extra = {}) {
  const headers = { Accept: 'application/json', ...extra };
  // Workspace browsers use the HttpOnly cookie; single-user nodes return a
  // bearer token from /api/session and keep it in memory only.
  if (sessionToken) headers.Authorization = 'Bearer ' + sessionToken;
  return headers;
}

export async function bootstrap() {
  if (info) return info;
  const response = await fetch('/api/session', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
  if (response.status === 401) {
    const data = await json(response);
    throw new AuthRequiredError(data.claim, data);
  }
  if (response.status === 403) {
    // The workspace was suspended while this session was alive: say what
    // happened instead of asking for a sign-in that would be refused.
    const data = await json(response);
    if (data.code === 'workspace_suspended') throw new WorkspaceSuspendedError(data);
  }
  if (!response.ok) throw Error('研究服务未启动：请运行 npm run workspace');
  info = await json(response);
  if (!info || (!info.token && !info.mode)) throw Error('研究服务不可用');
  if (info.token) sessionToken = info.token;
  return info;
}

export async function serviceInfo() {
  return bootstrap();
}

export function currentSession() {
  return info;
}

export async function api(path, body, {binding = null} = {}) {
  await bootstrap();
  const response = await fetch('/api/' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: authHeaders({ ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(binding ? {'X-Aerion-Workspace': binding.workspace, 'X-Aerion-Session': binding.session} : {}) }),
    credentials: 'same-origin',
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = await json(response);
  if (response.status === 401 && data.code === 'auth_required') {
    const error = new AuthRequiredError(false, info || {});
    window.dispatchEvent(new CustomEvent('aerion-auth-required', { detail: error }));
    throw error;
  }
  if (response.status === 403 && data.code === 'workspace_suspended') {
    const error = new WorkspaceSuspendedError(info || {});
    window.dispatchEvent(new CustomEvent('aerion-auth-required', { detail: error }));
    throw error;
  }
  if (binding && (data.code === 'session_binding_changed' || response.status === 401 || response.status === 403)) {
    const error = new AuthRequiredError(false, info || {});
    reset();
    window.dispatchEvent(new CustomEvent('aerion-auth-required', { detail: error }));
    throw error;
  }
  if (!response.ok) throw Error(data.error || '服务请求失败');
  return data;
}

async function identify(path, body) {
  const response = await fetch('/api/' + path, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify(body),
  });
  const data = await json(response);
  if (!response.ok) {
    const error = Error(data.error || '无法打开飞行档案');
    error.status = response.status;
    error.details = data;
    throw error;
  }
  reset();
  return data;
}

export async function claim(values) {
  return identify('session/claim', values);
}

export async function accept(token) {
  return identify('session/accept', { token });
}

export async function reenter(email, workspaceId) {
  return identify('session/reenter', { email, ...(workspaceId ? { workspaceId } : {}) });
}

export async function rotateSession() {
  const data = await api('session/rotate', {});
  reset();
  info = data.mode ? data : await bootstrap();
  if (data.token) sessionToken = data.token;
  return info;
}

export async function logout() {
  await api('session/logout', {});
  reset();
}

export async function leaveWorkspace() {
  await api('session/leave', {});
  reset();
}

export async function switchWorkspace(workspaceId) {
  const data = await api('session/switch', { workspaceId });
  reset();
  info = data.mode ? data : await bootstrap();
  return info;
}

export async function resetSession() {
  reset();
}

export class ServerStore {
  constructor(validate, {binding = null} = {}) {
    this.validate = validate;
    this.binding = binding;
    this.revision = 0;
    this.previous = null;
  }
  async load() {
    const data = await api('state', undefined, {binding: this.binding});
    this.revision = data.revision;
    return this.validate(data.state);
  }
  async saveLocked(state) {
    const data = await api('state', { revision: this.revision, state: this.validate(state) }, {binding: this.binding});
    this.previous = this.snapshot;
    this.snapshot = state;
    this.revision = data.revision;
    return this.validate(data.state);
  }
  async recoverLocked() {
    const prior = await api('previous', undefined, {binding: this.binding});
    return this.saveLocked(prior.state);
  }
}
