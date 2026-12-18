#!/bin/sh
# Is the hosted node ready, and is its newest backup one that restores?
#
#   hosted-check.sh [--origin URL] [--dest-dir DIR] [--compose FILE]
#                   [--max-age SECONDS] [--timeout SECONDS]
#   hosted-check.sh --self-test
#
# Four checks, each printed as one line:
#   readyz   GET <origin>/readyz; anything but 200 with {"status":"ready"} fails
#   backup   backup.sh --verify on the newest archive in the destination
#   age      the newest archive is younger than --max-age (default 48 hours)
#   result   the scheduler's last-backup.json says ok and verified
#
# The command exits 0 only when all four pass, so a timer unit that runs it
# fails when the node answers 503, when no archive exists, when the newest one
# does not verify, when it is too old, or when the last scheduled run failed.
# No credential is sent, and no redirect is followed: a proxy that answers
# instead of the node is a failure, not a pass.
#
# Python 3 standard library only.
set -eu
exec python3 - "$0" "$@" <<'PY'
import argparse
import http.server
import json
import sqlite3
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

HERE = Path(sys.argv[1]).resolve().parent
sys.path.insert(0, str(HERE))
import hosted_ops  # noqa: E402  (the module sits beside this script)

DEFAULT_ORIGIN = "http://127.0.0.1:4174"
DEFAULT_DEST = "/data/backup"
DEFAULT_MAX_AGE = 172800
DEFAULT_TIMEOUT = 5.0


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def valid_origin(origin):
    parts = urllib.parse.urlparse(origin)
    return (parts.scheme in ("http", "https") and bool(parts.netloc) and not parts.username
            and not parts.password and not parts.query and not parts.fragment)


def probe(origin, timeout):
    """(status, body) of GET <origin>/readyz, or (None, reason). No credential is sent."""
    opener = urllib.request.build_opener(NoRedirect)
    request = urllib.request.Request(origin.rstrip("/") + "/readyz", headers={"Accept": "application/json"})
    try:
        with opener.open(request, timeout=timeout) as response:
            return response.status, response.read(4096).decode("utf-8", "replace")
    except urllib.error.HTTPError as error:
        return error.code, error.read(4096).decode("utf-8", "replace")
    except (urllib.error.URLError, OSError, ValueError) as error:
        return None, str(error)


def stage(body):
    try:
        return str(json.loads(body).get("stage") or "unknown")
    except ValueError:
        return "unreadable"


