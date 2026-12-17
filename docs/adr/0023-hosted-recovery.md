# ADR-0023 · A deletion decides twice, an export is complete before it has a name, and a restore hands back data with no live credential

Status: accepted
Date: 2026-12-17

## Context

[ADR-0020](0020-operator-console.md) gave an operator suspend, resume and
delete; [ADR-0021](0021-hosted-launch-kit.md) gave the node a backup, a
verification and a restore. Both were written against a node with one request at
a time. Issue #99 is what an audit of the two found when it read them as a
multi-tenant service, and every line below was read in the code, not inferred.

**The deletion decided once and acted twice.** `delete_workspace` and
`admin_delete` checked the workspace name, the actor's role and the
last-workspace rule in a first transaction, wrote the export without the lock,
and then marked the workspace deleted in a second transaction that re-read
nothing. A second request could, in that window, delete the only other
workspace, demote the owner, delete the same workspace first, suspend the
actor's own workspace or revoke the actor's session. The first decision was
still acted on.

**The export was private only at the end.** `export_workspace` created the
final name with `open(target, "x")` under the process umask, wrote it and only
then called `chmod 0600`. A full archive of a traveller's flights was readable
by the node's group and others while it was being written, and a process killed
half way left a truncated file under the name the deletion was about to record.

**The worker knew and did not act.** The background worker re-read the list of
live workspaces every 5 s and ticked every 0.5 s, so a suspended or deleted
workspace kept running its jobs for up to 5 s after it stopped being served.

**The backup could contain a database nobody wrote.** `backup.sh` opened each
source read-write. A workspace file that vanished between the directory walk
and the copy was created again, empty, in the live data directory and archived
as if it were the workspace. The archive carried no manifest, so a file changed
inside it, a member listed twice or a member missing verified as well as the
day it was written. The restore wrote straight into the target, verified only
afterwards, and left every session, every unused invite and every sync peer
live — a restored node accepted credentials that had travelled with the archive.

## Decision

### A deletion decides twice, and a refusal names the export

`_owner_deletion_checks` is the one place that reads what an owner deletion
depends on — the membership and its role, the workspace and its name, the
last-workspace count, and that the actor is not deleting the workspace they are
in. It runs before the export and again inside the transaction that marks the
workspace deleted, where `_session_still_live` also re-reads the session row
and the actor's own workspace. `admin_delete` re-reads the name and the count in
its marking transaction the same way. A refusal after the export marks nothing,
revokes nothing and carries the export's file name in `details.export`, so the
answer can say which file was written. The export stays on disk: it is the
traveller's own archive and nothing here deletes it.

The window is not closed by moving the export into the transaction. The export
is a full read of a database and the registry has one lock; a slow export would
hold every other request behind it, and a failed export would have to undo a
marking. The window is closed by not trusting what the first transaction saw.

### An export is private from its first byte and complete before it has a name

`write_export` creates the file with `O_CREAT | O_EXCL` and mode `0600` under a
temporary name, writes it, flushes and fsyncs it, reads it back and parses it,
compares what it read with what it wrote, and only then links it to its final
name and fsyncs the directory. A link cannot replace a name that exists, so a
second export never overwrites the first; a filesystem without hard links falls
back to a rename after the same check. A failure at any step removes the
temporary file and leaves nothing under the final name.

### The worker ticks what is live now

`refresh_targets(registry, log)` reads the live workspaces on every tick and
returns the registry's own instance for each, so a suspension or a deletion
stops a workspace's jobs within one tick. It never closes an instance: a
request that was already accepted may still be using the connection, and the
deletion path already closes the instance when it deletes the files. A
workspace that cannot be opened is reported as `worker.error` with
`workspace_open_failed` and left out, as before.

### A backup carries a manifest and never gets its name half written

`deploy/hosted/backup.sh` opens every source with `file:…?mode=ro`, refuses a
source that is not a non-empty file, and refuses a copy whose schema object
count differs from the source's. The archive is written as
`.<name>.partial-<pid>` and linked to its final name only when the last byte is
on disk; an attempt that found a workspace without a database removes it
without publishing it. The last member is `MANIFEST.sha256`: the SHA-256 of
every other member in `sha256sum -c` format under the format line
`# aerion-backup-manifest 1`. `--verify` checks member modes, duplicate names,
every digest and size, names the manifest lists but the archive does not carry,
and that every live workspace has a database. An archive written before the
manifest existed still verifies its databases and says that the other files
were not checked.

### A restore is staged, verified, and leaves no live credential

