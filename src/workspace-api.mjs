let sessionToken = null;
let info = null;
// The operator's own links, as the node last stated them. They are shown when
// a request fails; the node never lets the product invent one.
let nodeLinks = {};
// Requests are numbered as they start, and a failure is numbered again when it
// is announced: only a request that began after the failure can clear its line.
let sequence = 0;

const text = value => typeof value === 'string' ? value : '';

/** The links a node stated, on /healthz or in a session answer. */
export function setNodeLinks(data) {
  if (data) for (const key of ['support', 'statusPage']) nodeLinks[key] = text(data[key]);
}

// The id the node made for this answer. It is only ever shown as text, and
// only after src/support.mjs has checked its shape.
const requestId = response => response?.headers?.get?.('X-Request-Id') || '';
const emit = (name, detail) => globalThis.window?.dispatchEvent?.(new CustomEvent(name, { detail }));

// A failed request the traveller may need help with: the network is gone or
// the node answered 5xx. A 4xx is the product's own business and says so.
const announce = error => emit('aerion-problem', { requestId: error.requestId || '', ...nodeLinks, sequence: ++sequence });
const recovered = started => emit('aerion-recovered', { sequence: started });

async function send(url, init) {
  try {
    return await fetch(url, init);
  } catch {
    const error = Error('无法连接节点，请检查网络后重试。');
    announce(error);
    throw error;
  }
}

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
    this.support = text(details.support);
    this.statusPage = text(details.statusPage);
    this.requestId = text(details.requestId);
    this.status = Number.isInteger(details.status) ? details.status : null;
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
    this.support = text(details.support);
    this.statusPage = text(details.statusPage);
    this.requestId = text(details.requestId);
    this.status = Number.isInteger(details.status) ? details.status : null;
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

function bindingHeaders(binding) {
  return binding
    ? { 'X-Aerion-Workspace': binding.workspace, 'X-Aerion-Session': binding.session }
    : {};
}

export async function bootstrap(signal) {
  if (info) return info;
  const started = ++sequence;
  const response = await send('/api/session', { signal, credentials: 'same-origin', headers: { Accept: 'application/json' } });
  if (response.status === 401) {
    const data = await json(response);
    throw new AuthRequiredError(data.claim, { ...data, requestId: requestId(response) });
  }
  if (response.status === 403) {
    // The workspace was suspended while this session was alive: say what
    // happened instead of asking for a sign-in that would be refused.
    const data = await json(response);
    if (data.code === 'workspace_suspended') throw new WorkspaceSuspendedError({ ...data, requestId: requestId(response) });
  }
  if (!response.ok) {
    const error = Error('研究服务未启动：请运行 npm run workspace');
    error.requestId = requestId(response);
    announce(error);
    throw error;
  }
  const data = await json(response);
  signal?.throwIfAborted();
  info = data;
  setNodeLinks(info);
  if (!info || (!info.token && !info.mode)) throw Error('研究服务不可用');
  if (info.token) sessionToken = info.token;
  recovered(started);
  return info;
}

export async function serviceInfo() {
  return bootstrap();
}

export function currentSession() {
  return info;
}

