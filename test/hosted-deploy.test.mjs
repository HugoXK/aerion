import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';

const read = name => readFile(new URL('../' + name, import.meta.url), 'utf8');

const compose = await read('deploy/hosted/docker-compose.yml');
const example = await read('deploy/hosted/aerion.env.example');
const nginx = await read('deploy/hosted/nginx.conf.example');
const backup = await read('deploy/hosted/backup.sh');
const service = await read('server/service.py');
const deploy = await read('docs/DEPLOY.md');
const ci = await read('.github/workflows/ci.yml');
const ignore = await read('.gitignore');
const dockerignore = await read('.dockerignore');
const localCompose = await read('docker-compose.yml');

// The hosted kit is the packaged deployment (issue #89). It is read by an
// operator on a machine nobody here can reach, and the container job is the
// only place it is executed, so the rules the service relies on are pinned
// here: one proxy hop, a loopback publish, no secret in a tracked file, and a
// runbook and a CI job that use the same files.

test('the hosted compose file publishes loopback only and keeps the container narrow', () => {
  assert.match(compose, /^name: aerion-hosted$/m, 'its project name differs from the local one');
  assert.notEqual(compose.match(/^name: (\S+)$/m)[1], localCompose.match(/^name: (\S+)$/m)[1]);
  assert.match(compose, /context: \.\.\/\.\./, 'the build context is the repository root');
  assert.match(compose, /- "127\.0\.0\.1:\$\{AERION_HOST_PORT:-4174\}:4174"/);
  assert.doesNotMatch(compose, /0\.0\.0\.0:|network_mode|privileged|--privileged/);
  // The volume the service mounts must be declared, or Compose refuses the
  // file as soon as AERION_DATA_VOLUME names another volume — which is how a
  // restore is switched on.
  const source = compose.match(/^\s+- ([a-z0-9-]+):\/data$/m)[1];
  assert.doesNotMatch(compose, /\$\{AERION_DATA_VOLUME[^}]*\}:\/data/);
  const [, volumes] = compose.split(/^volumes:\n/m);
  assert.match(volumes, new RegExp(`^  ${source}:$`, 'm'), 'the mounted volume is declared');
  assert.match(volumes, /name: \$\{AERION_DATA_VOLUME:-aerion-hosted-data\}/);
  assert.match(compose, /env_file:\n\s+- \.\/aerion\.env/);
  assert.match(compose, /AERION_TENANCY: "1"/, 'the identity layer is not left to the env file');
  assert.match(compose, /read_only: true/);
  assert.match(compose, /tmpfs:\n\s+- \/tmp/, 'a read-only root still needs a writable /tmp');
  assert.match(compose, /no-new-privileges:true/);
  assert.match(compose, /cap_drop:\n\s+- ALL/);
  assert.match(compose, /\/readyz/, 'the health probe waits for the migration');
});

