#!/bin/sh
# One scheduled backup of a hosted node: archive it, verify the archive, and
# record the outcome where the node can read it.
#
#   scheduled-backup.sh [--compose FILE] [--with-model-keys] DATA_DIR DEST_DIR
#   scheduled-backup.sh --self-test
#
# With --compose the data lives in the running container's volume: backup.sh is
# piped into the container, so the image needs no copy of it and the node keeps
# serving while it is read. Without it the data directory is on this machine.
#
# The result is written to DEST_DIR/last-backup.json — a fixed vocabulary
# (result, verified, at, archive name, bytes, error code) that the node's
# GET /api/admin/metrics reports as the last backup result. The file is replaced
# atomically and is private. The command exits non-zero when the archive is
# missing, fails verification, or the result could not be recorded, so a timer
# unit that runs it reports the failure.
#
# Model keys are credentials, not archive data: they are left out unless
# --with-model-keys is given, exactly as in backup.sh.
#
# Python 3 standard library only.
set -eu
exec python3 - "$0" "$@" <<'PY'
import argparse
import json
import sqlite3
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(sys.argv[1]).resolve().parent
sys.path.insert(0, str(HERE))
import hosted_ops  # noqa: E402  (the module sits beside this script)


def say(message):
    print(message, flush=True)


def run(node, script, data, dest, with_keys, out=say):
    """One run: archive, verify, record. Returns the exit code."""
    before = set(node.archives(dest))
    arguments = [data, dest] + (["--with-model-keys"] if with_keys else [])
    done = node.backup(script, *arguments)
    out(((done.stdout or "") + (done.stderr or "")).rstrip())
    result, error, archive, verified = "ok", None, None, False
    if done.returncode != 0:
        result, error = "failed", "backup_failed"
    else:
        fresh = [name for name in node.archives(dest) if name not in before]
        if not fresh:
            result, error = "failed", "no_new_archive"
        else:
            archive = fresh[0]
            check = node.backup(script, "--verify", dest.rstrip("/") + "/" + archive)
            out((check.stdout or "").rstrip())
            if check.returncode == 0:
                verified = True
            else:
                out((check.stderr or "").rstrip())
                result, error = "failed", "verify_failed"
    payload = hosted_ops.result_payload(result, verified, hosted_ops.stamp(), archive,
                                        node.size(dest, archive) if archive else None, error)
    if not node.write_result(dest, payload):
        out("the result file could not be written in %s: the node will report the last backup as unknown" % dest)
        return 1
    out("recorded %s: result=%s verified=%s archive=%s error=%s"
        % (hosted_ops.RESULT_FILE, payload["result"], payload["verified"], payload["archive"], payload["error"]))
    return 0 if result == "ok" and verified else 1


def fixture(data):
    """A data directory shaped like a node's: a control database and one workspace."""
    (data / "workspaces").mkdir(parents=True)
    control = sqlite3.connect(str(data / "workspace.db.control.db"))
    control.execute("PRAGMA journal_mode=WAL")
    control.execute("CREATE TABLE workspaces(id TEXT PRIMARY KEY, path TEXT NOT NULL, deleted_at TEXT)")
    control.execute("CREATE TABLE sessions(id TEXT PRIMARY KEY, revoked TEXT)")
    control.execute("CREATE TABLE invites(id TEXT PRIMARY KEY, used TEXT, revoked TEXT)")
    control.execute("INSERT INTO workspaces VALUES(?,?,?)", ("ws_a", str(data / "workspace.db"), None))
    control.commit()
    control.close()
    workspace = sqlite3.connect(str(data / "workspace.db"))
    workspace.execute("PRAGMA journal_mode=WAL")
    workspace.execute("CREATE TABLE flights(id INTEGER PRIMARY KEY, note TEXT)")
    workspace.execute("INSERT INTO flights(note) VALUES(?)", ("备份演练",))
    workspace.commit()
    workspace.close()


def self_test():
    script = HERE / "backup.sh"
    quiet = lambda *_: None
    with tempfile.TemporaryDirectory() as root:
        root = Path(root)
        data = root / "data"
        fixture(data)
        dest = root / "backup"
        node = hosted_ops.Node()

        assert run(node, script, str(data), str(dest), False, out=quiet) == 0
        recorded = json.loads((dest / hosted_ops.RESULT_FILE).read_text(encoding="utf-8"))
        assert hosted_ops.valid_result(recorded) is not None, recorded
        assert recorded["result"] == "ok" and recorded["verified"] is True
        assert hosted_ops.ARCHIVE_NAME.match(recorded["archive"]), recorded
        assert recorded["bytes"] == (dest / recorded["archive"]).stat().st_size
        assert recorded["error"] is None
        assert (dest / hosted_ops.RESULT_FILE).stat().st_mode & 0o077 == 0, "the result file is private"

        # A second run adds an archive and replaces the result.
        assert run(node, script, str(data), str(dest), False, out=quiet) == 0
        assert len(node.archives(str(dest))) == 2
        assert len(list(dest.iterdir())) == 3, "two archives and one result file"

        # A data directory that is not one fails, and the failure is recorded.
        assert run(node, script, str(root / "missing"), str(dest), False, out=quiet) == 1
        recorded = json.loads((dest / hosted_ops.RESULT_FILE).read_text(encoding="utf-8"))
        assert (recorded["result"], recorded["verified"], recorded["error"]) == ("failed", False, "backup_failed")

        # An archive that does not verify is recorded as such, never as a success.
        class Unverifiable(hosted_ops.Node):
            def backup(self, backup_script, *args):
                if args[:1] == ("--verify",):
                    return subprocess.CompletedProcess(args, 1, "", "verification failed")
                return hosted_ops.Node.backup(self, backup_script, *args)

        assert run(Unverifiable(), script, str(data), str(dest), False, out=quiet) == 1
        recorded = json.loads((dest / hosted_ops.RESULT_FILE).read_text(encoding="utf-8"))
        assert (recorded["result"], recorded["verified"], recorded["error"]) == ("failed", False, "verify_failed")

        # A run reads the data directory and writes nothing into it.
        before = sorted(item.name for item in data.iterdir())
        assert run(node, script, str(data), str(dest), False, out=quiet) == 0
        assert sorted(item.name for item in data.iterdir()) == before
        assert all(name.endswith(("-wal", "-shm")) or name in ("workspace.db", "workspace.db.control.db", "workspaces")
                   for name in before), before
    print("scheduled-backup.sh self-test: PASS")
    return 0


def main(argv):
    if argv[:1] == ["--self-test"]:
        try:
            return self_test()
        except Exception as error:  # a failed self-test is a failed command
            print("scheduled-backup.sh self-test: FAILED (%s: %s)" % (type(error).__name__, error), file=sys.stderr)
            return 1
    parser = argparse.ArgumentParser(prog="scheduled-backup.sh", add_help=True,
                                     description="Back up a hosted node, verify the archive and record the result.")
    parser.add_argument("--compose", help="Compose file of the running node; without it the data is on this host")
    parser.add_argument("--with-model-keys", action="store_true",
                        help="include <db-stem>.model.key files: credentials, off by default")
    parser.add_argument("data_dir", help="the node's data directory, for example /data")
    parser.add_argument("dest_dir", help="where the archive and the result file go, for example /data/backup")
    options = parser.parse_args(argv)
    script = HERE / "backup.sh"
    if not script.is_file():
        print("backup.sh is not beside this script: %s" % script, file=sys.stderr)
        return 2
    return run(hosted_ops.Node(options.compose), script, options.data_dir, options.dest_dir, options.with_model_keys)


sys.exit(main(sys.argv[2:]))
PY
