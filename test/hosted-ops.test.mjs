import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';

// Operating a hosted node (issue #112). Two commands run on the machine that
// operates the node — a daily verified backup and a five-minute check — and the
// node reads back what the backup recorded. The scripts are read by an operator
// on a machine nobody here can reach, so the contract between the three is
// pinned here: one result file with one name, one stamp and one archive name;
// a check that sends no credential and follows no redirect; units that carry no
// secret; a status page that claims no live data; and a product that shows the
// operator's own links and the id of the request that failed, and nothing else.

const read = name => readFile(new URL('../' + name, import.meta.url), 'utf8');

const ops = await read('deploy/hosted/hosted_ops.py');
const scheduler = await read('deploy/hosted/scheduled-backup.sh');
const check = await read('deploy/hosted/hosted-check.sh');
const backup = await read('deploy/hosted/backup.sh');
const status = await read('deploy/hosted/status.html');
const example = await read('deploy/hosted/aerion.env.example');
const service = await read('server/service.py');
const oplog = await read('server/oplog.py');
const deploy = await read('docs/DEPLOY.md');
const ci = await read('.github/workflows/ci.yml');
const support = await read('src/support.mjs');
const worker = await read('src/sw.js');
const gate = await read('src/session-gate.mjs');
const shell = await read('src/app.mjs');
const client = await read('src/workspace-api.mjs');
const units = Object.fromEntries(await Promise.all(
  ['aerion-backup.service', 'aerion-backup.timer', 'aerion-check.service', 'aerion-check.timer']
    .map(async name => [name, await read('deploy/hosted/' + name)])));

const importsOf = source => [...source.matchAll(/^(?:import ([\w.]+)|from ([\w.]+) import)/gm)]
  .map(match => match[1] || match[2]).sort();
const shared = source => {
  const found = importsOf(source);
  assert.equal(found.filter(name => name === 'hosted_ops').length, 1, 'the shared module is imported once');
  return found.filter(name => name !== 'hosted_ops');
};

