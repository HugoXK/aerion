// Does this public origin reach Aerion? One command answers it, without a
// credential and without following a redirect: a sign-in wall or a portal in
// front of the node is then reported with the `Location` it answered instead
// of being followed into a page that looks like a product.
//
// Every expectation below is an answer the service itself gives on a hosted
// node (server/service.py), so a difference is a fact about the path between
// this machine and the node. Nothing here reads or writes a workspace: the
// probe sends no cookie, no bearer token and no body.
import http from 'node:http';
import https from 'node:https';
import {setTimeout as delay} from 'node:timers/promises';

const MAX_BODY = 512 * 1024;

/** One GET. Redirects are never followed, and the answer is capped. */
function once(origin, pathname, {host, timeout}) {
  const url = new URL(pathname, origin);
  const lib = url.protocol === 'https:' ? https : http;
  return new Promise(resolve => {
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const request = lib.request(url, {method: 'GET', headers: host ? {host} : {}}, response => {
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size <= MAX_BODY) chunks.push(chunk);
        else response.destroy();
      });
      response.on('end', () => finish({
        status: response.statusCode || 0,
        headers: response.headers,
        body: Buffer.concat(chunks).toString('utf8'),
        truncated: size > MAX_BODY,
        error: null,
      }));
      response.on('error', error => finish({status: response.statusCode || 0, headers: response.headers, body: '', truncated: false, error: error.message}));
    });
    request.setTimeout(timeout, () => request.destroy(new Error(`no answer in ${timeout} ms`)));
    request.on('error', error => finish({status: 0, headers: {}, body: '', truncated: false, error: error.message}));
    request.end();
  });
}

/** A network error is retried; an HTTP answer is a fact and is never retried. */
export async function fetchPath(origin, pathname, options = {}) {
  const {host, timeout = 10000, attempts = 3} = options;
  let answer = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    answer = await once(origin, pathname, {host, timeout});
    answer.attempts = attempt;
    if (!answer.error) return answer;
    if (attempt < attempts) await delay(250 * attempt);
  }
  return answer;
}

const parseJson = body => {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
};

const looksLikeHtml = (answer, body) =>
  /text\/html/i.test(answer.headers['content-type'] || '') || /^\s*(<!doctype html|<html)/i.test(body);

/** A short, never-invented description of an answer that is not the expected one. */
function describe(answer) {
  const type = answer.headers['content-type'] || 'no content-type';
  const excerpt = answer.body.replace(/\s+/g, ' ').trim().slice(0, 80);
  return `${answer.status} ${type}${excerpt ? `: ${excerpt}` : ''}`;
}

const fail = (actual, kind = 'answer') => ({ok: false, kind, actual});
const pass = (actual, note = null) => ({ok: true, kind: 'ok', actual, note});
const warn = (actual, note) => ({ok: true, kind: 'ok', warning: true, actual, note});

const network = answer => fail(answer.error, 'network');

/** A redirect, or a page where Aerion's JSON belongs, is something in front of the node. */
function inFront(answer) {
  if (answer.error) return network(answer);
  if (answer.status >= 300 && answer.status < 400) {
    const target = answer.headers.location || '(no Location header)';
    const via = answer.headers.server ? ` (server: ${answer.headers.server})` : '';
    const wall = /cloudflareaccess\.com/i.test(target) || /Cloudflare-Access/i.test(answer.headers['www-authenticate'] || '')
      ? '; the target is a Cloudflare Access sign-in'
      : '';
    return fail(`${answer.status} → ${target}${via}${wall}`, 'edge');
  }
  return null;
}