def check(options, out=print):
    """Run the four checks. Returns 0 when the node is ready and its backup is sound."""
    node = hosted_ops.Node(options.compose)
    script = HERE / "backup.sh"
    failures = []

    def line(name, ok, detail):
        out("%-9s %-4s %s" % (name, "ok" if ok else "FAIL", detail))
        if not ok:
            failures.append(name)

    status, body = probe(options.origin, options.timeout)
    if status is None:
        line("readyz", False, "the node did not answer %s (%s)" % (options.origin, body))
    elif status == 503:
        line("readyz", False, "503: the node is not ready (stage %s)" % stage(body))
    elif status != 200:
        line("readyz", False, "HTTP %s from %s/readyz" % (status, options.origin.rstrip("/")))
    elif stage(body) == "unreadable":
        line("readyz", False, "200 without a readable readiness body: this is not an Aerion node")
    else:
        line("readyz", True, "200, stage %s" % stage(body))

    names = node.archives(options.dest_dir)
    if not names:
        line("backup", False, "no archive in %s" % options.dest_dir)
        line("age", False, "no archive to date")
    else:
        newest = names[0]
        done = node.backup(script, "--verify", options.dest_dir.rstrip("/") + "/" + newest)
        if done.returncode == 0:
            line("backup", True, "%s verifies" % newest)
        else:
            detail = (done.stderr or done.stdout or "").strip().splitlines()
            line("backup", False, "%s does not verify: %s" % (newest, detail[-1] if detail else "no output"))
        moment = hosted_ops.archive_moment(newest)
        age = time.time() - moment if moment is not None else None
        if age is None:
            line("age", False, "%s has no readable time in its name" % newest)
        elif age > options.max_age:
            line("age", False, "%s is %d hours old (limit %d)" % (newest, age // 3600, options.max_age // 3600))
        else:
            line("age", True, "%s is %d minutes old" % (newest, max(0, age) // 60))

    raw = node.read_result(options.dest_dir)
    if raw is None:
        line("result", False, "the scheduler has recorded no result in %s" % options.dest_dir)
    elif hosted_ops.valid_result(raw) is None:
        line("result", False, "the recorded result cannot be read by the node")
    elif raw["result"] != "ok" or raw.get("verified") is not True:
        line("result", False, "the last scheduled backup was %s (%s)"
             % (raw["result"], raw.get("error") or "not verified"))
    else:
        line("result", True, "ok and verified at %s" % raw["at"])

    if failures:
        out("hosted-check: FAILED (%s)" % ", ".join(failures))
        if "readyz" in failures:
            out("next: the node is not serving; read its log and wait for /readyz — docs/DEPLOY.md, 节点未就绪")
        if {"backup", "age", "result"} & set(failures):
            out("next: the backup is missing, stale or unsound; run the backup by hand and read the result — "
                "docs/DEPLOY.md, 备份失败")
        return 1
    out("hosted-check: ok")
    return 0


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
    workspace.execute("INSERT INTO flights(note) VALUES(?)", ("检查演练",))
    workspace.commit()
    workspace.close()


class Handler(http.server.BaseHTTPRequestHandler):
    status = 200

    def do_GET(self):
        ready = self.status == 200
        body = json.dumps({"status": "ready" if ready else "not_ready",
                           "stage": "ready" if ready else "starting"}).encode("utf-8")
        self.send_response(self.status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        pass


def self_test():
    script = HERE / "backup.sh"
    node = hosted_ops.Node()
    with tempfile.TemporaryDirectory() as root:
        root = Path(root)
        data = root / "data"
        fixture(data)
        dest = root / "backup"
        assert node.backup(script, str(data), str(dest)).returncode == 0
        name = node.archives(str(dest))[0]
        assert node.write_result(str(dest), hosted_ops.result_payload(
            "ok", True, hosted_ops.stamp(), name, node.size(str(dest), name)))

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        origin = "http://127.0.0.1:%d" % server.server_address[1]

        def run(**changes):
            options = argparse.Namespace(origin=origin, dest_dir=str(dest), compose=None,
                                         max_age=DEFAULT_MAX_AGE, timeout=5.0)
            for key, value in changes.items():
                setattr(options, key, value)
            lines = []
            code = check(options, out=lines.append)
            return code, "\n".join(lines)

        try:
            code, text = run()
            assert code == 0, text
            assert "hosted-check: ok" in text and "FAIL" not in text, text

            Handler.status = 503
            code, text = run()
            assert code == 1 and "503" in text and "readyz" in text and "节点未就绪" in text, text
            Handler.status = 200

            code, text = run(origin="http://127.0.0.1:1")
            assert code == 1 and "did not answer" in text, text

            # An archive that cannot be read is a failed check, not a pass.
            (dest / name).write_bytes(b"not an archive")
            code, text = run()
            assert code == 1 and "does not verify" in text and "备份失败" in text, text
            for stale in dest.glob("aerion-backup-*.tar.gz"):
                stale.unlink()
            assert node.backup(script, str(data), str(dest)).returncode == 0
            name = node.archives(str(dest))[0]
            assert len(node.archives(str(dest))) == 1

            code, text = run(max_age=0)
            assert code == 1 and "hours old" in text, text

            assert node.write_result(str(dest), hosted_ops.result_payload(
                "failed", False, hosted_ops.stamp(), name, None, "verify_failed"))
            code, text = run()
            assert code == 1 and "verify_failed" in text, text
            (dest / hosted_ops.RESULT_FILE).write_text("{", encoding="utf-8")
            code, text = run()
            assert code == 1 and "cannot be read" in text, text
            (dest / hosted_ops.RESULT_FILE).unlink()
            code, text = run()
            assert code == 1 and "no result" in text, text
            for stale in dest.glob("aerion-backup-*.tar.gz"):
                stale.unlink()
            code, text = run()
            assert code == 1 and "no archive" in text and "no archive to date" in text, text
        finally:
            server.shutdown()
            server.server_close()
    print("hosted-check.sh self-test: PASS")
    return 0


def main(argv):
    if argv[:1] == ["--self-test"]:
        try:
            return self_test()
        except Exception as error:  # a failed self-test is a failed command
            print("hosted-check.sh self-test: FAILED (%s: %s)" % (type(error).__name__, error), file=sys.stderr)
            return 1
    parser = argparse.ArgumentParser(prog="hosted-check.sh", add_help=True,
                                     description="Check that the node is ready and that its newest backup restores.")
    parser.add_argument("--origin", default=DEFAULT_ORIGIN, help="the node's own address (default %(default)s)")
    parser.add_argument("--dest-dir", default=DEFAULT_DEST, help="where the archives are (default %(default)s)")
    parser.add_argument("--compose", help="Compose file of the running node; without it the data is on this host")
    parser.add_argument("--max-age", type=int, default=DEFAULT_MAX_AGE,
                        help="how old the newest archive may be, in seconds (default %(default)s)")
    parser.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT, help="seconds to wait for /readyz")
    options = parser.parse_args(argv)
    if not valid_origin(options.origin):
        print("--origin must be an http or https address without credentials, a query or a fragment", file=sys.stderr)
        return 2
    if options.max_age < 0:
        print("--max-age must not be negative", file=sys.stderr)
        return 2
    if not (HERE / "backup.sh").is_file():
        print("backup.sh is not beside this script: %s" % (HERE / "backup.sh"), file=sys.stderr)
        return 2
    return check(options)


sys.exit(main(sys.argv[2:]))
PY
