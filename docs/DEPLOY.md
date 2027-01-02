# Deployment

Status: current for `v1.2.0`. Precedence: [plan/README.md](plan/README.md#0-precedence).

Aerion runs in three shapes, and all three are in this repository:

| Shape | What it is | Start |
| --- | --- | --- |
| Single user (default) | one archive, one process token, loopback only | `npm start`, or the container |
| Local identity | several workspaces on one machine, claimed on loopback | `python3 server/service.py --tenancy` |
| Hosted node | the same service behind a TLS proxy on a public origin, GitHub sign-in, optional self-service tenants | `AERION_PUBLIC_ORIGIN=… python3 server/service.py --tenancy` |

A hosted node is a node you operate: the project runs no service for you. The
packaged deployment is `deploy/hosted/` and the runbook is below; what a hosted
node does and does not promise is recorded in
[ADR-0012](adr/0012-github-identity.md),
[ADR-0018](adr/0018-cloud-sign-up.md),
[ADR-0020](adr/0020-operator-console.md) and
[ADR-0021](adr/0021-hosted-launch-kit.md). The real GitHub path has not been run
against GitHub from this repository — no OAuth App is registered — so the first
live sign-in is the verification step.

## Hosted node

The kit is `deploy/hosted/`:

| File | What it is |
| --- | --- |
| `docker-compose.yml` | the image, the identity layer, a loopback publish, a named volume, a read-only root |
| `aerion.env.example` | every setting the node reads; copy it to `aerion.env` |
| `nginx.conf.example` | the one proxy hop the service trusts |
| `backup.sh` | online backup, verification and restore of the whole data directory |
| `scheduled-backup.sh`, `hosted-check.sh`, `hosted_ops.py` | the daily backup and the five-minute check, and the result file the node reads |
| `aerion-backup.service`, `aerion-backup.timer`, `aerion-check.service`, `aerion-check.timer` | systemd units that run the two scripts |
| `status.html` | a static status page you publish yourself; the node never serves it |

The service is one process: a GitHub sign-in that starts on it must finish on
it (the flow state is in memory). Do not put a second replica or a load
balancer in front of it. The rate limits are counted in the control database
and so are shared by any process that opens it, but the sign-in flow is not.

### 1. Before the first start

- A machine with Docker and the Compose plugin (v2 or later), and the
  repository.
- A public hostname whose TLS ends at an edge you control, which forwards to a
  proxy on the same machine.
- A GitHub OAuth App (web application) whose callback URL is exactly
  `https://<host>/api/auth/github/callback`. The client id and secret go into
  the env file. Without them the node starts and the two sign-in navigations
  answer `/?github_error=unconfigured`.
- Two secrets of at least 32 characters each: `openssl rand -hex 32`, once for
  `AERION_BOOTSTRAP_TOKEN` and once for `AERION_ADMIN_TOKEN`.

### 2. Configure

```sh
cp deploy/hosted/aerion.env.example deploy/hosted/aerion.env
$EDITOR deploy/hosted/aerion.env
```

`aerion.env` is ignored by git and never enters the image. `AERION_PUBLIC_ORIGIN`
must be the origin a browser uses — `https`, no path, not a private address —
and a value the service cannot use stops the process before the database is
opened. The comments in the file say what each setting does; the rest of this
runbook uses `https://aerion.example`.

### 3. Start

```sh
docker compose -f deploy/hosted/docker-compose.yml up -d --build
curl -fsS http://127.0.0.1:4174/readyz
```

`/readyz` answers 503 while the schema migration runs and 200 when the node is
ready. The container publishes `127.0.0.1:4174` only; `AERION_HOST_PORT` moves
it, `AERION_DATA_VOLUME` names the volume.

### 4. Put the proxy in front

Merge `nginx.conf.example` into the nginx configuration you already run, run
`nginx -t`, then reload. Three rules matter and the service checks the first
two:

1. The `Host` the browser sent reaches the service unchanged. It answers `403`
   to any other `Host`.
2. `X-Forwarded-For` is overwritten with the client the edge saw, never
   appended to. The service reads the right-most hop as the client and keys the
   per-client limits on it — sign-in 20 per minute, operator 60 per minute. If
   every request arrives with the same value, everybody shares one bucket.
3. Nothing between the edge and the listener can inject those headers. Keep the
   listener on loopback or firewall it to the edge.

With a Cloudflare tunnel on the same machine, the address the edge saw is the
one it puts in its own header, so the directive is
`proxy_set_header X-Forwarded-For $http_cf_connecting_ip;` (the commented line
in the example). With no such edge it is `$remote_addr`.

These checks prove that the public origin really reaches Aerion:

| Command | A hosted node answers |
| --- | --- |
| `curl -fsS https://aerion.example/healthz` | `{"status":"ok","author":"HugoXK","schema":…}`. A gateway's own `{"status":"ok","gateway":"…"}` is not Aerion |
| `curl -sS -o /dev/null -w '%{http_code}' https://aerion.example/api/session` | `401`, with JSON `code: auth_required` and `hosted: true`. A `302` to another host is an edge in front of Aerion, not Aerion |
| `curl -sS -D- -o /dev/null https://aerion.example/` | `200`, with `content-security-policy:` and `cache-control: no-store` |
| `curl -sS -o /dev/null -w '%{http_code}' https://aerion.example/admin.html` | `200` |
| `curl -sS -o /dev/null -w '%{http_code}' https://aerion.example/api/admin/overview` | `401` when the operator token is set, `404` when it is not |

One command runs that table against an origin and names the hop that fails:

```sh
npm run check:go-live                                   # $AERION_ORIGIN, or https://aerion.hugoxk.online
npm run check:go-live -- https://aerion.example
npm run check:go-live -- http://127.0.0.1:4174 --host aerion.example   # the node on this machine
```

It sends no credential and never follows a redirect, so a portal or a sign-in
wall in front of the node is reported with the `Location` it answered instead
of being followed into a page that looks like a product. It also reports what
the node says about itself and no page shows: whether GitHub sign-in is
configured, and whether an owner has claimed it. Exit status is `0` when every
check passes and `1` when one fails; `--json` prints the same report as JSON.
The probe is not run in CI: CI checks the node on loopback, and the public
origin is the operator's to check.

On the machine itself, the `Host` rule:

```sh
curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: wrong.example' http://127.0.0.1:4174/api/session     # 403
curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: aerion.example' http://127.0.0.1:4174/api/session   # 401
```

What no check can show from outside is which client address the node sees: it
never echoes one. The symptom of a wrong `X-Forwarded-For` is that the sign-in
limit (20 per minute) trips for everybody at once.

### 5. Claim the first owner

Open `https://aerion.example` in a browser. The gate shows the claim form with
a field for the bootstrap token; it is kept in the form alone and dropped from
the page on any failure. The same claim over HTTP:

```sh
curl -fsS -X POST https://aerion.example/api/session/claim \
  -H 'Content-Type: application/json' -H 'Origin: https://aerion.example' \
  -d '{"name":"HugoXK","email":"87640074+HugoXK@users.noreply.github.com","workspaceName":"HugoXK 的飞行档案","bootstrapToken":"<AERION_BOOTSTRAP_TOKEN>"}'
```

Then remove `AERION_BOOTSTRAP_TOKEN` from `aerion.env` and run
`docker compose -f deploy/hosted/docker-compose.yml up -d`. The token works
only while the node has no owner; leaving it set is a secret that no longer
opens anything, and removing it is hygiene, not the security boundary.

### 6. Link GitHub

While signed in, open `https://aerion.example/api/auth/github/start?intent=link`.
The callback replaces the session that started it. A later sign-in
(`intent=signin`) resolves the binding and nothing else. "GitHub sign-in and a
public origin" below describes the flow, its refusals and its limits.

### 7. Open or close sign-up

`AERION_SIGNUP=invite` (the default) admits only people an owner invites.
`AERION_SIGNUP=open` lets a GitHub account bound to no member open one personal
workspace on its first sign-in, within `AERION_MAX_WORKSPACES` per account and
`AERION_MAX_TENANTS` per node. Apply a change with `up -d`; "Self-service
tenants" below has the rules.

### 8. The operator console

Open `https://aerion.example/admin.html` and paste `AERION_ADMIN_TOKEN`. The
page is not linked from the app, is never cached, keeps the token in memory
only and refuses to send it to an origin that does not answer `/healthz` like a
node. It shows metadata only. "Operator console" below lists what suspend,
resume and delete do. Setting or removing the token takes effect at the next
start.

### 9. Upgrade

```sh
# take a backup (step 10), then:
git pull
docker compose -f deploy/hosted/docker-compose.yml up -d --build
curl -fsS http://127.0.0.1:4174/readyz
```

Pending schema migrations run at boot behind a lock, and a private
pre-migration copy of each database is written first. `/readyz` stays 503 until
they finish; a failed migration stops the process instead of serving a partial
schema. An image with an older schema refuses a newer database with
`unsupported_future_version`: restore the backup and the previous image, never
point an older build at a newer volume.

### 10. Backup

```sh
docker compose -f deploy/hosted/docker-compose.yml exec -T aerion \
  sh -s -- /data /data/backup < deploy/hosted/backup.sh
docker compose -f deploy/hosted/docker-compose.yml cp aerion:/data/backup ./backups
```

- The archive is `aerion-backup-<UTC stamp>.tar.gz`, mode `0600`, and every
  member is `0600`. It holds the whole data directory: the control database,
  every workspace database, `exports/` and anything else the node wrote there.
  It is written under a `.<name>.partial-<pid>` name and gets its name only when
  the last byte is on disk, so a process killed half way leaves nothing that
  looks like a backup.
- Each database is copied with SQLite's online backup from a connection opened
  read-only, so the node keeps running and a file that vanished between the
  directory walk and the copy is an error rather than a new empty database in
  the live directory. The control database is copied first and checked against
  the workspace files that follow; if a workspace was deleted in between, the
  attempt is discarded and retried, and the script exits non-zero rather than
  writing an archive that cannot be restored. A non-zero exit is the signal for
  the scheduler to alert on.
- The last member is `MANIFEST.sha256`: the SHA-256 of every other member in
  `sha256sum -c` format, under the format line `# aerion-backup-manifest 1`. It
  is what lets a verification see a changed file, a repeated member or a file
  that is not there.
- Model keys (`<db-stem>.model.key`) are credentials and are left out unless
  `--with-model-keys` is given. A restored node asks the owner for the key
  again, or the owner rotates it.
- `sh deploy/hosted/backup.sh --verify <archive>` reopens every database, runs
  `PRAGMA integrity_check`, checks that no member is group- or world-readable,
  that no name is listed twice, that every live workspace has a database and
  that every file matches the manifest. An archive written before the manifest
  existed still verifies its databases and says that the other files were not
  checked.
- The archive on the same disk is not a backup. Copy `./backups` to another
  machine on a schedule; the files are private, and a directory that holds them
  is ignored by git (`/backups/`).

### 11. Restore

The control database stores the absolute path of every workspace and the
service opens exactly that path, so a restore goes to the same path — `/data`
in the container. `--restore` refuses a different one, and refuses a directory
that is not empty.

A restore writes into a staging directory inside the target, checks every file
against the manifest and every database for integrity there, and only then
moves the files into place. `.aerion-restore-incomplete` is in the directory
from the first byte written until the last: the service refuses to start on a
directory that still carries it, and the backup script refuses to back one up.

A restored node has no live credential. Every session and every unused invite
in the control database is revoked, and every sync peer in the workspace
databases is revoked, so every member signs in again and every paired device
pairs again. Nothing else changes: the flights, the notes and the Circle
documents are what they were.

```sh
docker compose -f deploy/hosted/docker-compose.yml stop
docker volume create aerion-hosted-restore
docker run --rm -i --entrypoint sh \
  -v aerion-hosted-data:/backup:ro \
  -v aerion-hosted-restore:/data \
  aerion:1.2.0 -s -- --restore /backup/backup/<archive>.tar.gz /data \
  < deploy/hosted/backup.sh
AERION_HOST_PORT=4174 AERION_DATA_VOLUME=aerion-hosted-restore \
  docker compose -f deploy/hosted/docker-compose.yml up -d
curl -fsS http://127.0.0.1:4174/readyz
curl -sS https://aerion.example/api/session     # 401, "claim": false
```

The old volume is untouched until the restored node is verified: sign in, check
the workspace list in the console, then
`docker volume rm aerion-hosted-data`.

If the old volume is gone, the archive is read from a directory on the host
instead. The archive is mode `0600` and owned by you, and the container runs as
uid 10001, so that one uid has to be let in for the duration of the restore and
no longer:

```sh
docker volume create aerion-hosted-restore
chmod 711 ./backups && chmod 644 ./backups/<archive>.tar.gz
docker run --rm -i --entrypoint sh \
  -v "$PWD/backups:/backup:ro" \
  -v aerion-hosted-restore:/data \
  aerion:1.2.0 -s -- --restore /backup/<archive>.tar.gz /data \
  < deploy/hosted/backup.sh
chmod 700 ./backups && chmod 600 ./backups/<archive>.tar.gz
AERION_DATA_VOLUME=aerion-hosted-restore \
  docker compose -f deploy/hosted/docker-compose.yml up -d
```

`711` lets the container's user walk into the directory without listing it,
`644` lets it read the one archive; the directories above `./backups` must be
traversable by that user as well, which they normally are. On a host with
SELinux enforcing, a bind mount also needs its label shared (`:ro,z`).

For a node that runs without a container, restore into the directory the
service was started with (`--db`), or start it with `--db` pointing at the
restored one.

### 12. Scheduled backup and checks

`backup.sh` (step 10) is one archive. `scheduled-backup.sh` runs it, verifies
the archive it wrote and records the outcome in `/data/backup/last-backup.json`.
The node reads that file: the "运行状况" panel of the operator console and
`GET /api/admin/metrics` report the last backup as the scheduler recorded it. A
result the node cannot read is reported as unknown — never as a success and
never as "no backup".

`hosted-check.sh` asks four questions and exits non-zero unless all four pass:
`/readyz` answered 200 with a readable readiness body, the newest archive
verifies, it is younger than `--max-age` (48 hours by default), and the recorded
result says `ok` and verified. It sends no credential and follows no redirect, so
a proxy that answers instead of the node is a failure, not a pass.

Both run on the host. With `--compose` the data lives in the running container's
volume: `backup.sh` is piped into the container, so the image needs no copy of
it and the node keeps serving. Without it the data directory is on this machine.
They need `python3` on the host and nothing else.

```sh
sh deploy/hosted/scheduled-backup.sh --self-test     # a throwaway node, end to end
sh deploy/hosted/hosted-check.sh --self-test
sudo install -d /etc/aerion
echo "AERION_REPO=$PWD" | sudo tee /etc/aerion/hosted-ops.env
sudo cp deploy/hosted/aerion-backup.service deploy/hosted/aerion-backup.timer \
  deploy/hosted/aerion-check.service deploy/hosted/aerion-check.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now aerion-backup.timer aerion-check.timer
sudo systemctl start aerion-backup.service           # one run now, to see it work
sudo systemctl start aerion-check.service
systemctl list-timers 'aerion-*'
journalctl -u aerion-backup.service -n 50
```

The node reads `/data/backup` by default, the `backup` directory beside its
database; `AERION_BACKUP_DIR` names another one, and the units' destination has
to be the same directory.

`/etc/aerion/hosted-ops.env` holds one line, the repository path. The units read
nothing else from the environment and carry no credential. The backup timer is
`Persistent=true`, so a run missed while the machine was off happens at the next
start. Model keys are not archived (step 10); add `--with-model-keys` to
`ExecStart` only if a restored node must come back with the same keys.

#### 节点未就绪 (node not ready)

`hosted-check.sh` prints `readyz FAIL`. The node is not serving, or something in
front of it is answering instead: read its log and wait for `/readyz`.

```sh
docker compose -f deploy/hosted/docker-compose.yml logs --tail 100
curl -i http://127.0.0.1:4174/readyz
```

A 503 names the stage it is in — `starting`, `migrating` or `failed`, the last
with an `error` code. A failed migration stops the process instead of serving a
partial schema, and step 9 says what to do with a schema an image cannot read.
A redirect or an HTML body is not the node: check the proxy and the
`AERION_HOST_PORT` the container publishes.

#### 备份失败 (backup failed)

`hosted-check.sh` prints `backup FAIL`, `age FAIL` or `result FAIL`. Run the
backup by hand and read what it says:

```sh
sh deploy/hosted/scheduled-backup.sh --compose deploy/hosted/docker-compose.yml /data /data/backup
docker compose -f deploy/hosted/docker-compose.yml exec -T aerion cat /data/backup/last-backup.json
```

`error` is one of three codes: `backup_failed` (the archive was not written —
the disk, the volume or the data directory), `no_new_archive` (the run reported
success but wrote nothing new) and `verify_failed` (the archive does not
restore). An archive older than `--max-age` means the timer did not run: check
`systemctl list-timers 'aerion-*'`. Copy archives off the machine (step 10); an
archive on the same disk is not a backup.

### 13. The traveller's support path

`AERION_SUPPORT_URL` and `AERION_STATUS_URL` are the only addresses the product
shows a traveller when something fails. Each is one `https` or `mailto` link of
at most 200 characters, without credentials or a fragment; any other value stops
the node at start. With neither set the product says that the node has no
support link instead of naming a contact nobody set.

When a request fails, the product shows the id of that request beside the links.
The id is `X-Request-Id`: the node makes it, sends it on every response and
writes it to its log, so a traveller can quote it and the operator can find the
line. A sign-in gate that only asks for a sign-in shows the links alone. A
GitHub sign-in that comes back as a redirect failed in a request the page never
saw, so there is no id to quote there; the reason is shown instead, and the
node's `auth.github` log line has the rest.

`status.html` is a static page you publish yourself — on another host, or behind
the same proxy — and its address goes into `AERION_STATUS_URL`. Replace every
【】 placeholder before publishing. The page has no script, no external resource
and no live data, and the node never serves it.

### 14. Private artefact uploads

Uploaded artefact bytes are stored under `AERION_ARTEFACT_DIR`, defaulting to
the `artefacts` directory beside the database (`/data/artefacts` in the
container). It holds one `0700` prefix per tenant; files are `0600`. Leave the
variable empty unless the data volume needs another location: a custom path
outside `/data` is not covered by the directory backup or the restore drill.

- The service exposes `POST /api/uploads?kind=&retention=`, `GET /api/uploads`,
  `GET /api/uploads/<id>`, `GET /api/uploads/<id>/content` and
  `POST /api/uploads/<id>/delete` behind the same session gate as the rest of
  `/api/`; viewers can read, editors can write. The tenant comes from the
  authenticated principal, never from the URL. There is no public URL.
- `kind` is an archive kind other than `link`; `retention` is `session` or
  `workspace`; `device` is refused. Active content (HTML, XHTML, SVG and script
  types) is refused. The code enforces the product cap of 25,000,000 bytes per
  file (issue #116) and advertises it as `uploadMaxBytes`; the schema bound of
  100,000,000 bytes stays the ceiling for a record. The nginx example's
  `client_max_body_size 26m` passes a file at the cap; a proxy configured lower
  refuses a larger upload before the node sees it.
- In Atelier, use **Files** on a flight. Shared workspaces use session-bound
  uploads. Single-user nodes and browser archives keep the bytes in the
  current browser. The file hash is checked before download.
- After unlinking an attachment, Atelier sends `X-Aerion-Require-Unlinked: 1`
  on deletion. A concurrent reference returns 409. A storage failure returns
  503 and preserves the upload record for retry.
- **Export private archive and files ZIP** in Settings creates a private portable
  archive with linked files. The browser archive can restore it. The ZIP has
  a 128 MiB limit. Keep the node directory backup for full disaster recovery.
- Downloads are `Content-Disposition: attachment`, `Cache-Control: no-store`
  and `X-Content-Type-Options: nosniff`. The service worker never caches an
  `/api/` answer.
- The backup script includes `/data/artefacts` because it is inside `/data`; a
  restore brings the bytes and the `uploads` metadata back. Deleting a workspace
  purges that tenant's prefix. `GET /api/backup` contains the archive and
  research, not artefact files.
- **The export taken before a deletion carries the attachment bytes.** The
  owner and operator deletion routes first write the JSON workspace export
  (`workspace-<id>-<stamp>.private.json`, `0600`). When the archive still names
  an attachment the node holds, they write a companion package beside it
  (`workspace-<id>-<stamp>.artefacts.zip`, `0600`): the browser export package,
  with `manifest.json` (a SHA-256 per file), `archive.json` (equal to the JSON
  export's `state`) and the files under `artefacts/`. The JSON export then has
  an `artefacts` key naming the package, its exact size and the hash of its
  manifest. A workspace with nothing to carry writes no package and no
  `artefacts` key.
- Both deletion responses state what the export left out. `exportedUploads` is
  the number carried. `unexportedOrphanUploads` counts uploads stored for the
  workspace that the archive no longer names; they are not exported and are
  removed with the workspace. `unexportedIntegrityFailedUploads` counts named
  uploads whose bytes on disk do not hash to the row or to the record: they are
  not exported, the deletion is not refused, and the bytes are removed with the
  workspace. An attachment whose bytes are missing from disk is left out and
  counted nowhere. `exportedUploads` and `unexportedIntegrityFailedUploads` are
  a proposed default, pending Owner sign-off (issue #336).
- **Restoring an export with its attachments is by API only.** Stream the
  package to `POST /api/import/artefacts?bytes=<size>&manifestSha256=<hash>`
  from an owner session. The body may be chunked. The only limit is the free
  space of the staging and the artefact volume; a package they cannot hold is
  refused with 507. The answer's `import` token belongs to that session, works
  once and is cleared when the node restarts; staged packages wait in
  `artefact-staging/` beside the artefacts directory. Then call
  `POST /api/workspaces/import` with `artefacts.import` set to the token beside
  `archive`. A restored attachment keeps its id and gets workspace retention,
  whatever retention it had before. An export whose `artefacts` key names a
  package is refused without it (400 `artefacts_required`); an export without
  the key restores as before. A reverse proxy's `client_max_body_size` has to
  allow the package's size, or the restore of a large export is refused before
  the node sees it.
- `/api/admin/*` stays metadata only and exposes no upload id, hash, byte or
  storage path.

### What has not been verified

- The real GitHub path. CI boots the image in hosted mode with a client id that
  does not exist; the code exchange and the profile read have only run against
  a fake opener.
- The kit on the server that will run it. CI boots it on `ubuntu-24.04`; the
  machine behind `aerion.hugoxk.online` has not run it, and its Docker and
  Compose versions are not known here.
- The systemd units. CI runs the two scripts — the self-tests on a throwaway
  node, and the `--compose` path against the restored node — but nothing has
  loaded the units with systemd, and `status.html` has not been published.
- The edge. The proxy example is written against the service's rules, not
  against any particular tunnel or CDN; the variant of `X-Forwarded-For`
  depends on what the edge sends, and the checks above are what proves it.
- More than one operator, a rotation policy, mail to a suspended tenant, an
  appeal, a payment provider: none exist. See the known limits in
  [ADR-0020](adr/0020-operator-console.md).


## Container (recommended for a long-running local workspace)

`Dockerfile` builds the static bundle with a pinned Node runtime and serves it
from a stdlib-only Python image as UID 10001. The image is labelled
`org.opencontainers.image.version=1.2.0`; `docker-compose.yml` tags it
`aerion:1.2.0`, publishes the service only on `127.0.0.1:4174`, keeps
`/data` in a named volume, runs with a read-only root filesystem, drops all
capabilities and probes `/readyz`.

```sh
docker compose up --build -d
curl -fsS http://127.0.0.1:4174/readyz
docker compose exec aerion python3 scripts/restore_drill.py --self-test
```

The database lives in the `aerion-data` volume at `/data/workspace.db`. Back it
up with `GET /api/backup` (bearer token from `/api/session`) or by copying the
volume; both are private files. `docker compose config --quiet` and the
container job in CI build the image, wait for readiness, run the restore drill
and scan the logs for private markers. `deploy/hosted/docker-compose.yml` runs
the same image as a hosted node; it has its own project name, volume and
environment file, and the runbook above covers it.

If you publish a different host port, pass the matching `Host` value with
`--allow-host` (for example `--allow-host localhost:8080`); the API rejects any
Host header it was not explicitly configured to accept.

### Upgrade and downgrade

- Pull/rebuild the image and restart. Pending schema migrations run at boot and
  are serialised with a lock; a private pre-migration database copy is written
  first.
- `/readyz` stays 503 until the migration finishes. A failed migration stops the
  process instead of serving a partial schema.
- Downgrading to an image with an older schema is refused with
  `unsupported_future_version`. Restore the matching pre-migration backup or the
  previous image and its `/data` volume; never point an older build at a newer
  database.

## Local
`npm ci --ignore-scripts && npm test && npm run build && npm start`. Open localhost:4173. The included server is for local verification, not hardened internet hosting.

### Local identity (opt-in)
To share one machine's node between several people, enable the local identity layer:

```sh
python3 server/service.py --tenancy
# or
AERION_TENANCY=1 npm run workspace
```

The first visit shows the session gate; the first owner is claimed on loopback only. Workspaces are separate SQLite files:

```text
<db>.control.db                  # workspaces, members, sessions, invites, audit
<db-parent>/workspaces/<id>.db   # one database per workspace
<db-parent>/exports/             # full export written before a workspace is deleted
```

Back up the **whole directory**, not only `workspace.db`: a backup that omits the control database loses memberships and sessions, and a backup that omits a workspace file loses that archive. `GET /api/backup` still returns one workspace's complete archive; use the settings panel's “下载工作区备份” per workspace.

Operational notes:

- The default remains single-user: without the flag there is no gate and no identity tables.
- The layer has no password. It separates workspaces for people who already share the operating-system account; it is not authentication and must not be exposed beyond loopback.
- Owners can revoke a pending invite, review active sessions and revoke one device, and transfer ownership explicitly. Each action is audited. Revocation takes effect on the next request; it is not remote device erasure. An existing control database gains the additive `invites.revoked` column on first start, and a whole-directory backup remains the safe rollback.
- In the container the client address is the bridge gateway, so `claim` is refused. Keep the container on the single-user token model, or run the service directly on the host for local tenancy; a hosted node in the container claims its first owner with `AERION_BOOTSTRAP_TOKEN` instead (see the runbook above). Identity providers other than GitHub, and row-level security in a shared database, are not implemented.

### GitHub sign-in and a public origin

This section describes the sign-in flow, its refusals and its limits; the
hosted runbook above is the procedure that uses it.

The identity layer can bind a member to a GitHub account. The node is an OAuth
web application: it keeps a client secret, exchanges the authorization code
itself and never gives a token to the browser. Until an OAuth App is
registered, the two navigations answer `/?github_error=unconfigured` and
nothing else changes. This is a node you operate; the project runs no hosted
service for you.

1. Register an OAuth App in the GitHub account's developer settings. The
   callback URL must be exactly `<origin>/api/auth/github/callback`: a loopback
   node uses `http://127.0.0.1:<port>/api/auth/github/callback` with the port
   the service actually binds, a node behind a public origin uses
   `https://<public-host>/api/auth/github/callback`.
2. Start the node with the identity layer and the two variables, which must be
   set together:

```sh
export AERION_GITHUB_CLIENT_ID=Iv1.…   # public; reported by GET /api/session
export AERION_GITHUB_CLIENT_SECRET=…   # never leaves the process
python3 server/service.py --tenancy
```

3. Linking is a browser navigation: open `/api/auth/github/start?intent=link`
   while signed in. The callback replaces the session that started it. Signing
   in later (`intent=signin`) resolves the binding and nothing else: an account
   that is not bound to a member gets `/?github_error=identity_unbound` and no
   session. `GET /api/session/identity` lists the caller's bindings and
   `POST /api/session/identity/github/unlink` removes one.

A node behind a public origin is a **hosted node** and behaves differently on
purpose:

```sh
export AERION_PUBLIC_ORIGIN=https://aerion.example        # https, no path, not private
export AERION_BOOTSTRAP_TOKEN="$(openssl rand -hex 32)"   # only while there is no owner
python3 server/service.py --tenancy
```

- The service still binds loopback. Terminate TLS in a reverse proxy that
  forwards to it, preserves the original `Host` header, overwrites
  `X-Forwarded-For` and is the only proxy hop; anything else defeats the Host
  check and the per-IP limits.
- Cookies gain `Secure` and responses gain `Strict-Transport-Security`. The
  public host becomes a trusted `Host` and the public origin an accepted
  `Origin`.
- Owner re-entry by email is refused. The first owner is claimed in the browser
  — the claim form of an unclaimed hosted node asks for the token, keeps it in
  the form alone and drops it from the page on any failure — or with
  `POST /api/session/claim` carrying `bootstrapToken`. The token only works
  while the node has no owner and should be removed from the environment
  afterwards. Without it the node starts and nobody can claim it.
- A local session cannot switch to, list or delete another workspace. A GitHub
  session can, and only to workspaces bound to the same account.
- The last owner of a workspace cannot unlink their account.
- Pending sign-in state is in memory: run one process. One browser tab at a time
  can finish a flow.

#### Self-service tenants (opt-in)

`AERION_SIGNUP=open` lets a GitHub account that is not bound to any member open
a personal workspace of its own and sign in. The default is `invite`: an unbound
account is refused with `identity_unbound`, exactly as before.

```sh
export AERION_SIGNUP=open
export AERION_MAX_WORKSPACES=5     # per account; default 5
export AERION_MAX_TENANTS=0        # per node; 0 = unlimited (default)
```

- An account that is already bound signs in and creates nothing, whatever the
  switch says. A node with no owner refuses every sign-up (`node_unclaimed`):
  claim the first owner first.
- Sign-up creates exactly one personal workspace named `<login> 的飞行档案`,
  one owner member and one binding, in one transaction. The member's address is
  the account's own noreply address, `<id>+<login>@users.noreply.github.com`;
  no address is read from the GitHub profile and none is invented. Aerion sends
  no mail.
- The caps are enforced where an account can reach them —
  `POST /api/workspaces` — and again in sign-up. The refusals are 403
  `workspace_limit` and `node_full`. Accepting an invite adds a membership and
  no workspace, so it is exempt. A suspended workspace still counts against
  both caps: suspension is an operator action, not a way to gain room.
- Both variables are read only when the identity layer is on. A value that is
  not a whole number, or is negative, refuses to start.
- The only rate bound on sign-up is the existing per-IP limit on the two GitHub
  navigations (20 per minute). `AERION_MAX_TENANTS` is the only bound on how
  many tenants a node accumulates, and it is unlimited by default. The
  operator suspends, resumes, exports and deletes tenants with the console
  below.
- The gate says what a first sign-in will do, and its button reads 使用 GitHub
  登录或注册 when the node is open.

#### Operator console (opt-in)

`AERION_ADMIN_TOKEN` (at least 32 characters) or `AERION_ADMIN_TOKEN_FILE` (a
mode-checked `0600` token file, the rotation path) enables the operator's own
routes. Without either those routes do not exist and answer `404`; with the
identity layer off, setting either refuses to start. When the file variable is
set, the file is the only token source; `AERION_ADMIN_TOKEN` is the fallback
when no file is configured. What the node keeps about a credential is a digest
and never the secret; "Operator credentials" below describes the record, the
scope set, the expiry and the lockout.

```sh
export AERION_ADMIN_TOKEN="$(openssl rand -hex 32)"   # env fallback
# Or, for rotation and several labelled operators:
export AERION_ADMIN_TOKEN_FILE=/run/aerion/admin.tokens
python3 server/service.py --tenancy
```

#### Operator token file, rotation and identities

- The file must be a regular file owned by the node's user and must not be
  readable or writable by group/other (`chmod 600`; any looser mode is
  rejected). It is read on every admin request, so changing it needs no
  restart and never drops tenant sessions.
- Format: one token per non-empty, non-`#` line. A line is
  `<label>:<token>` or a bare `<token>` (label `operator`), optionally followed
  by one field, `scopes=<scope>[,<scope>…]`. Labels match
  `[A-Za-z0-9._-]{1,32}`, are unique and may not be `unidentified`; tokens are
  at least 32 characters, contain no whitespace and are unique. Several lines
  give several tokens with distinct labels in the audit trail and logs.
- Rotation (two-token changeover): write the new file to a staging path with
  mode `0600`, list both the old and the new token (for example `alpha:…` and
  `beta:…`), then rename it over the live path. Both tokens work during the
  changeover; remove the retired line the same way and the retiring token is
  rejected on the next request, and it stays rejected: a revocation is not
  something to undo, so adding the same secret again does not bring it back.
  ```sh
  umask 077
  printf 'alpha:%s\nbeta:%s\n' "$OLD" "$NEW" > /run/aerion/admin.tokens.new
  mv /run/aerion/admin.tokens.new /run/aerion/admin.tokens
  ```
- Fail closed: a missing, unreadable, non-regular, foreign-owned, looser-than-
  `0600` or malformed file refuses to start. If a configured file becomes
  invalid during rotation, admin routes answer `503` with code
  `admin_unavailable` and log `admin.request status=config_invalid` instead of
  serving or falling back to the environment token. An unknown field, a
  repeated `scopes=` field or an unknown scope name is a malformed file.
- The routes take the token as `Authorization: Bearer <token>` and nothing
  else: the offered secret is hashed and the comparison is constant-time over
  digests, a member session or cookie is refused with 401
  `admin_unauthorized`, a cross-site request with 403, and one client address
  is limited to 60 requests per minute (429). The other refusals — expired,
  revoked, out of scope and locked out — are listed below.
- Every `admin.request` log line carries `operator` set to the matched label,
  or `unidentified` when the request did not authenticate. Operator audit
  entries (`workspace.suspended`, `workspace.resumed`, `workspace.deleted`,
  `report.triaged`) record the label in `detail.operator`, and
  `/api/admin/audit` exposes it as `operator` as well. A token value never
  appears in a response, log line, audit row or the database.
- Failed admin attempts (401 `admin_unauthorized`) are counted in memory per
  process. When the operator sets `AERION_ADMIN_FAILURE_THRESHOLD` (a whole
  number >= 1) and a consecutive run reaches it, one `admin.failure.threshold`
  log event is emitted for that run; there is no built-in threshold, so an
  unset variable only disables that log event. The counter lives on
  `/api/admin/overview` under `admin` (`source`, `failedAttempts`,
  `consecutiveFailures`, `threshold`, `thresholdReached`, `lockoutSeconds`,
  `lockedSeconds`) and is shown in `/admin.html`. The 60-requests-per-minute
  per-address rate limit still applies; with `AERION_ADMIN_LOCKOUT_SECONDS`
  unset no lockout and no egress are added.
- Open `/admin.html`. It is a standalone page: the app does not link to it and
  the service worker never caches it. The token stays in the page's memory —
  not in storage, a cookie or the address bar — the input is cleared on every
  attempt, and closing the page ends the session.
- The console shows metadata only: node counts, every workspace with its state,
  member / session / binding / pending-invite counts, size and timestamps, one
  workspace's roster, bindings and live sessions, and the audit trail. No
  flight, note, seat, registration or member address is returned.
- **Suspend** (optional reason) revokes every session of the workspace and
  refuses sign-in, invites, switching, pairing tokens and the published
  `/profile.json` and `/passport.json` until it is resumed. Its background jobs
  stop at the next tick. Nothing is deleted and the workspace keeps counting
  against both caps.
- **Resume** opens the ways in again; the sessions the suspension ended stay
  ended and members sign in again.
- **Delete** needs the exact workspace name, writes the full export to
  `exports/` first and refuses the last workspace (409). The export is private
  from its first byte and complete before it has a name. The name, the role and
  the last-workspace rule are read again after the export is written, so a
  deletion that lost a race changes nothing and its answer names the export
  file that was written.
- The log records one coarse line per request with a fixed route label and
  status. The token never reaches a log line, the audit table or a response.
- A traveller whose workspace is suspended is told so on the gate
  (`workspace_suspended`) instead of being asked for a sign-in that would be
  refused.

The real GitHub path has not been run against GitHub from this repository — no
OAuth App is registered — so treat the first live sign-in as the verification
step. `docs/THREAT_MODEL.md` lists the assets, the two egress endpoints and the
limits; [ADR-0012](adr/0012-github-identity.md) records the decision.

#### Operator credentials: digest, scopes, expiry and lockout

What the node keeps about a credential is a SHA-256 digest of the secret, its
label and the moments of its life. The secret itself is never written: the
offered `Authorization: Bearer` value is hashed before it is compared, and the
comparison is constant-time over digests. The control database gains one
additive table, `operator_credentials` (`digest`, `label`, `source`, `created`,
`expires`, `expired_at`, `revoked`, `revoked_reason`); no archive version
changes, nothing is rewritten and an older build ignores the table. See
[`MIGRATIONS.md`](MIGRATIONS.md).

**Scope set.** A token-file line may carry one field after the token,
`scopes=<scope>[,<scope>…]`. A line without it — and `AERION_ADMIN_TOKEN`,
which has no field — holds every scope, which is what a node did before scopes
existed. A path the node does not serve needs no scope: it answers `404`
whatever the credential holds, so a limited credential learns nothing of it. An
unknown scope, an unknown field or a repeated `scopes=` fails closed.

| Scope | Routes it opens |
| --- | --- |
| `overview` | `GET /api/admin/overview` |
| `metrics` | `GET /api/admin/metrics`, `GET /api/admin/metrics/history`, `GET /api/admin/metrics/acceptance`, `GET /api/admin/provider-cost` |
| `workspaces.read` | `GET /api/admin/workspaces`, `GET /api/admin/workspaces/<id>` |
| `workspaces.write` | `POST /api/admin/workspaces/<id>/suspend`, `POST /api/admin/workspaces/<id>/resume`, `POST /api/admin/workspaces/<id>/delete` |
| `audit` | `GET /api/admin/audit` |
| `reports.read` | `GET /api/admin/reports`, `GET /api/admin/reports/<id>` |
| `reports.write` | `POST /api/admin/reports/<id>/resolve` |

- **Refusals.** An unknown secret is `401 admin_unauthorized`, and it is the
  only one of these that counts a failed attempt. A secret the record no longer
  honours is `401 admin_expired` or `401 admin_revoked`; a credential outside
  its scope set is `403 admin_forbidden`; a console that is locked out is `429
  admin_locked_out` with a `Retry-After` header.
- **What the console page shows.** The page is unchanged, so it keeps its own
  wording: an expired or revoked credential reads as an invalid token and the
  page forgets it, a lockout reads as too many requests, and an out-of-scope
  credential reads as the cross-site refusal, because the page maps `403` to
  that message. Teaching the page the new codes is a follow-up.
- **Expiry.** `AERION_ADMIN_CREDENTIAL_TTL_DAYS` (a whole number >= 1) fixes a
  deadline when the node first records a credential; empty means a credential
  never expires, which is what a node did before. The deadline is not extended
  by a restart or by touching the file: rotating to a new secret is the way
  forward.
- **Revocation is permanent.** Removing a line revokes its secret for good, so
  adding the same secret again answers `401 admin_revoked` instead of bringing
  it back. A rotation — the same label with a new secret — records the new
  credential and revokes the old one with reason `rotated`.
- **When the record is written.** The record follows the source as the node
  reads it: once at start-up and then on every operator request. A credential
  that expired while nobody asked is recorded as expired on the next request,
  so `expires` is the deadline and `expired_at` is the moment the node noticed.
- **Lockout.** `AERION_ADMIN_LOCKOUT_SECONDS` (a whole number >= 1) closes the
  console for that many seconds when a consecutive run of failures reaches
  `AERION_ADMIN_FAILURE_THRESHOLD`; empty means the threshold only emits its
  log event, which is what a node did before. The lockout is node-wide and in
  memory: while it lasts every operator request is refused before anything is
  authenticated and no failure is counted, so the caller it locks out cannot
  extend it. It ends when the cooldown elapses or the process restarts.
- **The record.** Creation, rotation, revocation and expiry each write one
  audit row — `operator.credential.created`, `.rotated`, `.revoked`,
  `.expired` — with the node as actor (`system`) and the label as target
  (`key`). Every operator request writes exactly one row naming the credential
  as actor: an action writes its own row, and every path that wrote none — a
  read, a refused credential, a path the node does not serve — writes
  `admin.request` before the answer leaves. A row for a request the node could
  not authenticate names no actor, because the node does not know which
  credential was offered; a request refused before the operator's routes (a bad
  `Host`, the node-wide rate limit, a node that is not ready) writes no row.
- **Growth.** One row per operator request means the control database grows by
  one audit row per request, so two size snapshots taken at different moments
  differ. The audit retention variables (`AERION_AUDIT_MAX_ROWS`,
  `AERION_AUDIT_MAX_AGE_DAYS`) still default to `0`, which deletes nothing.

#### Request metric history and the SLO window

The node harvests its own request counters into a bounded history beside the
database, so an operator can ask about a window instead of about "since the last
restart". `GET /api/admin/metrics/history?window=<seconds>` (operator token)
answers the merged window, the span it covers and a verdict on the two quality
targets the node can measure; [`SLO.md`](SLO.md) states the rules.

```sh
curl -H "Authorization: Bearer $AERION_ADMIN_TOKEN" \
  "$AERION_ORIGIN/api/admin/metrics/history?window=86400"
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `AERION_METRICS_INTERVAL` | `300` | seconds between harvests; a window below it is refused |
| `AERION_METRICS_HISTORY_INTERVALS` | `2016` | most intervals kept (seven days at five minutes) |
| `AERION_METRICS_HISTORY_BYTES` | `2097152` | most bytes kept; never below 65536 |
| `AERION_SLO_MIN_SAMPLES` | `100` | fewest API requests a window may hold and still be judged |
| `AERION_METRICS_HISTORY_FILE` | `<data dir>/metrics-history.jsonl` | where the ring is mirrored |
| `AERION_METRICS_HISTORY` | on | `off` keeps the ring in memory only |

- A value that is not a whole number, or is below its floor, **refuses to
  start** — before the database is opened, so a refused node never touches the
  archive.
- The file is written `0600`, complete before it has its final name, and is
  rewritten from the ring on every interval, so it never exceeds the configured
  count or byte cap. The cost is one rewrite of at most the byte cap per
  interval; a busy node should raise the interval or lower the count.
- The file holds the node's own arithmetic only — counts, status classes,
  latency buckets and one stamp per interval. No route label, no workspace id,
  no member id, no path and no request stamp.
- A file that cannot be read or written leaves the ring in memory and is
  reported as `persisted: false` with a reason code, never a path; the node
  keeps serving.
- A directory backup contains the file, so the history survives a restore.
  Nothing in it is a traveller's data, and nothing is sent anywhere.

#### Audit trail retention and export

Every audit row of the control database and of a workspace names an actor, a
target, an outcome and the request it belonged to; a member reads one page of
their own workspace and the operator reads metadata across tenants
([#371](https://github.com/HugoXK/aerion/issues/371)).

```sh
curl -H "Authorization: Bearer $AERION_SESSION_TOKEN" \
  "$AERION_ORIGIN/api/audit?limit=50"
curl -H "Authorization: Bearer $AERION_SESSION_TOKEN" \
  "$AERION_ORIGIN/api/audit/export" -o aerion-audit.json
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `AERION_AUDIT_MAX_ROWS` | `0` | most rows kept per table; `0` deletes nothing |
| `AERION_AUDIT_MAX_AGE_DAYS` | `0` | most days a row is kept; `0` deletes nothing |

- A value that is not a whole number of at least 0 **refuses to start**, before
  the database is opened.
- Both defaults delete nothing: the retention period is a maintainer decision,
  and until it is taken a node keeps every row.
- A prune keeps the newest rows and runs every 256 writes. In a workspace, a
  prune that deleted rows records `auditOldestRetained`, and the activation
  metric then answers `unknown` for an archive whose window it can no longer
  see.
- Rows that record a refusal are capped at 1000 per scope, so a refused caller
  cannot grow a table; rows that record what happened are never touched by that
  cap.
- `GET /api/audit` answers 1..200 rows, newest first, with `nextBefore` as the
  cursor for the page before it; a limit or a cursor that is not a whole number
  is refused with 400.
- `GET /api/audit/export` is viewer-only, answers at most 5000 rows as
  `aerion-audit-<workspaceId>.json` with `truncated`, and resolves no name for
  an actor. Whether an export should carry actor names is an open decision.
- A directory backup contains both audit tables, so the trail survives a
  restore. Nothing in it is sent anywhere.

### Device sync (local bundles)

Device sync is built into the workspace service and works in both the default single-user mode and the opt-in identity mode. Nothing is uploaded.

1. On device A open `/#/sync` and choose **导出同步包**. For more than 1,000 operations, export each additional part and import the files in order.
2. Copy it to device B by any means you already trust, then choose **导入同步包** in the same panel. B merges, materialises only the touched flights and lists any field conflicts with both values.
3. Keep the newer value or restore the losing one. Restoring is a normal local edit, so the next export carries it back to A.
4. Optionally create a read-only pairing token (`aer1p_…`) on the serving device and read `GET /api/sync/changes?since=<cursor>` over loopback from the other device. The token cannot write; revoke it in the same panel.

Operational notes:

- Sync history lives in the workspace database (`sync_*` tables). A directory backup already contains it; a `GET /api/backup` archive contains the ledger, not the pairing tokens.
- A bundle from a different workspace is refused once the target has data (`409`). Start from an empty workspace to adopt another archive's epoch.
- Bundles are capped at 1,000 operations and 5 MB. There is no scheduler or background replication: exchanging the file is the sync step.
- Clocks are wall clocks and bundles are plaintext. Do not treat the token or the file as encryption; see `docs/THREAT_MODEL.md`.
- Sessions live in the control database; deleting a workspace revokes its sessions and removes its `-wal`/`-shm` files after the export succeeds.

### Circle (local passports and shared logbooks)

Circle is built into the same service and needs no extra process or account.
Nothing is uploaded or fetched; exchange the JSON files by a channel you already
trust.

1. On each side open `#/circle`, set a handle and display name, then choose
   **发布护照**. The service signs the passport and serves it at
   `/passport.json`; **导出护照** downloads the same object.
2. Import the other passport with **导入护照 / 关注文件**. Send a follow
   request; the peer imports it, accepts, and returns the acceptance carrying the content-consistency hash.
   Import that file to complete the two-sided handshake.
3. Select individual flown legs and **生成共享包**. The peer imports the
   `aerion-logbook-v1` file; it appears in their twins and never changes their
   ledger.
4. Block a passport to remove follows and invalidate shares. Reports stay in the
   local owner-only moderation queue.

Operational notes:

- The passport document contains only handle, display name, initials avatar,
  month aggregates and the public snapshot with its content-consistency hash. Shared legs contain only the
  documented allow-list plus an explicit trip report; registration, seat and
  note are never copied.
- Revoking a passport recomputes its content-consistency hash with `revokedAt`; importing that file is
  refused (`410`) and existing follows become `revoked`. Re-publish to create a
  new valid passport.
- Documents are capped at 512 KB, and each table has a row cap. There is no
  background sync or discovery server in this release.
- The content-consistency hash is a SHA-256 hash, not proof of human identity. Trust comes from
  the out-of-band exchange; see `docs/THREAT_MODEL.md`.
- In a multi-workspace node, `/passport.json` needs `?workspace=<id>` unless the
  node has exactly one live workspace; a suspended workspace is not served.

### Embeddable passport page (`passport.html`)

The public passport embed page lives at `/passport.html` and reads
`/passport.json` from the same origin; on a multi-workspace node open it as
`/passport.html?workspace=<id>` and the page forwards the query. It is shipped in
`dist/` but is not precached by the service worker (`notPrecached` in
`scripts/build.mjs`), so there is no shell cache bump and no offline copy of a
revocable document.

- **Allow-listed rendering.** The page renders only public passport fields:
  handle, display name, initials avatar, monthly aggregates, the public snapshot
  (aggregates and collection counts), publish time and the issuer key block. Extra
  or private fields on a document are never read or shown; a snapshot carrying an
  unexpected field is refused.
- **Client-side verification.** `passport.mjs` verifies an `aerion-passport-v4`
  document with `verifyPassport` from `src/passport-crypto.mjs` (WebCrypto
  Ed25519). A valid signature from a confirmed key renders the profile with
  `valid`; a mismatched signature renders `tampered_content` and no profile; a
  revoked document renders `revoked_passport` and no profile; an invalid or
  missing document renders `invalid_passport`, `unpublished` or `error` and no
  profile. An `aerion-passport-v3` document is verified only by its
  content-consistency hash and is labelled unsigned; it cannot authenticate an
  issuer and shows no issuer block.
- **Explicit issuer confirmation.** A v4 document from a key this browser has not
  confirmed returns `unknown_issuer` (key id and fingerprint shown) and no profile
  content until the visitor confirms the fingerprint. Confirmation stores the
  fingerprint per passport id under `localStorage` `aerion.passport.pins.v1`;
  nothing is pinned automatically. A rotated key or a new device needs one
  explicit confirmation.
- **Open Graph and embed metadata.** The static document carries
  `og:type=profile`, `og:title`, `og:description`, `og:image` (the local
  `brand/icon-512.png`), `twitter:card` and a description; after verification the
  page updates `og:title`, `og:description`, `og:url` and `og:image` to the
  public profile title and stats. Crawlers that do not run JavaScript see the
  generic card; no server-side rendering or additional egress host is added.
- **Static hosting.** To publish on a static host, copy `dist/` or the minimal
  set `passport.html`, `passport.mjs`, `passport-view.mjs`, `passport.css`,
  `style.css`, `tokens.css`, `passport-crypto.mjs`, `profile-schema.mjs`,
  `i18n.mjs`, `domain/freshness.mjs`, `freshness-data.mjs`, `brand/logo.svg`,
  `brand/favicon.svg`, `brand/icon-512.png` and the reviewed `passport.json`.
  `/passport.json` must never be served from a cache or a shared proxy: a
  revoked or suspended document must stop being served.

### Sentinel watches and self-hosted Web Push

Sentinel watches are stored per workspace and run from the node scheduler
(`SentinelService.tick`). The notification channel is Web Push only: the node
generates one VAPID key pair on first use and stores it in the workspace
database. The browser selects the push service. There is no mail
provider. Existing workspaces upgrade additively; no archive rows are rewritten.

- **Routes** (all require workspace owner access or the local bearer token):
  `GET/POST /api/sentinel/settings`, `GET/POST /api/sentinel/watches`,
  `GET /api/sentinel/watches/<id>`, `POST /api/sentinel/watches/<id>/update`,
  `POST /api/sentinel/watches/<id>/delete`, `POST /api/sentinel/watches/<id>/run`,
  `GET /api/sentinel/notifications`,
  `GET /api/sentinel/push/key`, `GET/POST /api/sentinel/push/subscriptions`,
  `POST /api/sentinel/push/subscriptions/<id>/delete`. All are under `/api/`,
  so the service worker never caches them.
- **Browser registration.** Open `#/settings` in a workspace or single-user
  node over HTTPS (or `localhost`), press **启用 Web Push 通知** and grant
  notification permission. The panel loads the node's VAPID public key and
  sends the browser subscription to the node. The subscription list shows
  metadata only (created, last success, last failure, failure count) and can be
  removed at any time. The service worker's `push` and `notificationclick`
  handlers display the payload and focus or open a same-origin route.
- **Egress.** The only outbound request is a direct HTTPS POST to the push
  endpoint the browser subscription carries. Each send validates the URL
  (HTTPS, public IP only, no credentials, no proxy, no redirects, 10 s timeout,
  64 KB response cap) and payloads are encrypted with the subscription keys and
  signed with the node's VAPID key. A 404/410 from the push endpoint removes
  that subscription immediately; subscriptions with no successful delivery for
  90 days are pruned. No fixed third-party host is added.
- **Optional setting.** `AERION_VAPID_SUBJECT` sets the VAPID JWT `sub` claim
  (for example `mailto:operator@example.org`); the default is
  `https://localhost`. It must be one `https` or `mailto` link of at most 200
  characters, without credentials or a fragment; an unusable value refuses
  startup. The private key is never returned by the API or logged.
- **Policy defaults** (editable through `/api/sentinel/settings` or per watch):
  quiet hours 22:00–08:00 local, digest off by default at 09:00 local,
  minimum interval 1 h/default 6 h (values below one hour are rejected),
  3 notifications per watch per local day, 6 h cooldown, 24 h TTL. An expired
  or un-revalidated offer is dropped before delivery and never notified.
  Changes found during cooldown or quiet hours that share a deferred delivery
  time coalesce into one notification at the next allowed time.
- **Known limits.** Push delivery runs outside the workspace lock and is
  bounded per tick by an internal time/attempt budget (25 s wall clock, 200
  send attempts, 120 s claim lease); these are defensive bounds, not
  user-configurable product quotas and are not shown in the UI. The workspace
  JSON export/import (`aerion-workspace-v1`) does not carry sentinel tables
  (watches, push subscriptions, notification history or the VAPID key): use
  the whole-data-directory backup (`backup.sh`) to preserve them. An
  `aircraft_type` de-duplication key is `[watch, kind, target]`, so a target
  notifies once for the lifetime of the watch and filter edits do not reset
  it.

### Cloud billing and model key

Billing is tenant-scoped accounting for a cloud deployment. There is no payment
processor, checkout, price, currency or automatic collection yet; the provider
adapter is an interface only. A self-hosted node is not a cloud tenant.

1. Start the hosted shape with `--cloud` for one workspace or `--tenancy` for a
   multi-workspace node. Neither flag uses the self-hosted plan.
2. Open `#/billing` to read the tenant plan, period, seats, research quota and
   the month's research-brief and model-draft usage.
3. A Free tenant gets 10 new research briefs per month. An owner may add a
   tighter self-cap (`0–10000`); leave it empty or choose **关闭自限** to fall
   back to the plan allowance. The lower limit is enforced before insertion.
4. Paid plans are listed but cannot be activated: `POST
   /api/billing/subscription` returns `409 payment_provider_unavailable` while
   no adapter is configured. Switching back to Free is a local downgrade.
5. Choose a month and **签发账单** to write one immutable
   `aerion-invoice-v1` document. **下载** exports the JSON; **对账** re-checks
   the content hash, plan snapshot, line quantities and totals. The invoice is
   explicitly unpriced (`charge: none`, `amountMinor: null`,
   `collection: not_collected`).
6. If the loopback model gateway requires a Bearer key, enter it under
   **模型 key** and save. The key is written to `<db-stem>.model.key` beside the
   workspace database with mode `0600`.

Operational notes:

- `<db-stem>.model.key` is outside SQLite and outside `GET /api/backup`. A
  directory backup should include it only if you intend the restored node to
  keep using the same gateway credential; otherwise restore the node without it
  and rotate.
- The key is returned only as a `sha256:` fingerprint. Rotation atomically
  replaces the file; revocation deletes it, and deleting a workspace removes its
  key file with its database. A gateway `401`/`403` falls back to the
  deterministic compiler, so research still works.
- Invoices contain the plan snapshot, usage and a content hash, never flights,
  notes or the key. The current month is `open`; an earlier month is `closed`.
  Reconciliation reports later usage on an open invoice without rewriting it.
- `AERION_CLOUD=0` disables cloud quotas on a tenancy node for local testing.
  `AERION_CLOUD=1` enables them on a single-user node. The default is cloud when
  tenancy is enabled, otherwise self-hosted.
- The provider adapter is deliberately disconnected. Wiring Stripe, Paddle or an
  internal billing service must add checkout, webhook verification, tax and
  collection before any paid plan is offered; none of that is claimed here.

### Rate limits

Every `/api/*` request is charged to the node-wide per-address budget before it
is routed, and to one budget of its own route class as soon as the node knows
that class. The counters live in the control database's `rate_limit_hits` table,
so a restart does not forget a window that was already spent and two processes
that open the same control database cannot both spend one budget. A refusal
answers `429` with a `Retry-After` header and a body that names the dimension
and the budget class and nothing else — no path, no token, no secret and no
client address.

Two dimensions are counted:

- **IP** — the client address the node saw, stored as a SHA-256 digest and never
  as the address itself. On a hosted node that is the right-most
  `X-Forwarded-For` hop, which is why the proxy must overwrite that header. The
  digest is not a secret: anyone who can read the control database can recover
  an IPv4 address from it by enumerating the address space, so the table is
  node-internal data like the rest of that database.
- **WORKSPACE** — the workspace id the node made. It can only be charged once
  the node knows which workspace the caller is, so it is charged after
  authentication. The sign-in and operator routes have no workspace, so they
  have no workspace budget.

| Budget | Charged for | Default |
| --- | --- | --- |
| `IP_ALL` | every `/api/*` request | 240 per 60 s |
| `IP_AUTH` | `/api/auth/github/*` | 20 per 60 s |
| `IP_OPERATOR` | `/api/admin` and `/api/admin/*` | 60 per 60 s |
| `IP_READ` / `WORKSPACE_READ` | a `GET` that is none of the above | 0 (not enforced) |
| `IP_WRITE` / `WORKSPACE_WRITE` | any other method | 0 (not enforced) |
| `IP_REPORT` / `WORKSPACE_REPORT` | `/api/reports` | 0 (not enforced) |
| `IP_SYNC_MERGE` / `WORKSPACE_SYNC_MERGE` | `/api/sync/merge` | 0 (not enforced) |
| `IP_SYNC_PEER` | a request that offers a pairing token, and `/api/sync/peers*` | 0 (not enforced) |
| `WORKSPACE_SYNC_PEER` | `/api/sync/peers*` with a member session | 0 (not enforced) |

A request that offers a pairing token is charged the address budget only, before
the node opens a single workspace: which workspace the token names is not known
until it has been checked against every live one, and a caller with no token at
all must not be able to make the node open them.

A default of `0` requests means the budget is not enforced: nothing is counted
and nothing is written. The numbers of the new budgets are a product decision
that has not been taken; set one only when you mean it.

Configure a budget as `AERION_RATE_LIMIT_<DIMENSION>_<BUDGET>=<requests>/<seconds>`,
for example `AERION_RATE_LIMIT_WORKSPACE_WRITE=120/60`. A value the node cannot
use — a missing slash, a negative request count, a window of zero seconds —
stops the process before the database is opened. A name the node does not have
is ignored rather than refused, so a typo silently leaves the default in place;
there is no workspace `ALL`, `AUTH` or `OPERATOR` budget to set.

The per-session report limit (five a minute, keyed on a digest of the session
id) is separate and stays in the process; its refusal answers `429` with code
`report_rate_limited` and now carries `Retry-After` too.

**What this costs.** An enforced budget writes one row per allowed request to
the control database, inside one `BEGIN IMMEDIATE` transaction on the
connection the registry already uses. A refused request writes nothing, so a
caller who keeps trying cannot push the window further away. Expired rows of
keys nobody touches again are swept at most once a minute.

**Known limits.**

- A node without the identity layer (`--tenancy` off) has no control database,
  so its budgets are counted in the process and a restart clears them. Every
  budget is still enforced; only the memory of a spent window is lost.
- A spend waits for the control database's write lock for as long as that
  connection's busy timeout allows — SQLite's default five seconds, measured
  here as 5.43 s — and then fails with `database is locked`, which the node
  answers as its generic `500`. Two processes contending for longer than that
  is the only way to reach it; the node does not turn a lock it could not take
  into a refusal, because the budget's state is then unknown.

### Provider spend metering and quota

Provider calls on the aviation-tool provider path are checked and metered
before any egress. Configuration is node-level and operator-only; there is no
admin write API and no workspace role can read provider cost through
`/api/billing/*`.

- `AERION_PROVIDER_SPEND_QUOTA` — a non-negative whole number of minor units of
  the price-table currency, enforced per calendar month in UTC, node-wide across
  every workspace on the node, including deleted workspaces whose usage rows
  were carried into the control database's node-level ledger at deletion. There
  is **no built-in default**: when it is unset, provider calls are refused
  fail-closed before egress (`provider_spend_unconfigured`). Research briefs,
  model drafts, the Free 10 briefs/month plan quota and the owner self-cap are
  unchanged and keep working without this configuration.
- `AERION_PROVIDER_PRICES_FILE` — the path to a JSON price table with one
  explicit 3-letter uppercase currency. Every entry must carry the same
  currency; a mismatch or any malformed field makes the configuration invalid
  and blocks all provider calls fail-closed (`provider_spend_invalid_config`).
  There is no exchange-rate lookup or currency conversion.

```json
{
  "format": "aerion-provider-prices-v1",
  "currency": "USD",
  "prices": {
    "provider-id": {
      "tool-id": {"amountMinor": 25, "currency": "USD"}
    }
  }
}
```

A missing price entry blocks the call before egress and records provider cost
as `unknown` with the reason `provider_price_unknown`; unknown is never stored
or reported as `0`. A call that would exceed the monthly quota is refused with
`provider_quota_exhausted` and causes no egress. A call that never leaves the
node (adapter request failure or an egress refusal) is settled as refused and
is not billed.

The rows are stored additively in `billing_provider_usage` in each workspace
database (`BillingStore.SCHEMA_SQL`; old databases gain the table on open
without losing existing usage or invoices). Per-call rows carry workspace,
traveller, run/task identity when present, provider, tool, units, price lookup
result, outcome, cost status (`known` or `unknown` with a reason), amount in
minor units and explicit currency when known, and timestamp. The per-task
aggregate includes only terminal workflow tasks (`succeeded`, `failed`,
`skipped`); `pending` and `running` tasks are excluded.

When a workspace is deleted (by its owner or by the operator), its provider
usage rows are copied into the `provider_spend_ledger` table in the node
control database before the workspace database, WAL or SHM is removed. The
node-wide quota and report therefore still count that month's spend across
delete-and-recreate cycles. If an active workspace store is missing or
unreadable, the quota gate refuses provider calls before egress
(`provider_spend_unavailable`) rather than skipping that store and
undercounting. In the operator report, a missing, corrupt or unreadable source
sets `readStatus` to `unknown`, records the source in `readErrors`, and returns
null `calledMinor`/`remainingMinor`/`exhausted` with `provider_spend_read_error`
— never zero.

Provider cost is operator-only:

- `GET /api/admin/provider-cost` (optionally `?month=YYYY-MM`, default current
  UTC month) returns the `aerion-provider-cost-v1` report with node spend,
  configuration state, per-provider totals, per-task totals and refused-call
  counts. It requires the operator token (`AERION_ADMIN_TOKEN` or the admin
  token file) and a `--tenancy` node; a workspace session is never accepted.
- Node-local output works on any node: `python3 server/provider_spend.py --db
  <node-db> [--month YYYY-MM] [--json]` reads the node database (and, on a
  tenancy node, every active workspace database plus the control database's
  node-level ledger) read-only and prints the same report.

Acceptance metrics are operator-only as well (#137), and every figure is an
aggregate: the report names no workspace, traveller, run or task.

- `GET /api/admin/metrics/acceptance` returns the seven acceptance metrics of
  `docs/METRICS.md`. It requires the operator token and accepts GET only; a
  workspace session is never accepted, and the answer is never cached
  (`Cache-Control: no-store`). There is no admin UI for it.
- `python3 server/acceptance_report.py --db <node-db> [--json]` prints the
  same report from the node's databases, each opened read-only. Add `--json`
  for the body the route returns.
- Each metric is `measured`, `unmeasured` or `unknown`. A fact the node does
  not hold is `unmeasured` or `unknown` with its reason and a `null` value;
  it is never reported as zero. Metric 2 and metric 7 read the local reports
  `.aerion/metrics/verify-report.json` and `.aerion/metrics/perf-report.json`
  beside the checkout; without them both are `unmeasured`, and the reason
  names the command that writes the report. The node reads them from
  `<db directory>/metrics/`; with the default database path that folder is
  `.aerion/metrics/`, where the standard commands write them. To make a run
  that wrote its reports elsewhere available to the node, copy the two files
  into `<db directory>/metrics/`. They are local runtime artifacts and are
  never committed.

The billing summary is unchanged and shows no provider cost; provider
cost never enters any `/api/billing/*` response.

### Installable shell and offline reading

`manifest.webmanifest` and `sw.js` ship with the static build, so any HTTPS
deployment (including `localhost`) can be installed from the browser menu. The
service worker caches the shell, modules, brand mark and the three runtime data
snapshots. It never caches `/api/`, `/healthz`, `/readyz`, `/profile.json`,
`/passport.json` or the operator console, so a session or an operator's token
cannot outlive itself in a cache.

- **Single-user node.** After a successful load or save, the last archive is
  mirrored into `localStorage` under `aerion.server.mirror.v1`. If the node is
  unreachable, the shell renders that mirror read-only with a visible banner;
  save attempts are refused instead of queued.
- **Shared workspace.** The archive is server-only. A flag records mode,
  deployment and workspace identity, but no state, flight, note or token is
  mirrored. Offline, the shell shows the workspace banner and an empty archive
  until the connection returns.
- **Static deployment.** There is no node, so the existing browser archive stays
  editable offline; the banner says so.
- **Deploying a shell change.** Bump `VERSION` in `src/sw.js`; the previous cache
  is deleted on activate. HTML, CSS and modules are network-first (cache
  fallback), data snapshots are stale-while-revalidate. Clearing site data also
  removes the mirror and any installed worker.
- **Updating.** On reconnect, choose **重新载入** in the banner or reload the
  page. There is no background sync and no offline write queue in this release.


## Independent static production
Publish **dist/** only to a static host that supports HTTPS and JavaScript modules (e.g. a self-hosted Caddy/Nginx site). Set correct MIME types for .mjs and .json, compression, and `X-Content-Type-Options: nosniff`. The source repository is public; never publish a workspace backup or `.private.json` file. GitHub Pages can serve `dist/` from a public repository; a private repository would need a paid plan. No hosting deployment is claimed. `dist/` also contains `admin.html`; it only ever talks to its own origin and refuses to send a token to a host that does not answer `/healthz` like a node, so a static publication may keep or delete it.

## I am an aviation enthusiast on hugoxk.github.io
1. In Aerion choose **导出公开档案 JSON**. The downloaded snapshot contains only aggregate counts, collection coverage, airline/aircraft code counts, the taxonomy version, a generation time and a content-consistency hash; no date, route, flight number, seat, registration or note. In the local workspace service, **发布到本地服务** instead stores the same snapshot and serves it at `/profile.json`; both paths produce the same snapshot bytes and content-consistency hash.
2. Place the reviewed profile.json alongside widget.html, widget.mjs, profile-schema.mjs, i18n.mjs, style.css, tokens.css and brand/logo.svg + brand/favicon.svg on the static host. Re-publish after each update. The widget validates the snapshot version, allow-list and content-consistency hash before rendering. A contract version 3 snapshot is required; a version 2 file is refused and must be republished from the current build.
3. To withdraw a published identity, choose **撤销发布** and replace the hosted profile.json with the newly downloaded revoked file (or publish the revoked snapshot through the local service). The widget then refuses the snapshot with the revocation time. Revocation is local: the old file remains readable if it is still hosted, so overwrite or remove it on the static host.
4. After verifying the widget URL, add the following separately to the homepage (not modified in this work):

```html
<iframe src="https://YOUR-AERION-HOST/widget.html"
        title="我是飞友 · Aerion"
        width="100%" height="420"
        loading="lazy" referrerpolicy="no-referrer"
        style="border:0;border-radius:14px"></iframe>
```

Use a separate origin to isolate browser storage; configure frame-ancestors on the widget to permit the homepage. Production should set security headers independently of the development server. Keep the private app separate from the widget's public deployment if desired; publish only widget.html, widget.mjs, profile-schema.mjs, i18n.mjs, style.css, tokens.css, brand/logo.svg, brand/favicon.svg and approved profile.json.

## Optional local model drafting
The workspace can ask a local OpenAI-compatible endpoint to turn a free-text brief into a Mission DSL draft. It is off by default and never used for evidence, claims or narrative.

```sh
export AERION_LOCAL_MODEL_URL=http://127.0.0.1:11434/v1/chat/completions
export AERION_LOCAL_MODEL_NAME=qwen-local
export AERION_LOCAL_MODEL_TIMEOUT=5
npm run workspace
```

The URL must use `http` and loopback (`127.0.0.1` or `::1`); `localhost` is rewritten to `127.0.0.1`. Credentials, queries, fragments, redirects, arbitrary paths and non-loopback hosts are refused. `GET /api/session` reports whether the adapter is enabled, and the draft control stays hidden when it is not. For mission drafting, only fields the user typed are sent; the ledger, profile, flight numbers, dates, registrations and row notes are never part of the request. The model response must match a strict JSON schema and still pass `compile_mission`; any error falls back to the deterministic compiler with a typed reason. The repository bundles no weights and downloads no runtime. If the service runs in the container, the model must be reachable on the container's loopback; publishing a host endpoint is not supported by the default Compose file.

### Flight recognition

The same loopback endpoint powers **Autofill flights** on Home and Capture.
Choose a locally hosted vision-language model that understands Chat Completions
image inputs and supports structured JSON via `response_format.json_schema`.
For PDF input, either use a model server that accepts inline file messages
or enable local rendering as described below. Configure the model to run entirely on the
node, with remote forwarding and prompt logging disabled. The browser never
receives the model key. A static build alone has no inference service.

Users explicitly submit redacted text or a selected original file to the
workspace. Files can contain passenger data. The authenticated endpoint
`POST /api/capture/extract` accepts up to 20,000 characters or a 3 MiB
JPEG, PNG, WebP or PDF. Recognition has two concurrent slots. Socket timeouts
are 60 seconds for text and 120 seconds for images or PDFs. The server returns up to 16 proposed legs without saving the
input or changing the archive. The editor requires review and a separate
save for each leg. Verify the deployment with a consented sample of each
supported format. The automated browser gate uses a loopback test double
and checks transport, editing and persistence, without measuring accuracy.

For pasted text, the server checks proposed clocks against each flight
block, including explicit AM and PM. Recognized check-in, boarding and
gate-closing labels are excluded. Multiple conflicting times for the same
role are withheld. Leading zeros can differ in a proposed flight number,
but a uniquely matched ticket supplies its printed digits. Images and
PDFs still require visual review of every proposed field.

#### Local vision setup

One tested combination is llama.cpp b13791 with Qwen3-VL-2B-Instruct
(Q4_K_M and its Q8_0 vision projector). Obtain and verify compatible files
separately. Run the model as an unprivileged service on the same node.

```sh
llama-server -m /models/model.gguf --mmproj /models/mmproj.gguf -a qwen \
  --host 127.0.0.1 --port 18505 -c 8192 -np 1 --no-webui
```

In the workspace shell on Linux, install Poppler and util-linux for
`/usr/bin/pdftoppm` and `/usr/bin/prlimit`, then run

```sh
export AERION_LOCAL_MODEL_URL=http://127.0.0.1:18505/v1
export AERION_LOCAL_MODEL_NAME=qwen
export AERION_CAPTURE_PDF_RENDER=1
npm run build && npm run workspace
```

Rendering converts up to three pages to JPEG in a private temporary
directory and removes it after reading. Split longer documents before
uploading. Use a memory-backed temporary directory for sensitive files.
Allow at least 150 seconds for upstream responses at the reverse proxy.

For Docker, set `AERION_LLAMA_IMAGE` to a trusted, digest-pinned
llama.cpp server image and `AERION_MODEL_DIR` to an absolute directory
containing only `model.gguf` and `mmproj.gguf`, readable by UID 10001.
The optional overlay enables rendering, mounts the files read-only and
shares the application's loopback interface without publishing a model port.

```sh
docker compose -f docker-compose.yml -f docker-compose.vision.yml up -d --build
```

## Long-lived mission worker
Export private JSON, store locally with restricted permissions, run `npm run mission -- /absolute/path/to/state.private.json`. Writes via restricted temporary file + rename with an exclusive lock. For a persistent process run `npm run mission -- /absolute/path/to/state.private.json --interval 3600` (seconds 60–86400; Ctrl-C to stop). After a crash a stale .lock file must be inspected and removed only when the original process is confirmed absent. A local scheduler can also invoke the one-shot command; set working directory to repository root. Import the resulting file into Aerion after backing up existing state. No continuous service or scheduler is installed by default, and browser and CLI do not automatically synchronize.

## Atelier entry and rollback

Publish a clean **dist/** directory. Atelier serves every workspace at
`/`, `/index.html` and `/next.html`. The build ignores `AERION_ENTRY`.
Replace the previous directory or image and purge stale CDN files, including
`classic.html`. Configure static hosts to redirect that path to `/` without
overriding the browser fragment. The bundled servers already do this.
Roll back by redeploying a previous known-good image and its matching assets.

### Route parity ledger

Atelier handles shared fragments, invitation links, sign-in returns and
unknown paths in its own document. The offline worker never switches to the
classic document. A failed account gate offers a reload on the original URL.

In Capture, **Flight checks and source conflicts** also opens directly at
`/#/verify`. Select up to 20 version 1 JSON reports (2 MiB total), one per
existing flight. File selection stays in the current page. Inspect sources
before accepting a suggestion. The reader checks the archive identity and
references but does not authenticate a report's issuer. An explicit decision
saves related evidence and assertions, including when rejecting a suggestion.
Only the traveller can confirm passenger experience, one flight at a time.

Existing bookmarks use the closest native view. Verification opens Capture,
Circle opens Passport, and billing, coverage and knowledge open Settings.
Entity links preserve the kind and exact identifier. These aliases preserve
navigation while the capability ledger tracks remaining feature gaps.

The checked-in source of truth is [`schema/parity-ledger.json`](../schema/parity-ledger.json).
Each row is a capability with a stable id, its classic page, its Atelier
destination(s) and any gap in native support with an owner issue.
`npm run parity:check` validates the ledger against the classic page registry,
the Atelier route registry and every classic exit in the Atelier entry and
static shell, and fails when this table drifts from the JSON. Run
`npm run parity:build` after editing the ledger to regenerate the table below.

<!-- parity-ledger:start -->
| Id | Classic page | Capability | Atelier destination | Retained gap and owner |
| --- | --- | --- | --- | --- |
| overview.home | overview | Overview home | `#/today` | none |
| overview.first-run | overview | First-run cards | pending migration | first-run cards (#136) |
| overview.editions | overview | Edition controls | pending migration | edition controls (#136) |
| atlas.map | atlas | Atlas map | `#/atlas` | none |
| atlas.filters | atlas | Map filters | `#/atlas` | additional map filters (#136) |
| atlas.observation-layers | atlas | Observation layers | pending migration | observation layers (#136) |
| ledger.flights | ledger | Flight ledger | `#/flights` | none |
| ledger.capture | ledger | Capture and review | `#/capture` | none |
| ledger.editing | ledger | Flight editing and attachments | `#/flights` | none |
| ledger.import | ledger | Import and backup | `#/settings`, `#/sync` | Restoring attachment ZIPs into a live workspace (#136) |
| ledger.recovery | ledger | Recovery | pending migration | recovery (#136) |
| ledger.approval | ledger | Full approval | pending migration | full approval (#136) |
| verify.reports | verify | Verification reports | `#/capture` | none |
| verify.conflicts | verify | Source conflicts | `#/capture` | none |
| collections.hangar | collections | Hangar collections | `#/hangar` | none |
| collections.favorites | collections | Favorites | `#/favorites` | none |
| collections.catalogue | collections | Full catalogue and sources | pending migration | the full catalogue and sources (#136) |
| collections.wishes | collections | Wish editing | `#/favorites` | none |
| detail.identifiers | detail | Entity identifiers | `#/hangar` | none |
| detail.references | detail | Entity references | `#/hangar` | none |
| detail.reports | detail | Entity reports | `#/hangar` | Advanced reports (#136) |
| research.explore | research | Explore research workspace | `#/explore` | none |
| research.planner | research | Planner | `#/explore` | none |
| research.memory | research | Memory | `#/settings`, `#/explore` | none |
| research.missions | research | Mission tools | pending migration | mission tools (#136) |
| profile.passport | profile | Passport | `#/passport` | none |
| profile.publication | profile | Passport publication | pending migration | Legacy v3 public profile publication unavailable, signed-v4 passport publish is native on #/passport (#136) |
| profile.preview | profile | Passport preview | `#/passport` | none |
| profile.revocation | profile | Passport revocation | pending migration | Legacy v3 public profile revocation unavailable, signed-v4 passport revoke is native on #/passport (#136) |
| annual.story | annual | Annual story | `#/annual` | none |
| annual.exports | annual | Annual exports | `#/annual` | none |
| circle.membership | circle | Membership controls | `#/passport` | none |
| circle.sharing | circle | Sharing controls | `#/passport` | none |
| coverage.datasets | coverage | Dataset coverage | `#/settings` | none |
| coverage.observations | coverage | Observation reports | `#/settings`, `#/explore` | Detailed temporal and crosswalk reports (#136) |
| knowledge.library | knowledge | Reference library | `#/settings` | none |
| knowledge.inspection | knowledge | Reference inspection | `#/settings` | none |
| billing.usage | billing | Usage management | `#/settings` | none |
| billing.quota | billing | Quota management | `#/settings` | none |
| settings.sync | settings | Device sync | `#/sync` | none |
| settings.settings | settings | Settings home | `#/settings` | none |
| settings.account | settings | Account controls | `#/settings` | none |
| settings.identity | settings | GitHub identity linking | `#/settings` | none |
| settings.workspace-lifecycle | settings | Workspace create, import and export-then-delete | `#/settings` | none |
| settings.conflicts | settings | Sync conflicts | `#/sync` | none |
| settings.device-tokens | settings | Device tokens | `#/sync` | none |
| settings.backups | settings | Backups | `#/settings`, `#/sync` | In-place workspace restore with original files (#136) |
<!-- parity-ledger:end -->

Invitation fragments, OAuth errors and identity linking stay with the account
gate. Successful sign-in and account creation open Atelier. Widget, operator
console and public documents keep their own URLs.

### Action ledger and classic-exit ratchet

The checked-in source of truth for action ownership is
[`schema/action-ledger.json`](../schema/action-ledger.json). Each entry is
keyed by a stable capability id and records its kind, source symbol, mode,
required permission, destination, maturity, owner issue, regression id and
retirement condition; shipped capabilities are tracked separately from planned
ones. The exception registry in `src/next/classic-exits.mjs` is empty.
The application must not import a legacy navigation builder or redirect to
the classic document.

`npm run action-ledger:check` validates the ledger, the exit registry and the
source scan, and the same negative tests run under `npm test`. A new classic
reference or an unused registry exception fails the check, so a feature pull
request that replaces an exception removes it from both the registry and the
ledger instead of leaving it behind. The parity table above remains the
page-level summary of classic capabilities and retained gaps.

## Dated flight lookup

The authenticated editor can query a private, operator-installed SQLite index.
No provider key, model, or outbound request is involved. With no index the
traveller can still enter fields or reuse a route from their own records.
Use only files licensed for the deployment and for display to all its users.
Never load passenger manifests or booking details.

Download a **Reporting Carrier On-Time Performance** monthly ZIP from
[US DOT BTS](https://www.transtats.bts.gov/Fields.asp?gnoyr_VQ=FGJ).
For example, the [May 2025 archive](https://transtats.bts.gov/PREZIP/On_Time_Reporting_Carrier_On_Time_Performance_1987_present_2025_5.zip)
contains US reporting carrier records. Leave the ZIP intact.

```sh
python3 server/flight_facts.py /data/flights-new.db /imports/*.zip
```

Pass all months to keep. The builder checks every row and publishes to a new
path only after a successful build. Set AERION_FLIGHT_INDEX to that path on
the node and restart it. Keep the index outside dist and mount it read-only
for the service user. Retain the previous index for rollback. Unset the
variable to turn the lookup off. For scheduled publication, use the managed directory below.

For licensed schedules, supply UTF-8 CSV files instead of or alongside ZIPs
and add `--source "Operator name"`. Required columns are `date` (YYYY-MM-DD),
`flightNumber`, `from`, `to` (IATA). Optional columns are `departureTime`,
`arrivalTime` (scheduled local HH:MM), `arrivalDate`, `operatingCarrier`,
`aircraftPlanned`, `aircraftActual`, `registration`, `actualDeparture`,
`actualArrival` and `operation` (unknown, scheduled, operated, cancelled or
diverted). Actual equipment and clocks require operated or diverted evidence.
A BTS record supplies a tail number when available. It does not supply a
planned or actual aircraft type, or a local arrival date. Operating data
cannot validate the identity of a passenger.

Run `node scripts/dated-flight-smoke.mjs` after building the web app to
exercise a temporary CSV. Supply the path to the May 2025 BTS index as the
first argument to exercise a real AA1 occurrence on an isolated local node.

### Publish local flight releases on a timer

The optional Linux updater takes a complete snapshot from an authorized
local feed. It makes no network requests. The provider or operator supplies
the files and a trusted release manifest. A checksum detects changed bytes
but does not authenticate their publisher. Never use a passenger upload
directory as the feed.

Use a dedicated empty publication directory on a local filesystem with
hard links, atomic rename and directory locks. Keep it separate from the
workspace database. The updater needs enough space for the incoming files,
a staged copy, the build and the retained releases. Only the updater should
have write access. The node needs read access to the directory and group
read access to the files. For the hosted image, map the reader group to
container GID 10001. Mount the **directory** read-only in the container.
A file bind mount would keep pointing at the old inode.

Place each complete BTS ZIP or operator CSV beside `release.json`. Use
unique filenames, finish writing the files first, and atomically rename the
manifest into place last. The example below uses the known May 2025 BTS row
count. Use the provider's expected counts and dates for your release.

```sh
cd /var/lib/aerion/incoming
digest=$(sha256sum may.zip | cut -d ' ' -f1)
printf '{"generation":1,"rows":605648,"first":"2025-05-01","last":"2025-05-31","files":{"may.zip":"%s"}}\n' "$digest" > release.pending
mv release.pending release.json
```

Increase `generation` with every change. List every retained month and
include the total row count across all flight files. For licensed CSVs,
also set `source`. For a dated equipment mapping, include its checksum in
`files` and add `"fleet":{"file":"fleet.csv","source":"<provider>"}`.
The fleet rows do not count toward the flight total. The updater checks the
counts, bounds, SQLite integrity and presence of every previously covered
service date. These checks cannot establish the accuracy of individual
records or detect every omission within a date.

From the repository root, run as the updater account.

```sh
dir=/var/lib/aerion/flights
python3 server/flight_refresh.py "$dir" --manifest /var/lib/aerion/incoming/release.json
python3 server/flight_refresh.py "$dir" --status
```

Point `AERION_FLIGHT_INDEX` at the node's path to `current.sqlite` and
restart the node once. Subsequent publications work without a restart.
The same manifest returns `unchanged`. Failed validation leaves the live
index in service. Inspect the exit code and service journal after an error.

For unattended operation, provision a dedicated host account and group
named `aerion`, create both directories, and set `AERION_REPO` to the
absolute checkout path in `/etc/aerion/hosted-ops.env`. The account must
be able to read the repository and incoming files and write the publication
directory. Copy `deploy/hosted/aerion-flight-refresh.service` and its
`.timer` to `/etc/systemd/system/`, run `systemctl daemon-reload`, then
`systemctl enable --now aerion-flight-refresh.timer`. The timer checks two
minutes after boot and fifteen minutes after each completed run.

For a bad release, run `python3 server/flight_refresh.py "$dir" --rollback`.
This validates and restores the previous release, keeping the rejected
generation blocked. Supply a higher generation with corrected data before
the next publication. The rejected file may remain as `rejected.sqlite`.
Keep independent backups for disk failures and longer retention.

### Automatic flight review on the node

With `AERION_FLIGHT_INDEX` configured, the existing worker prepares dated
flight checks for live workspaces while the browser is closed. No separate
scheduler, credentials or network connection are required. It never downloads
the next data file. Replace the complete SQLite file atomically at the configured
path. Do not modify an open index in place.

The worker rotates through workspaces and prepares one page of up to 250
flights per turn. A finished workspace is eligible for another version check
after five seconds. A failed lookup backs off for one minute. Worker load and
the number of active workspaces affect latency. Each workspace retains at most
eight pages or 512 KiB of encoded results in process memory, whichever limit is
reached first. Treat this memory as private. Restarting discards it.

The authenticated review route checks the archive revision and index version
before using a prepared page. A hit includes `prepared: true`. Unprepared
pages, including the remainder of a large archive, still work on demand.
Nothing is written to the flight log. Suggestions still require approval and
cannot establish that someone took a flight. Local duplicate and overlap
checks still run in the browser. To disable preparation and dated lookups,
unset the index variable and restart the node.

### Marketing numbers and dated fleet evidence

The same importer accepts the US DOT **Marketing Carrier On-Time Performance**
ZIP, including the [May 2025 release](https://transtats.bts.gov/PREZIP/On_Time_Marketing_Carrier_On_Time_Performance_Beginning_January_2018_2025_5.zip).
A new index supports both the marketed and operating flight number. Choose
one BTS series per month to avoid overlapping evidence from the two tables.
Licensed flight CSVs can supply `marketingCarrier` and `operatingFlightNumber`
alongside the marketed `flightNumber` and `operatingCarrier`. A previous
reporting-only index remains readable. Rebuild it to add operating numbers.

To resolve operating aircraft types from an authorized historical fleet
register, add `--fleet /imports/fleet.csv --fleet-source "Registry name"`.
The UTF-8 header is `registration,validFrom,validThrough,aircraftType`.
Dates are inclusive ISO calendar days in the scheduled departure location.
Use only intervals that are known to be valid. The builder rejects overlapping
intervals for the same registration and a type contradicting direct evidence.
Only operated or diverted records with an observed tail and a matching
interval can gain an actual aircraft type. No type is derived from today's
ownership, a scheduled type or an undated registration list.

### Local time zones on operator schedules

The optional CSV fields `departureZone` and `arrivalZone` accept explicit
IANA time zone names. The machine building the index needs an installed
time zone database (for example the Linux tzdata package) when either
column is populated. An unknown name or a numeric offset fails the build.
Older indexes remain readable. Rebuild with a new feed generation to use
the extra fields. No time zone is inferred from a BTS clock, an airport
code, the device location or a country's default zone.

The editor can offer a previously recorded zone for an airport. It requires
an explicit choice and hides inconsistent, cancelled or disputed evidence.
The archive stores local readings. Its schema omits a same-day arrival date
and cannot store an arrival date earlier than departure. Bulk completion
therefore proposes only later arrival dates.

### Combining schedules and observed operations

An authorized schedule can supply the planned type while an operating
record supplies actual times, registration or the actual type. The node
combines records only for the same marketed number, departure date, airport
pair and known scheduled departure minute. Every other shared value must
agree. A scheduled or unknown operation may be resolved by an operated
record. Cancellations, diversions, missing departure times and conflicting
groups remain separate. A merged result names the contributing sources.
This rule applies to flight lookup, route search and background reviews.
Passenger confirmation remains a separate decision.