test('the env example documents every variable the service reads and carries no value', async () => {
  const directory = new URL('../server/', import.meta.url);
  const modules = (await readdir(directory)).filter(name => name.endsWith('.py'));
  const sources = await Promise.all(modules.map(name => readFile(new URL(name, directory), 'utf8')));
  const names = new Set(sources.flatMap(source => [...source.matchAll(/AERION_[A-Z_]+/g)].map(match => match[0])));
  assert.ok(names.size >= 13, 'the service reads the hosted settings by name');
  for (const name of names) {
    assert.ok(example.includes(name) || compose.includes(name), `${name} is read by the service but undocumented`);
  }
  for (const [name, value] of [
    ['AERION_PUBLIC_ORIGIN', 'https://aerion.example'],
    ['AERION_SIGNUP', 'invite'],
    ['AERION_MAX_WORKSPACES', '5'],
    ['AERION_MAX_TENANTS', '0'],
    ['AERION_GITHUB_CLIENT_ID', ''],
    ['AERION_GITHUB_CLIENT_SECRET', ''],
    ['AERION_BOOTSTRAP_TOKEN', ''],
    ['AERION_ADMIN_TOKEN', ''],
    ['AERION_LOCAL_MODEL_URL', ''],
    ['AERION_LOCAL_MODEL_NAME', ''],
    ['AERION_LOCAL_MODEL_TIMEOUT', '5'],
  ]) {
    assert.ok(example.split('\n').includes(`${name}=${value}`), `${name} must be ${value || 'empty'} in the example`);
  }
  assert.match(example, /# AERION_CLOUD=0/, 'the one switch that is off by default is shown commented');
});

test('the proxy example preserves the Host, overwrites X-Forwarded-For and never caches an API answer', () => {
  assert.match(nginx, /server 127\.0\.0\.1:4174;/);
  assert.match(nginx, /listen 127\.0\.0\.1:/, 'the listener is not reachable from outside the machine');
  assert.match(nginx, /proxy_set_header Host \$host;/);
  assert.match(nginx, /^\s*proxy_set_header X-Forwarded-For \$remote_addr;/m);
  assert.doesNotMatch(nginx, /\$proxy_add_x_forwarded_for/, 'appending would make the right-most hop the proxy');
  // A leg attachment may be up to 25 MB (issue #116), so the proxy must not
  // refuse a file at that cap before the service answers its own 413.
  assert.match(nginx, /client_max_body_size 26m;/);
  assert.match(nginx, /location \/api\/ \{\n\s+proxy_no_cache 1;\n\s+proxy_cache_bypass 1;/);
  assert.doesNotMatch(nginx, /proxy_cache\s+\w+;/, 'no cache zone is defined');
});

test('the backup script writes a private, complete archive with a manifest and restores without a live credential', () => {
  assert.match(backup, /^#!/, 'it is a script');
  assert.match(backup, /os\.umask\(0o077\)/);
  assert.match(backup, /O_CREAT \| os\.O_EXCL, 0o600/, 'the archive is created private and never overwrites');
  assert.match(backup, /info\.mode = 0o600/, 'every member is private');
  assert.match(backup, /source_db\.backup\(target_db\)/, 'databases are copied online, not as files');
  assert.match(backup, /mode=ro/, 'the source is opened read-only, so a vanished file is never created again');
  assert.match(backup, /not item\[0\]\.endswith\("\.control\.db"\)/, 'the control database is copied first');
  assert.match(backup, /\.partial/, 'an unfinished archive never gets a backup\'s name');
  assert.match(backup, /MANIFEST\.sha256/, 'the archive carries a manifest');
  assert.match(backup, /"%s  %s" % \(digest, relative\)/, 'the manifest is in sha256sum -c format');
  assert.match(backup, /--with-model-keys/);
  assert.match(backup, /--verify/);
  assert.match(backup, /--restore/);
  assert.match(backup, /--self-test/);
  assert.match(backup, /def revoke_credentials/, 'a restored node has no live credential');
  assert.match(backup, /UPDATE sessions SET revoked=/);
  assert.match(backup, /UPDATE sync_peers SET revoked=1/);
  assert.match(backup, /prefix="\.aerion-restore-", dir=str\(data\)/, 'a restore is staged inside the target');
  const imported = [...backup.matchAll(/^import (\w+)/gm)].map(match => match[1]).sort();
  assert.deepEqual(imported, ['hashlib', 'io', 'os', 'shutil', 'sqlite3', 'sys', 'tarfile', 'tempfile', 'time', 'urllib'],
    'standard library only');
});

test('the service refuses a data directory a restore did not finish', () => {
  const marker = '.aerion-restore-incomplete';
  assert.ok(backup.includes(marker), 'the restore script marks the directory');
  assert.match(service, new RegExp(`RESTORE_MARKER="${marker.replace('.', '\\.')}"`));
  assert.match(service, /def refuse_incomplete_restore\(database\):/);
  assert.match(service, /refuse_incomplete_restore\(database\)\n    log=log or emit/, 'the check runs before anything is served');
});

test('the runbook, CI and ignore files use the kit', () => {
  for (const fragment of [
    'deploy/hosted/docker-compose.yml', 'aerion.env.example', 'nginx.conf.example', 'backup.sh',
    '/healthz', '/api/session', 'AERION_BOOTSTRAP_TOKEN', 'AERION_ADMIN_TOKEN', '--restore', '/backups/',
    'chmod 711', 'chmod 644', 'uid 10001', 'MANIFEST.sha256', '.aerion-restore-incomplete',
  ]) {
    assert.ok(deploy.includes(fragment), `docs/DEPLOY.md must mention ${fragment}`);
  }
  assert.ok(ci.includes('docker compose -f deploy/hosted/docker-compose.yml config --quiet'));
  assert.ok(ci.includes('sh deploy/hosted/backup.sh --self-test'));
  assert.ok(ci.includes('AERION_PUBLIC_ORIGIN=https://aerion.example'));
  assert.ok(ci.includes('--restore'), 'CI restores a backup into a second volume');
  assert.ok(ci.includes('AERION_DATA_VOLUME=aerion-hosted-restore'), 'CI switches the node to the restored volume');
  assert.ok(ci.includes('AERION_DATA_VOLUME=aerion-hosted-restore-host'), 'CI also restores from a directory on the host');
  assert.ok(ignore.split('\n').includes('deploy/hosted/aerion.env'));
  assert.ok(ignore.split('\n').includes('/backups/'));
  assert.ok(dockerignore.split('\n').includes('deploy/hosted/aerion.env'));
});