export async function api(path, body, {binding = null, signal} = {}) {
  // Cancellation applies to reads only. Never interrupt or replay a write.
  if (body !== undefined) signal = undefined;
  await bootstrap(signal);
  const started = ++sequence;
  const response = await send('/api/' + path, {
    signal,
    method: body === undefined ? 'GET' : 'POST',
    headers: authHeaders({ ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...bindingHeaders(binding) }),
    credentials: 'same-origin',
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = await json(response);
  signal?.throwIfAborted();
  const id = requestId(response);
  if (response.status === 401 && data.code === 'auth_required') {
    const error = new AuthRequiredError(false, { ...(info || {}), requestId: id, status: response.status });
    emit('aerion-auth-required', error);
    throw error;
  }
  if (response.status === 403 && data.code === 'workspace_suspended') {
    const error = new WorkspaceSuspendedError({ ...(info || {}), requestId: id, status: response.status });
    emit('aerion-auth-required', error);
    throw error;
  }
  if (binding && (data.code === 'session_binding_changed' || response.status === 401 || response.status === 403)) {
    const error = new AuthRequiredError(false, { ...(info || {}), requestId: id, status: response.status });
    reset();
    emit('aerion-auth-required', error);
    throw error;
  }
  if (!response.ok) {
    const error = Error(data.error || '服务请求失败');
    error.requestId = id;
    // The node's own code and status, so a caller can say what happened in
    // the product's words instead of repeating the node's sentence.
    error.code = text(data.code);
    error.details = data;
    error.status = response.status;
    if (response.status >= 500) announce(error);
    throw error;
  }
  recovered(started);
  return data;
}

// Raw authenticated request for private artefact bytes. The service worker
// never caches /api/*; these calls are network-only and keep no browser copy.
async function artefactRequest(path, { method = 'GET', headers = {}, body, binding = null } = {}) {
  await bootstrap();
  const startedAt = ++sequence;
  const response = await send('/api/' + path, {
    method,
    headers: authHeaders({ ...headers, ...bindingHeaders(binding) }),
    credentials: 'same-origin',
    cache: 'no-store',
    ...(body === undefined ? {} : { body }),
  });
  if (!response.ok) {
    const data = await json(response);
    const id = requestId(response);
    if (response.status === 401 && data.code === 'auth_required') {
      const error = new AuthRequiredError(false, { ...(info || {}), requestId: id, status: response.status });
      emit('aerion-auth-required', error);
      throw error;
    }
    if (response.status === 403 && data.code === 'workspace_suspended') {
      const error = new WorkspaceSuspendedError({ ...(info || {}), requestId: id, status: response.status });
      emit('aerion-auth-required', error);
      throw error;
    }
    if (binding && (data.code === 'session_binding_changed' || response.status === 401 || response.status === 403)) {
      const error = new AuthRequiredError(false, { ...(info || {}), requestId: id, status: response.status });
      reset();
      emit('aerion-auth-required', error);
      throw error;
    }
    const error = Error(data.error || '附件服务请求失败');
    error.requestId = id;
    error.code = text(data.code);
    error.details = data;
    error.status = response.status;
    if (response.status >= 500) announce(error);
    throw error;
  }
  recovered(startedAt);
  return response;
}

export async function uploadHostedArtefact(body, { kind, contentType, retention = 'workspace', binding = null } = {}) {
  const response = await artefactRequest(
    'uploads?kind=' + encodeURIComponent(kind) + '&retention=' + encodeURIComponent(retention),
    { method: 'POST', headers: { 'Content-Type': contentType }, body, binding });
  return response.json();
}

export async function hostedArtefactContent(id, { binding = null } = {}) {
  const response = await artefactRequest('uploads/' + encodeURIComponent(id) + '/content',
    { method: 'GET', headers: { Accept: '*/*' }, binding });
  return {
    bytes: new Uint8Array(await response.arrayBuffer()),
    contentType: (response.headers.get('content-type') || '').split(';', 1)[0].trim().toLowerCase(),
  };
}

export async function deleteHostedArtefact(id, { binding = null, requireUnlinked = false } = {}) {
  const response = await artefactRequest('uploads/' + encodeURIComponent(id) + '/delete',
    { method: 'POST', headers: { 'Content-Type': 'application/json',
      ...(requireUnlinked ? { 'X-Aerion-Require-Unlinked': '1' } : {}) }, body: '{}', binding });
  return response.json();
}

async function identify(path, body) {
  const response = await send('/api/' + path, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify(body),
  });
  const data = await json(response);
  if (!response.ok) {
    const error = Error(data.error || '无法打开飞行档案');
    error.details = data;
    error.requestId = requestId(response);
    if (response.status >= 500) announce(error);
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
  constructor(validate, {binding = null, initialSignal} = {}) {
    this.initialSignal = initialSignal;
    this.validate = validate;
    this.binding = binding;
    this.revision = 0;
    this.previous = null;
  }
  async load() {
    const signal = this.initialSignal;
    this.initialSignal = undefined;
    const data = await api('state', undefined, {binding: this.binding, signal});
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