`--restore` writes into a staging directory inside the target, checks every
member against the manifest and every database with `PRAGMA integrity_check`
and a schema object count there, checks that every live workspace has a
database, and then revokes every session and every unused invite in the control
database and every sync peer in the workspace databases. Only then does it move
the entries into place. `.aerion-restore-incomplete` is in the target from the
first byte written until the last: `serve` refuses to start on a directory that
carries it, and `backup` refuses to back one up. A restore that fails before
anything moved removes what it created; one that fails afterwards leaves the
marker and says so.

Circle documents (`circle_follows`) are not credentials and are left as they
were, with the archive.

## Consequences

- Changed: `server/tenancy.py` (both deletions), `server/service.py` (export,
  worker, restore marker), `deploy/hosted/backup.sh`, `docs/DEPLOY.md`,
  `test/hosted-deploy.test.mjs`.
- Tests: `npm test` 473 → 474 — one test pins that the service refuses a
  directory a restore did not finish. `npm run test:service` 307 → 317: five
  owner-deletion races (last workspace, demoted owner, already deleted,
  suspended actor workspace, revoked session), one operator-deletion race, and
  four for the export, the marker and the worker's target list.
- Measured on the build machine: `sh deploy/hosted/backup.sh --self-test` passes
  — an archive that is private, control database first, manifest last, no
  journal files, no model key; a vanished source that is not created again and
  an empty file that is refused; a tampered file, a repeated member and a
  manifest-less archive; a restore that revokes 1 session, 1 unused invite and
  2 sync peers, leaves a used invite alone and leaves no marker; a restore into
  a directory that is not empty, to another path, or from a tampered archive,
  each writing nothing. `npm run drill:restore`, `npm run test:tenancy` and
  `npm run test:admin` pass. The container steps have not run here: the build
  machine has no Docker daemon, so CI is where the hosted node is booted,
  backed up, restored into a second volume and booted again.
- An operator who restores a node has to tell every member to sign in again
  and to pair every device again. That is the intended cost of restoring
  credentials that left the machine.
- The background worker reads the control database twice a second. That is
  nothing for one node and would matter for thousands of tenants in one
  process, which this design does not have.

## Alternatives considered

| Option | Why not chosen |
| --- | --- |
| Decide once and write the export inside the marking transaction | The export is a full read of the workspace; under the registry's one lock it would hold every other request behind it, and a failed export would have to undo a marking |
| Rename the temporary export into place | A rename replaces whatever is there; a link cannot, so a second export with the same name fails instead of destroying the first |
| Leave the export in place and `chmod` it afterwards | The archive is group- and world-readable while it is being written, and a truncated file keeps the name the deletion records |
| Keep the worker's five-second refresh | A suspended workspace keeps running its jobs for up to five seconds after it stops being served |
| Close a suspended workspace's instance in the worker | A request that was already accepted may still be using the connection; closing it under the request turns a served answer into a 500 |
| A JSON manifest | `sha256sum -c` is a format the operator's own tools already check |
| Restore in place and verify afterwards | A verification that fails after the move leaves a directory the node would serve |
| Keep sessions, invites and sync peers valid after a restore | They are bearer credentials that travelled with the archive; a restored node must not accept them |
| Delete the export a refused deletion wrote | It is the traveller's archive and the answer names it; deleting a file because a race was lost would be a second surprise |

## Known limits

- The container steps — booting the hosted image, backing up, restoring into a
  second volume and booting the restored node — run in CI only.
- An archive written before this change verifies its databases and nothing
  else; it has no manifest to check the exports and the other files against.
- The export written before a refused deletion stays in `exports/` until the
  owner removes it.
- The two decisions of a deletion are still two transactions. What the second
  one checks is read again; what it cannot check is what happens after it.
- A deletion still closes the workspace instance as it deletes the files, while
  a request that authenticated just before the marking may be using it. That is
  unchanged, and it is the one place where an in-flight request can fail.
- The worker does not close an instance for a workspace that is suspended;
  only the deletion path closes instances.
- Model keys are outside the archive unless `--with-model-keys` is given, as
  in [ADR-0021](0021-hosted-launch-kit.md).

## Revisit trigger

- An export that is a single read under the lock exists: then the deletion can
  decide once, and this ADR's first decision is superseded.
- A restore that keeps credentials is wanted — a rollback on the same node
  right after a failed upgrade: it needs an explicit flag, never the default.
- Refused-after-export deletions need to be observable: a counter or a log
  line, which the operator log's fixed field list does not have today.
- The manifest needs a signature, or the archive needs encryption at rest: that
  is the operator's scheduling and retention, around this script.
- A second process runs the background worker: the per-tick read is per
  process, and the single-process rule of ADR-0021 would have to change first.
