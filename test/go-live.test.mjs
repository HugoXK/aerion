// The go-live probe answers one question — does this origin reach Aerion — and
// the failure it exists for is an edge that answers for the hostname instead:
// a redirect to a portal, a sign-in wall, or a gateway with its own health
// JSON. The fixtures below are the two shapes, and the checks are pinned to
// the answers the service gives (server/service.py), not to the probe's own
// wishes. Nothing here leaves the loopback interface.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {probeOrigin, formatReport, CHECKS} from '../scripts/lib/go-live.mjs';

const run = promisify(execFile);
const root = new URL('..', import.meta.url).pathname;
const JSON_HEADERS = {'content-type': 'application/json'};
const HTML_HEADERS = {'content-type': 'text/html; charset=utf-8'};
const FAST = {attempts: 1, timeout: 2000};

// The answers a hosted node gives with no session, as measured from the
// service: 401 auth_required on the session and on the Atelier contract, the
// entry document with no-store and a CSP, and a guarded operator API.
const HOSTED = {
  '/healthz': [200, JSON_HEADERS, '{"status": "ok", "author": "HugoXK", "schema": 6}'],
  '/readyz': [200, JSON_HEADERS, '{"status": "ready", "stage": "ready", "schema": 6}'],
  '/api/session': [401, JSON_HEADERS, '{"error": "Authentication required", "code": "auth_required", "hosted": true, "claim": true, "signup": "invite", "github": {"configured": false}}'],
  '/': [200, {...HTML_HEADERS, 'cache-control': 'no-store', 'content-security-policy': "default-src 'self'; script-src 'self'"}, '<!doctype html><html lang="zh-CN"><head><title>Aerion · 飞行图鉴</title></head><body></body></html>'],
  '/next.html': [200, HTML_HEADERS, '<!doctype html><html lang="zh-CN"><head><title>Aerion · Atelier</title></head><body></body></html>'],
  '/api/next/session-check': [401, JSON_HEADERS, '{"error": "Authentication required", "code": "auth_required"}'],
  '/admin.html': [200, HTML_HEADERS, '<!doctype html><html lang="zh-CN"><head><title>Aerion · 运营台</title></head><body></body></html>'],
  '/api/admin/overview': [401, JSON_HEADERS, '{"error": "Unauthorized", "code": "admin_unauthorized"}'],
};