/** The checks, in the order they are reported. Each judge may read the context. */
export const CHECKS = [
  {
    path: '/healthz',
    expected: '200 JSON {"status":"ok","author":"HugoXK"}',
    judge(answer) {
      const front = inFront(answer);
      if (front) return front;
      if (answer.status !== 200) return fail(describe(answer));
      const data = parseJson(answer.body);
      if (!data) return fail(`${describe(answer)} — this is not Aerion's JSON`, looksLikeHtml(answer, answer.body) ? 'edge' : 'answer');
      if (data.gateway) return fail(`200 {"gateway":"${data.gateway}"} — a gateway answers for this origin, not Aerion`, 'edge');
      if (data.status !== 'ok' || data.author !== 'HugoXK') return fail(`200 ${JSON.stringify(data).slice(0, 120)}`);
      return pass(`status=${data.status} author=${data.author} schema=${data.schema ?? 'unknown'}`);
    },
  },
  {
    path: '/readyz',
    expected: '200 JSON {"status":"ready"}',
    judge(answer) {
      const front = inFront(answer);
      if (front) return front;
      const data = parseJson(answer.body);
      if (answer.status === 503) return fail('503 — the node is still migrating');
      if (answer.status !== 200 || !data || data.status !== 'ready') return fail(describe(answer));
      return pass(`status=ready schema=${data.schema ?? 'unknown'}`);
    },
  },
  {
    path: '/api/session',
    expected: '401 JSON code=auth_required, hosted=true',
    judge(answer, context) {
      const front = inFront(answer);
      if (front) return front;
      const data = parseJson(answer.body);
      if (answer.status !== 401 || !data || data.code !== 'auth_required') return fail(describe(answer));
      if (data.hosted !== true) return fail('401 auth_required without hosted:true — this node is not in hosted mode (AERION_PUBLIC_ORIGIN is unset)');
      context.signup = data.signup || null;
      context.github = data.github?.configured === true;
      context.claim = data.claim === true;
      return pass(`auth_required, hosted, signup=${context.signup ?? 'unknown'}, github=${context.github ? 'configured' : 'unconfigured'}`);
    },
  },
  {
    path: '/',
    expected: '200 HTML with content-security-policy and cache-control: no-store',
    judge(answer, context) {
      const front = inFront(answer);
      if (front) return front;
      if (answer.status !== 200) return fail(describe(answer));
      if (!looksLikeHtml(answer, answer.body)) return fail(`${describe(answer)} — the entry document is not HTML`);
      const csp = answer.headers['content-security-policy'];
      const cache = answer.headers['cache-control'] || '';
      if (!csp) return fail('200 HTML without a content-security-policy header — this is not the service\'s entry document');
      if (!/no-store/i.test(cache)) return fail(`200 HTML with cache-control: ${cache || '(absent)'} — the service answers no-store`);
      const title = (/<title>([^<]*)<\/title>/i.exec(answer.body) || [])[1] || '';
      context.entry = /atelier/i.test(title) ? 'atelier' : 'classic';
      return pass(`entry=${context.entry}, cache-control: no-store, CSP present`);
    },
  },
  {
    path: '/next.html',
    expected: '200 HTML (the Atelier entry)',
    judge(answer, context) {
      const front = inFront(answer);
      if (front) return front;
      if (answer.status === 404) {
        context.nextEntry = false;
        return warn('404', 'this bundle predates the Atelier entry (PR #119); rebuild the image from main to ship it');
      }
      if (answer.status !== 200 || !looksLikeHtml(answer, answer.body)) return fail(describe(answer));
      context.nextEntry = true;
      return pass('200 HTML');
    },
  },
  {
    path: '/api/next/session-check',
    expected: '401 auth_required, or 200 {"bindingVersion":1}',
    judge(answer, context) {
      const front = inFront(answer);
      if (front) return front;
      const data = parseJson(answer.body);
      if (answer.status === 401 && data && data.code === 'auth_required') return pass('401 auth_required — the route exists and needs a session');
      if (answer.status === 200 && data && data.bindingVersion === 1) return pass('200 {"bindingVersion":1}');
      if (answer.status === 404 && context.nextEntry === false) {
        return warn('404', 'the node predates the Atelier contract (PR #119), like the bundle it serves');
      }
      if (answer.status === 404) return fail('404 — the bundle ships the Atelier entry but the node has no /api/next/session-check; the entry cannot open an archive');
      return fail(describe(answer));
    },
  },
  {
    path: '/admin.html',
    expected: '200 HTML (the operator console)',
    judge(answer) {
      const front = inFront(answer);
      if (front) return front;
      if (answer.status !== 200 || !looksLikeHtml(answer, answer.body)) return fail(describe(answer));
      return pass('200 HTML');
    },
  },
  {
    path: '/api/admin/overview',
    expected: '401 admin_unauthorized, or 404 when no operator token is set',
    judge(answer) {
      const front = inFront(answer);
      if (front) return front;
      const data = parseJson(answer.body);
      if (answer.status === 401 && data && data.code === 'admin_unauthorized') return pass('401 admin_unauthorized — the console API is guarded');
      if (answer.status === 404) return pass('404 — no operator token is set, so the console API is absent');
      return fail(describe(answer));
    },
  },
];

