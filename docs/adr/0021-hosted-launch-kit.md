# ADR-0021 · A hosted node ships as a kit: the same image behind one trusted proxy hop, one process, and a backup that restores to the path the node recorded

Status: accepted
Date: 2026-12-16

## Context

[ADR-0012](0012-github-identity.md) gave a node a GitHub identity,
[ADR-0018](0018-cloud-sign-up.md) made it able to create tenants by itself and
[ADR-0020](0020-operator-console.md) gave its operator a console. All three
describe a node on a public origin; none says how to run one. `docs/DEPLOY.md`
opened by saying that no packaged hosted deployment existed, the repository had
one Compose file for a single-user container, and nothing told an operator which
proxy headers the service trusts, what a backup must contain or how a backup
goes back. A hosted mode that exists only in code is not a deployment.

What the service already demands of whatever runs it:

- The `Host` the browser sent must arrive unchanged. The service answers `403`
  to any other `Host`; the public netloc and the loopback pair are the only ones
  it accepts.
- On a hosted node the client address is the right-most `X-Forwarded-For` hop,
  and the per-client limits key on it — sign-in 20 per minute, operator 60 per
  minute. In a container without that header every request arrives from the
  bridge gateway and shares one bucket.
- The GitHub sign-in flow state and the rate limiters live in the process; the
  migration lock is a file lock in the data directory.
- The control database stores the absolute path of every workspace, and the
  service opens exactly that path.
- The unit of backup is the whole data directory: the adopted first workspace,
  the control database beside it, one file per further workspace, `exports/` and
  model keys.

## Decision

### The same image, a second Compose file

`deploy/hosted/docker-compose.yml` is the single-user image with the identity
layer on: project `aerion-hosted`, `AERION_TENANCY=1`, its settings read from
`deploy/hosted/aerion.env`, `127.0.0.1:4174` only, a named volume at `/data`, a
read-only root with a 64 MiB `/tmp`, `no-new-privileges`, every capability
dropped, and `/readyz` as the health probe. There is no hosted image, no second
runtime and no orchestrator.

### One proxy hop, on the machine that runs the node

`deploy/hosted/nginx.conf.example` is the hop the service trusts: `Host $host`,
`X-Forwarded-For` overwritten with the client the edge saw and never appended
to, `client_max_body_size 8m` because the service refuses a body over 5 MB with
`413` and nginx's own 1 MB default would refuse a legitimate bundle first, and
`/api/` marked no-cache. The listener stays on loopback, so nothing but that hop
can set the two headers the service believes.

### One process

No second replica and no load balancer. A GitHub sign-in that starts on one
process must finish on the same one — the flow state is in memory — and the
rate limiters are per process, so a second process would both break sign-ins in
flight and multiply every limit. Sessions themselves are in the control
database, and SQLite would keep the files consistent across two processes on one
volume; that is not a reason to run two.

### Every setting in one file

`deploy/hosted/aerion.env.example` documents every `AERION_*` name the service
reads; `aerion.env` is ignored by git and by the build context. A test fails
when the service reads a name the example does not mention.

### Backup, verify, restore

`deploy/hosted/backup.sh` copies every database with SQLite's online backup
while the node runs, the control database first, and checks it against the
workspace files that follow: an archive that could not be restored is discarded
and retried, and the script exits non-zero rather than writing it. The archive
is created `0600` with `O_EXCL`, every member is `0600`, journal files are
skipped, and model keys (`<db-stem>.model.key`) stay out unless
`--with-model-keys` is given. `--verify` reopens every database, runs
`PRAGMA integrity_check`, checks the member modes and that every live workspace
has a database. `--restore` writes into an empty directory and refuses any path
other than the one the control database recorded, because the service opens
exactly that path. `--self-test` exercises all of it, refusals included.

## Consequences

- New: `deploy/hosted/docker-compose.yml`, `aerion.env.example`,
  `nginx.conf.example` and `backup.sh`; `test/hosted-deploy.test.mjs`;
  `docs/DEPLOY.md` is a hosted runbook; the README says what a hosted node is
  and is not.
- Tests: `npm test` 421 → 426 — five tests that pin the kit to the service's
  rules. `npm run test:service` is unchanged at 307: no server code changed.