async function serve(routes, fallback = null) {
  const seen = [];
  const server = http.createServer((request, response) => {
    seen.push({url: request.url, headers: request.headers});
    const route = routes[request.url] || fallback || [404, JSON_HEADERS, '{"error": "Not found"}'];
    response.writeHead(route[0], route[1]);
    response.end(route[2]);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    seen,
    close: () => {
      server.closeAllConnections();
      return new Promise(resolve => server.close(resolve));
    },
  };
}

async function cli(args) {
  try {
    const {stdout, stderr} = await run(process.execPath, ['scripts/go-live.mjs', ...args], {cwd: root, timeout: 60000});
    return {code: 0, stdout, stderr};
  } catch (error) {
    return {code: typeof error.code === 'number' ? error.code : 1, stdout: error.stdout ?? '', stderr: error.stderr ?? ''};
  }
}

const byPath = (report, path) => report.checks.find(check => check.path === path);

test('an origin that answers like a hosted node passes every check', async t => {
  const node = await serve(HOSTED);
  t.after(() => node.close());
  const report = await probeOrigin(node.origin, FAST);
  assert.equal(report.ok, true, report.diagnosis || '');
  assert.equal(report.checks.length, CHECKS.length);
  assert.deepEqual(report.checks.map(check => check.ok), CHECKS.map(() => true));
  assert.equal(report.entry, 'classic');
  assert.equal(report.diagnosis, null);
  // The two facts a hosted node reports about itself, which no page shows.
  assert.ok(report.warnings.some(warning => /GitHub sign-in is not configured/.test(warning)), report.warnings.join(' | '));
  assert.ok(report.warnings.some(warning => /no owner has claimed this node/.test(warning)), report.warnings.join(' | '));
  // One request per check, and no credential is ever sent.
  assert.equal(node.seen.length, CHECKS.length);
  for (const request of node.seen) {
    assert.equal(request.headers.authorization, undefined);
    assert.equal(request.headers.cookie, undefined);
  }
  const text = formatReport(report);
  assert.match(text, /verdict: this origin reaches Aerion\./);
  assert.match(text, /entry:   the classic entry \(src\/index\.html\)/);
});

test('an edge that redirects every path to another host is reported, never followed', async t => {
  const target = 'https://portal.example/?return=https%3A%2F%2Faerion.example%2F';
  const node = await serve({}, [302, {location: target, server: 'cloudflare'}, '']);
  t.after(() => node.close());
  const report = await probeOrigin(node.origin, FAST);
  assert.equal(report.ok, false);
  assert.equal(byPath(report, '/healthz').status, 302);
  assert.match(byPath(report, '/healthz').actual, new RegExp(`302 → ${target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(report.diagnosis, /Aerion never answers on http:\/\/127\.0\.0\.1:\d+/);
  assert.match(report.diagnosis, /route this hostname to it/);
  // The redirect was not followed: one request per check, no second hop.
  assert.equal(node.seen.length, CHECKS.length);
  assert.equal(report.entry, null);
});

test('a Cloudflare Access sign-in in front of the node is named as such', async t => {
  const node = await serve({}, [302, {
    location: 'https://edge.cloudflareaccess.com/cdn-cgi/access/login/portal.example?kid=1',
    server: 'cloudflare',
    'www-authenticate': 'Cloudflare-Access resource_metadata="https://portal.example/.well-known/cloudflare-access-protected-resource/"',
  }, '']);
  t.after(() => node.close());
  const report = await probeOrigin(node.origin, FAST);
  assert.equal(report.ok, false);
  assert.match(byPath(report, '/').actual, /the target is a Cloudflare Access sign-in/);
});

test('a gateway with its own health JSON is not Aerion', async t => {
  const node = await serve({'/healthz': [200, JSON_HEADERS, '{"status": "ok", "gateway": "edge-1"}']});
  t.after(() => node.close());
  const report = await probeOrigin(node.origin, FAST);
  assert.equal(report.ok, false);
  assert.equal(byPath(report, '/healthz').kind, 'edge');
  assert.match(byPath(report, '/healthz').actual, /a gateway answers for this origin, not Aerion/);
});

test('a page where the API belongs is an edge, not a broken node', async t => {
  const node = await serve({}, [200, HTML_HEADERS, '<!doctype html><html><head><title>Sign in</title></head><body>Sign in</body></html>']);
  t.after(() => node.close());
  const report = await probeOrigin(node.origin, FAST);
  assert.equal(report.ok, false);
  assert.equal(byPath(report, '/healthz').kind, 'edge');
  assert.match(byPath(report, '/healthz').actual, /this is not Aerion's JSON/);
});

test('a bundle that predates the Atelier entry is a warning, not a failure', async t => {
  const node = await serve({...HOSTED, '/next.html': [404, JSON_HEADERS, '{"error": "Not found"}'], '/api/next/session-check': [404, JSON_HEADERS, '{"error": "Not found"}']});
  t.after(() => node.close());
  const report = await probeOrigin(node.origin, FAST);
  assert.equal(report.ok, true, report.diagnosis || '');
  assert.equal(byPath(report, '/next.html').warning, true);
  assert.ok(report.warnings.some(warning => /predates the Atelier entry \(PR #119\)/.test(warning)), report.warnings.join(' | '));
});

test('the Atelier entry without its contract is a failure', async t => {
  const node = await serve({...HOSTED, '/api/next/session-check': [404, JSON_HEADERS, '{"error": "Not found"}']});
  t.after(() => node.close());
  const report = await probeOrigin(node.origin, FAST);
  assert.equal(report.ok, false);
  assert.match(byPath(report, '/api/next/session-check').actual, /the entry cannot open an archive/);
});

test('a node that is not in hosted mode is not a go-live', async t => {
  const node = await serve({...HOSTED, '/api/session': [401, JSON_HEADERS, '{"error": "Authentication required", "code": "auth_required"}']});
  t.after(() => node.close());
  const report = await probeOrigin(node.origin, FAST);
  assert.equal(report.ok, false);
  assert.match(byPath(report, '/api/session').actual, /AERION_PUBLIC_ORIGIN is unset/);
});

test('an entry document without no-store is not the service', async t => {
  const node = await serve({...HOSTED, '/': [200, {...HTML_HEADERS, 'content-security-policy': "default-src 'self'"}, '<!doctype html><html lang="zh-CN"><head><title>Aerion · 飞行图鉴</title></head><body></body></html>']});
  t.after(() => node.close());
  const report = await probeOrigin(node.origin, FAST);
  assert.equal(report.ok, false);
  assert.match(byPath(report, '/').actual, /the service answers no-store/);
});

test('an unreachable origin is a network fact, not a crash', async () => {
  const report = await probeOrigin('http://127.0.0.1:1', {attempts: 1, timeout: 1000});
  assert.equal(report.ok, false);
  assert.ok(report.checks.every(check => check.kind === 'network'), JSON.stringify(report.checks.map(check => check.kind)));
  assert.match(report.diagnosis, /No answer from http:\/\/127\.0\.0\.1:1/);
  assert.match(report.diagnosis, /not the node/);
});

test('the command exits 0 on a node, 1 on an edge and 2 on a usage error', async t => {
  const good = await serve(HOSTED);
  const bad = await serve({}, [302, {location: 'https://portal.example/?return=x', server: 'cloudflare'}, '']);
  t.after(() => Promise.all([good.close(), bad.close()]));

  const passed = await cli([good.origin, '--attempts', '1', '--timeout', '2000']);
  assert.equal(passed.code, 0, passed.stdout + passed.stderr);
  assert.match(passed.stdout, /verdict: this origin reaches Aerion\./);

  const failed = await cli([bad.origin, '--attempts', '1', '--timeout', '2000']);
  assert.equal(failed.code, 1, failed.stdout + failed.stderr);
  assert.match(failed.stdout, /302 → https:\/\/portal\.example\/\?return=x/);
  assert.match(failed.stdout, /verdict: FAIL — Aerion never answers/);

  const json = JSON.parse((await cli([good.origin, '--json', '--attempts', '1', '--timeout', '2000'])).stdout);
  assert.equal(json.ok, true);
  assert.equal(json.entry, 'classic');
  assert.equal(json.checks.length, CHECKS.length);

  const usage = await cli(['https://aerion.example/prefix']);
  assert.equal(usage.code, 2);
  assert.match(usage.stderr, /give an origin, not a URL with a path/);

  const unknown = await cli(['--nope']);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /unknown option --nope/);
});

test('release verification rejects a healthy stale home and missing or mixed apron modules', async t => {
  const bundle = {'/': HOSTED['/next.html'][2], '/next/airframe.mjs': 'current'};
  const options = {...FAST, bundle};
  const current = {...HOSTED, '/':[200, HOSTED['/'][1], bundle['/']]};
  for (const [routes, valid] of [
    [HOSTED, false],
    [current, false],
    [{...current, '/next/airframe.mjs':[200, {}, 'previous']}, false],
    [{...current, '/next/airframe.mjs':[200, {}, 'current']}, true],
  ]) {
    const node = await serve(routes);
    t.after(() => node.close());
    const report = await probeOrigin(node.origin, options);
    assert.equal(report.ok, valid);
  }
});