/** Run every check against one origin. Never throws for an unreachable origin. */
export async function probeOrigin(origin, options = {}) {
  const context = {origin, host: options.host || null, entry: null, nextEntry: null, signup: null, github: null, claim: null};
  const checks = [];
  const expected = options.bundle || {};
  const additional = Object.keys(expected).filter(path => !CHECKS.some(check => check.path === path));
  const files = additional.map(path => ({
    path, expected: '200 matching release file',
    judge: answer => inFront(answer) || (answer.status === 200 ? pass('200') : fail(describe(answer))),
  }));
  for (const check of [...CHECKS, ...files]) {
    const answer = await fetchPath(origin, check.path, options);
    let verdict = check.judge(answer, context);
    if (Object.hasOwn(expected, check.path) && verdict.ok) {
      if (answer.status !== 200 || answer.body !== expected[check.path]) {
        verdict = fail(check.path === '/' ? 'deployed home differs from the local Atelier build' :
          'missing or stale build file (HTTP ' + answer.status + ')');
      } else {
        verdict = pass('matches local build');
      }
    }
    checks.push({
      path: check.path,
      expected: check.expected,
      status: answer.status,
      attempts: answer.attempts,
      ok: verdict.ok,
      warning: verdict.warning === true,
      kind: verdict.kind,
      actual: verdict.actual,
      note: verdict.note || null,
    });
  }
  const failures = checks.filter(check => !check.ok);
  const warnings = checks.filter(check => check.ok && check.warning);
  // Two facts a hosted node reports about itself and that no page shows.
  if (context.github === false) warnings.push({path: '/api/session', note: 'GitHub sign-in is not configured (AERION_GITHUB_CLIENT_ID and AERION_GITHUB_CLIENT_SECRET are unset): the two sign-in navigations answer /?github_error=unconfigured'});
  if (context.claim === true) warnings.push({path: '/api/session', note: 'no owner has claimed this node yet (claim: true); the first owner claims it with AERION_BOOTSTRAP_TOKEN'});
  const report = {
    origin,
    host: context.host,
    ok: failures.length === 0,
    entry: context.entry,
    checks,
    warnings: warnings.map(item => `${item.path}: ${item.note || item.actual}`),
    diagnosis: null,
  };
  report.diagnosis = diagnose(report, failures);
  return report;
}

function diagnose(report, failures) {
  if (!failures.length) return null;
  const target = report.host ? `${report.origin} (Host: ${report.host})` : report.origin;
  const edge = failures.find(failure => failure.kind === 'edge');
  if (edge) {
    return `Aerion never answers on ${target}: ${edge.path} answered ${edge.actual}. Something in front of the node — a tunnel, a proxy or a sign-in wall — answers for this hostname. The node publishes 127.0.0.1:4174 (deploy/hosted/docker-compose.yml): route this hostname to it, keep it out of any sign-in wall, and run this check again.`;
  }
  if (failures.every(failure => failure.kind === 'network')) {
    return `No answer from ${target}: ${failures[0].actual}. That is the path between this machine and the origin, not the node.`;
  }
  return `${failures.length} of ${report.checks.length} checks failed on ${target}: ${failures.map(failure => `${failure.path} (${failure.actual})`).join('; ')}`;
}

const ENTRY_NAMES = {atelier: 'Atelier (src/next.html)', classic: 'the classic entry (src/index.html)'};

/** A plain-text report: one line per check, then the facts and the verdict. */
export function formatReport(report) {
  const width = Math.max(...report.checks.map(check => check.path.length)) + 2;
  const lines = report.checks.map(check => {
    const mark = check.ok ? (check.warning ? 'warn' : 'ok') : 'FAIL';
    const status = check.status ? String(check.status) : '—';
    return `GET ${check.path.padEnd(width)} ${status.padStart(3)}  ${mark.padEnd(4)}  ${check.actual}`;
  });
  lines.push('');
  lines.push(`origin:  ${report.origin}${report.host ? `  (Host: ${report.host})` : ''}`);
  if (report.entry) lines.push(`entry:   ${ENTRY_NAMES[report.entry]}`);
  if (report.warnings.length) {
    lines.push('warnings:');
    for (const warning of report.warnings) lines.push(`  - ${warning}`);
  }
  lines.push(report.ok ? 'verdict: this origin reaches Aerion.' : `verdict: FAIL — ${report.diagnosis}`);
  return lines.join('\n');
}