- CI: the container job validates the hosted Compose file, boots the image in
  hosted mode, checks the hosted answers (the `401 auth_required` session, the
  `Host` rule, the operator routes), claims the first owner, backs up, verifies,
  restores into a second volume, boots the restored node, restores again from a
  directory on the host and scans both logs. The verification job runs
  `backup.sh --self-test`.
- Measured on the build machine, which has no Docker daemon:
  `docker compose -f deploy/hosted/docker-compose.yml config --quiet` passes
  with Compose v5.5.0 for the default volume and for
  `AERION_DATA_VOLUME=aerion-hosted-restore`, and the file validates against
  the Compose Specification schema. The same environment booted the service
  directly: `/healthz` answered `{"status":"ok","author":"HugoXK","schema":5}`,
  `GET /api/session` `401` with `hosted: true`, a wrong `Host` `403`, the
  operator routes `401` without the credential and `200` with it, and `404` on a
  node that has no token; the claim returned `200`; then backup, verify, restore
  to the recorded path and a second boot answering `claim: false` with the
  workspace intact.
- An operator now has a supported way to run a hosted node, and the way is
  deliberately narrow: one process, one proxy hop, a loopback publish.
- A backup is the whole data directory, not one database. A restore is a new
  volume and a change of `AERION_DATA_VOLUME`, not a file copy into a running
  node.
- A restored node has no model keys: the owner sets the key again.

## Alternatives considered

| Option | Why not chosen |
| --- | --- |
| A separate hosted image | Nothing differs but the environment; a second image is a second thing to patch and to trust |
| Publish the container on `0.0.0.0` and let the edge reach it | Anything that can reach the port can set the `Host` and `X-Forwarded-For` the service believes |
| Append to `X-Forwarded-For` (`$proxy_add_x_forwarded_for`) | The service reads the right-most hop, which would then be the proxy, and every client would share one limiter bucket |
| Two replicas behind a load balancer | The sign-in flow state and the limiters are per process; a flow started on one replica cannot finish on another |
| One archive per workspace, or `GET /api/backup` | A workspace export is not the control database; restoring one archive at a time loses memberships, sessions and invites |
| Copy database files with `cp` | A WAL-mode database copied as files can be torn; the online backup is consistent on its own |
| Put model keys in the archive | A backup is copied to other machines; a credential should not travel with it by default |
| Restore wherever the operator likes, rewriting the recorded paths | The service opens the recorded path; rewriting the control database is a migration nobody has written |
| Kubernetes, a systemd unit or a one-click installer | Nothing here needs an orchestrator, and the maintainer's server is one machine with a user-space nginx and a Cloudflare tunnel |

## Known limits

- The container steps have run only in CI, not on the maintainer's server; the
  build machine has no Docker daemon.
- One process: a restart ends nothing but in-flight requests, yet a second
  process would break sign-ins in flight and multiply the limits. Scaling needs
  a shared flow store and a shared limiter, neither of which exists.
- The edge is not described here. Which `X-Forwarded-For` the proxy must send
  depends on the tunnel or CDN in front, and the runbook's checks are what
  proves it.
- The archive on the same disk is not a backup: copying it off the machine,
  scheduling and retention are the operator's.
- A restore needs an archive uid 10001 can read. From a directory on the host
  that means opening the file for the duration of the restore; the runbook gives
  the two `chmod` commands.
- Model keys are not in the archive; `--with-model-keys` exists for an operator
  who accepts that.
- The node terminates no TLS: it speaks plain HTTP on loopback and the edge
  terminates TLS.

## Revisit trigger

- A second process or replica is needed: a shared store for the sign-in flow, a
  shared limiter and a migration lock that works across hosts come first.
- The edge sends `X-Forwarded-For` in a form the example does not cover: record
  the variant in the example and exercise it in CI.
- Backups must be scheduled, retained or encrypted: that is a service around
  `backup.sh`, not a change to it.
- The data directory outgrows one volume: per-workspace files already are
  separate, and the restore's recorded-path rule would have to change with them.
- The maintainer's server runs a Compose that rejects the file: record the
  version and what it said.