test('the scheduler writes the result file the node reads, in the shape the node parses', () => {
  const resultFile = ops.match(/^RESULT_FILE = "([^"]+)"$/m)[1];
  assert.equal(resultFile, 'last-backup.json');
  assert.equal(service.match(/^BACKUP_RESULT="([^"]+)"$/m)[1], resultFile);

  // One stamp: UTC, seconds, Z. The node prints milliseconds when it answers,
  // so a scheduler that copied the node's own format would be unreadable.
  const stamp = ops.match(/^STAMP = re\.compile\(r"([^"]+)"\)$/m)[1];
  assert.equal(stamp, '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}Z$');
  assert.ok(service.includes('dt.datetime.strptime(str(raw.get("at")),"%Y-%m-%dT%H:%M:%SZ")'));
  assert.ok(ops.includes('time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime('));
  assert.ok(new RegExp(stamp).test('2026-12-18T10:15:00Z'));
  assert.equal(new RegExp(stamp).test('2026-12-18T10:15:00.000Z'), false);

  // One archive name, the one backup.sh writes: the capture groups do not
  // change what the two patterns accept.
  const archive = ops.match(/^ARCHIVE_NAME = re\.compile\(r"([^"]+)"\)$/m)[1];
  const nodeArchive = service.match(/^_ARCHIVE_NAME=re\.compile\(r"([^"]+)"\)$/m)[1];
  assert.equal(archive.replace(/[()]/g, ''), nodeArchive.replace(/[()]/g, ''));
  assert.ok(backup.includes('stem = "aerion-backup-" + time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())'));
  assert.ok(backup.includes('"%s-%d.tar.gz" % (stem, suffix)'));
  const archivePattern = new RegExp(archive);
  for (const name of ['aerion-backup-20261218T101500Z.tar.gz', 'aerion-backup-20261218T101500Z-1.tar.gz',
    'aerion-backup-20261218T101500Z-99.tar.gz']) {
    assert.ok(archivePattern.test(name), name);
  }
  for (const name of ['.aerion-backup-20261218T101500Z.tar.gz.partial-12', 'aerion-backup-20261218T1015Z.tar.gz',
    'aerion-backup-20261218T101500Z-1.tar.gz.partial', 'aerion-backup-20261218T101500Z.tar.gz/',
    '../aerion-backup-20261218T101500Z.tar.gz', 'aerion-backup-20261218T101500Z.zip', 'aerion-backup-20261218T101500Z-1x.tar.gz']) {
    assert.equal(archivePattern.test(name), false, name);
  }

  // The result's words: two outcomes, three error codes, six fields.
  assert.ok(ops.includes('"result": result if result in ("ok", "failed") else "failed"'));
  assert.ok(service.includes('raw.get("result") not in ("ok","failed")'));
  const codes = [...ops.match(/^RESULT_CODES = \((.*)\)$/m)[1].matchAll(/"([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(codes, ['backup_failed', 'no_new_archive', 'verify_failed']);
  const nodeCode = new RegExp(service.match(/^_RESULT_CODE=re\.compile\(r"([^"]+)"\)$/m)[1]);
  for (const code of codes) {
    assert.ok(nodeCode.test(code), code);
    assert.ok(scheduler.includes(`"${code}"`), code);
  }
  const payload = ops.match(/^def result_payload[\s\S]*?return \{([\s\S]*?)\n    \}/m)[1];
  assert.deepEqual([...payload.matchAll(/^\s+"(\w+)":/gm)].map(match => match[1]),
    ['result', 'verified', 'at', 'archive', 'bytes', 'error']);
  // A result the node cannot read is unknown, never a success and never "none".
  assert.ok(service.includes('state={"known":False,"reason":"no_result","archives":len(archives)}'));
  assert.ok(service.includes('"known":True,\n        "reason":None,'));
});

test('both scheduled commands are POSIX shell around standard-library Python', () => {
  for (const [name, source, imports] of [
    ['scheduled-backup.sh', scheduler, ['argparse', 'json', 'pathlib', 'sqlite3', 'subprocess', 'sys', 'tempfile']],
    ['hosted-check.sh', check, ['argparse', 'http.server', 'json', 'pathlib', 'sqlite3', 'sys', 'tempfile',
      'threading', 'time', 'urllib.error', 'urllib.parse', 'urllib.request']],
  ]) {
    assert.match(source, /^#!\/bin\/sh\n/m, name);
    assert.match(source, /^set -eu\n/m, name);
    assert.match(source, /^exec python3 - "\$0" "\$@" <<'PY'\n/m, name);
    assert.match(source, /Python 3 standard library only\./, name);
    assert.deepEqual(shared(source), imports, name);
    assert.ok(source.includes('sys.path.insert(0, str(HERE))'), name);
    assert.ok(source.includes('if argv[:1] == ["--self-test"]:'), name);
    assert.doesNotMatch(source, /requests|httpx|pip install|curl |wget |\/usr\/bin\/env python/, name);
  }
  assert.deepEqual(importsOf(ops), ['calendar', 'json', 're', 'subprocess', 'time']);
  // The backup never reaches the network at all; the check reaches one address.
  assert.doesNotMatch(scheduler, /urllib|http\.client|socket/);
  assert.ok(check.includes('origin.rstrip("/") + "/readyz"'));
  assert.doesNotMatch(check, /\/healthz|\/api\//, 'the check asks the node one question');
});

test('the scheduled backup records one private result and only reads the data directory', () => {
  // Written beside the archives, atomically, with no group or world permission.
  assert.ok(ops.includes("script = ('umask 077; d=$1; t=\"$d/.' + RESULT_FILE + '.$$\"; '"));
  assert.ok(ops.includes("'cat > \"$t\" && mv \"$t\" \"$d/' + RESULT_FILE + '\"')"));
  assert.ok(ops.includes('body = json.dumps(payload, ensure_ascii=False, sort_keys=True) + "\\n"'));
  // The data directory is an argument of the archive command and nothing else.
  assert.ok(scheduler.includes('arguments = [data, dest] + (["--with-model-keys"] if with_keys else [])'));
  assert.ok(scheduler.includes('if not node.write_result(dest, payload):'));
  assert.ok(scheduler.includes('return 0 if result == "ok" and verified else 1'));
  // The self-test proves both, and proves that a failed run is recorded as failed.
  assert.ok(scheduler.includes('st_mode & 0o077 == 0, "the result file is private"'));
  assert.ok(scheduler.includes('assert sorted(item.name for item in data.iterdir()) == before'));
  assert.ok(scheduler.includes('("failed", False, "backup_failed")'));
  assert.ok(scheduler.includes('("failed", False, "verify_failed")'));
  // In a container the script is piped in, so the image carries no copy of it.
  assert.ok(ops.includes('return ["docker", "compose", "-f", self.compose, "exec", "-T", self.service]'));
  assert.ok(ops.includes('return subprocess.run(self._prefix() + ["sh", "-s", "--", *args], stdin=source,'));
  assert.ok(ops.includes('subprocess.run(["sh", str(backup_script), *args], capture_output=True'));
});

test('the hosted check sends no credential, follows no redirect and fails on anything but a ready node', () => {
  assert.ok(check.includes('class NoRedirect(urllib.request.HTTPRedirectHandler):'));
  assert.match(check, /def redirect_request\(self, req, fp, code, msg, headers, newurl\):\n\s+return None/);
  assert.ok(check.includes('headers={"Accept": "application/json"}'));
  assert.doesNotMatch(check, /Authorization|Cookie|Bearer|X-Admin-Token|AERION_ADMIN_TOKEN/);
  assert.match(check, /parts\.scheme in \("http", "https"\) and bool\(parts\.netloc\) and not parts\.username\n\s+and not parts\.password and not parts\.query and not parts\.fragment/);
  assert.ok(check.includes('return 2\n'), 'a usage error is neither a pass nor a failed check');
  for (const name of ['readyz', 'backup', 'age', 'result']) assert.ok(check.includes(`line("${name}",`), name);
  assert.ok(check.includes('elif status == 503:'));
  assert.ok(check.includes('elif stage(body) == "unreadable":'));
  assert.ok(check.includes('raw["result"] != "ok" or raw.get("verified") is not True'));
  assert.ok(check.includes('age > options.max_age'));
  assert.ok(check.includes('DEFAULT_MAX_AGE = 172800'));
  // A failure names the runbook's next step, and the runbook has that step.
  for (const heading of ['节点未就绪', '备份失败']) {
    assert.ok(check.includes(`docs/DEPLOY.md, ${heading}`), heading);
    assert.ok(deploy.includes(`#### ${heading} (`), `docs/DEPLOY.md has no "${heading}" section`);
  }
  assert.ok(check.includes('assert code == 1 and "503" in text and "readyz" in text and "节点未就绪" in text, text'));
});

test('the timer units run the two scripts from the repository and carry no credential', () => {
  for (const [name, script] of [['aerion-backup', 'scheduled-backup.sh'], ['aerion-check', 'hosted-check.sh']]) {
    const unit = units[`${name}.service`];
    const timer = units[`${name}.timer`];
    assert.match(unit, /^Type=oneshot$/m, name);
    assert.match(unit, /^EnvironmentFile=-\/etc\/aerion\/hosted-ops\.env$/m, name);
    const exec = unit.match(/^ExecStart=(.*)$/m)[1];
    assert.ok(exec.startsWith(`/bin/sh \${AERION_REPO}/deploy/hosted/${script} `), exec);
    assert.ok(exec.includes('--compose ${AERION_REPO}/deploy/hosted/docker-compose.yml'), exec);
    assert.ok(exec.includes('/data/backup'), exec);
    assert.doesNotMatch(exec, /--with-model-keys|TOKEN|SECRET|PASSWORD|KEY/, exec);
    assert.match(timer, new RegExp(`^Unit=${name}\\.service$`, 'm'), name);
    assert.match(timer, /^WantedBy=timers\.target$/m, name);
    assert.doesNotMatch(timer, /ExecStart/, name);
    assert.ok(unit.includes('AERION_REPO=/etc/aerion/hosted-ops.env') || unit.includes('/etc/aerion/hosted-ops.env'), name);
  }
  assert.match(units['aerion-backup.service'], /^Requires=docker\.service$/m);
  assert.match(units['aerion-backup.timer'], /^Persistent=true$/m);
  assert.match(units['aerion-backup.timer'], /^OnCalendar=\*-\*-\* 03:17:00$/m);
  assert.match(units['aerion-check.timer'], /^OnBootSec=2min$/m);
  assert.match(units['aerion-check.timer'], /^OnUnitActiveSec=5min$/m);
  // The archive destination the units use is the directory the node reads by default.
  assert.ok(service.includes('backup_dir=os.environ.get("AERION_BACKUP_DIR","").strip() or str(Path(database).parent/"backup")'));
});

test('the status page is a hand-updated static page that claims no live data', () => {
  assert.match(status, /^<!doctype html>\n/);
  assert.ok(status.includes('<html lang="zh-CN">'));
  assert.ok(status.includes('<meta name="robots" content="noindex">'));
  assert.doesNotMatch(status, /<script|<link |@import|src=|https?:\/\/|<form|<iframe/i);
  assert.ok(status.includes('不是实时数据'));
  assert.ok(status.includes('<code>/readyz</code>'));
  assert.ok(status.includes('请求编号'));
  const headers = [...status.matchAll(/<th(\s[^>]*)>/g)].map(match => match[1]);
  assert.equal(headers.length, 3);
  for (const attributes of headers) assert.match(attributes, /scope="col"/);
  // Every placeholder is still a placeholder: the repository supplies no address.
  const placeholders = [...status.matchAll(/【[^】]+】/g)].map(match => match[0]);
  assert.ok(placeholders.length >= 8, `found ${placeholders.length} placeholders`);
  for (const text of ['【支持链接】', '【年-月-日T时:分:秒Z】', '【运营中 / 降级 / 中断】']) {
    assert.ok(placeholders.includes(text), text);
  }
  assert.deepEqual([...status.matchAll(/href="([^"]*)"/g)].map(match => match[1]), ['【支持链接】']);
  assert.doesNotMatch(status, /example\.|[\w.+-]+@[\w.-]+\.[a-z]{2,}|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/,
    'no address, mailbox or date was filled in');
});

test('the env example leaves the operator links and the backup directory empty', () => {
  const lines = example.split('\n');
  for (const name of ['AERION_SUPPORT_URL', 'AERION_STATUS_URL', 'AERION_BACKUP_DIR']) {
    assert.ok(lines.includes(`${name}=`), `${name} must be empty in the example`);
  }
  assert.ok(example.includes('One https or mailto link of at most 200 characters'));
  assert.ok(example.includes('deploy/hosted/status.html'));
  assert.ok(example.includes('deploy/hosted/scheduled-backup.sh'));
  assert.ok(example.includes('GET /api/admin/metrics'));
  assert.ok(example.includes('last-backup.json'));
  // The only address in the file is the example origin it always carried.
  assert.deepEqual([...example.matchAll(/https?:\/\/\S+/g)].map(match => match[0]), ['https://aerion.example']);
});

test('CI runs the self-tests, the host path and the runbook names every file', () => {
  for (const command of ['sh deploy/hosted/backup.sh --self-test',
    'sh deploy/hosted/scheduled-backup.sh --self-test', 'sh deploy/hosted/hosted-check.sh --self-test']) {
    assert.ok(ci.split('\n').some(line => line.trim() === `- run: ${command}`), command);
  }
  assert.ok(ci.includes('sh deploy/hosted/scheduled-backup.sh --compose deploy/hosted/docker-compose.yml /data /data/backup'));
  assert.ok(ci.includes('sh deploy/hosted/hosted-check.sh --compose deploy/hosted/docker-compose.yml \\'));
  assert.ok(ci.includes('--origin http://127.0.0.1:1 --dest-dir /data/backup'));
  assert.ok(ci.includes('http://127.0.0.1:4174/api/admin/metrics'));
  for (const fragment of ['scheduled-backup.sh', 'hosted-check.sh', 'hosted_ops.py', 'status.html',
    'aerion-backup.service', 'aerion-backup.timer', 'aerion-check.service', 'aerion-check.timer',
    '/etc/aerion/hosted-ops.env', 'systemctl enable --now aerion-backup.timer aerion-check.timer',
    'last-backup.json', '/api/admin/metrics', 'AERION_SUPPORT_URL', 'AERION_STATUS_URL', 'AERION_BACKUP_DIR',
    'X-Request-Id', 'backup_failed', 'no_new_archive', 'verify_failed']) {
    assert.ok(deploy.includes(fragment), `docs/DEPLOY.md must mention ${fragment}`);
  }
});

test('the node makes its own request id and accepts only an https or mailto operator link', () => {
  assert.ok(service.includes('self.request_id=secrets.token_hex(8)'));
  assert.ok(service.includes('self.send_header("X-Request-Id",self.request_id)'));
  assert.ok(service.includes('extra.pop("X-Request-Id",None)'), 'a caller cannot choose the id');
  assert.ok(oplog.includes('"requestId"'), 'the log line carries it');
  assert.ok(service.includes('def _operator_link(name):'));
  assert.ok(service.includes('len(raw)<=200'));
  assert.ok(service.includes('if usable and parts.scheme=="https":'));
  assert.ok(service.includes('elif usable and parts.scheme=="mailto":'));
  assert.ok(service.includes('raise SystemExit("%s must be one https or mailto link'));
  // The product renders the same two schemes and nothing else, whatever a node answered.
  assert.ok(support.includes('const LINK = /^(?:https:\\/\\/|mailto:)/i;'));
  assert.ok(support.includes('const ID = /^[A-Za-z0-9._-]{8,64}$/;'));
  assert.ok(support.includes("anchor.rel = 'noopener noreferrer';"));
});

test('the support line is loaded on demand, precached, and quotes only a request that failed', async () => {
  const directory = new URL('../src/', import.meta.url);
  const modules = (await readdir(directory)).filter(name => name.endsWith('.mjs'));
  const sources = await Promise.all(modules.map(name => readFile(new URL(name, directory), 'utf8')));
  // Nothing imports it statically, so it is not part of the first-visit bundle.
  for (const [index, source] of sources.entries()) assert.doesNotMatch(source, /from '\.\/support\.mjs'/, modules[index]);
  assert.ok(sources.filter(source => source.includes("import('./support.mjs')")).length >= 2);
  // It is in the shell, so the line still renders when the page is read offline.
  assert.ok(worker.includes("'./support.mjs',"));
  assert.ok(worker.includes("const VERSION = 'aerion-shell-v100';"));
  assert.ok(worker.includes("'./next/boarding-pass-ui.mjs',"));
  assert.ok(worker.includes("'./next/flight-editor.mjs',"));
  assert.ok(worker.includes("'./next/editor-search.mjs',"));
  assert.ok(worker.includes("'./next/archive-tools.mjs',"));
  assert.ok(worker.includes("'./next/device-files.mjs',"));
  assert.ok(worker.includes("'./next/boarding-pass.mjs',"));
  assert.ok(worker.includes("'./next/selection.mjs',"));
  assert.ok(worker.includes("'./next/research-plan.mjs',"));

  // A gate that only asks for a sign-in shows the links alone; a failure adds
  // the id of a request this page saw fail — and a redirect failure has none.
  assert.ok(gate.includes('const failed = Boolean(message || reason || suspended);'));
  assert.ok(gate.includes("showSupport(reason || suspended ? error?.requestId : '', failed);"));
  assert.ok(support.includes("if (failed) {"));
  assert.ok(support.includes("if (!links.length) text.push('这个节点没有配置支持链接。');"));

  // Only a request that began after the failure may clear the line.
  assert.ok(client.includes('let sequence = 0;'));
  assert.ok(client.includes('sequence: ++sequence }'));
  assert.ok(client.includes("const recovered = started => emit('aerion-recovered', { sequence: started });"));
  assert.equal(client.split('const started = ++sequence;').length - 1, 2);
  // The rule itself lives with the line, in the module loaded on demand.
  assert.match(support, /let lastProblem\s*=\s*0;/);
  assert.match(support, /if \(sequence > lastProblem\) lastProblem = sequence;/);
  assert.match(support, /\} else if \(sequence > lastProblem\) clearSupport\(node\);/);
  assert.ok(shell.includes("for(const name of ['aerion-problem','aerion-recovered'])window.addEventListener(name,"
    + "event=>import('./support.mjs').then(m=>m.line($('support-line'),name,event.detail)).catch(()=>{}));"));
});
