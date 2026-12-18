"""Shared helpers for the hosted node's scheduled backup and its health check.

Both scripts run on the machine that operates the node, never inside the
container: the data lives in the container's volume, and `backup.sh` is piped
into the container so the image needs no copy of it. When the data directory is
on this host instead, the same calls run here. Nothing here writes to the
node's data directory except the one result file the node reads back.

Python 3 standard library only.
"""

import calendar
import json
import re
import subprocess
import time

RESULT_FILE = "last-backup.json"
ARCHIVE_NAME = re.compile(r"^aerion-backup-(\d{8}T\d{6}Z)(-\d+)?\.tar\.gz$")
STAMP = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")
# The only words a result file may carry as its error: a code, never a path.
# The node reads a result with its own vocabulary (server/service.py) and
# reports a file it cannot read as unknown, so these three are all a scheduler
# ever needs to say.
RESULT_CODES = ("backup_failed", "no_new_archive", "verify_failed")


def stamp(epoch=None):
    """A UTC stamp in the shape the node parses."""
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() if epoch is None else epoch))


def archive_moment(name):
    """When an archive was written, read from its name; None for another name."""
    match = ARCHIVE_NAME.match(name or "")
    if not match:
        return None
    try:
        return float(calendar.timegm(time.strptime(match.group(1), "%Y%m%dT%H%M%SZ")))
    except ValueError:
        return None


def archive_order(name):
    """Sort key for "newest first": the stamp in the name, then its suffix.

    Two archives written in the same second differ only by the `-1`, `-2` …
    suffix backup.sh adds, so the order never depends on a filesystem's
    timestamp resolution.
    """
    match = ARCHIVE_NAME.match(name or "")
    if not match:
        return (0.0, 0)
    return (archive_moment(name) or 0.0, int(match.group(2)[1:]) if match.group(2) else 0)


def result_payload(result, verified, at, archive=None, size=None, error=None):
    """The result file's content: a fixed vocabulary, nothing else."""
    return {
        "result": result if result in ("ok", "failed") else "failed",
        "verified": bool(verified),
        "at": at,
        "archive": archive if archive and ARCHIVE_NAME.match(archive) else None,
        "bytes": size if isinstance(size, int) and not isinstance(size, bool) and size >= 0 else None,
        "error": error if error in RESULT_CODES else None,
    }


def valid_result(raw):
    """The result as the node will read it, or None when it is not one."""
    if not isinstance(raw, dict) or raw.get("result") not in ("ok", "failed"):
        return None
    if not isinstance(raw.get("at"), str) or not STAMP.match(raw["at"]):
        return None
    return raw


class Node:
    """Runs a command where the node's data lives: in the container or here."""

    def __init__(self, compose=None, service="aerion"):
        self.compose = compose or None
        self.service = service

    def _prefix(self):
        if not self.compose:
            return []
        return ["docker", "compose", "-f", self.compose, "exec", "-T", self.service]

    def shell(self, script, *args):
        """Run a POSIX shell snippet with these positional arguments."""
        return subprocess.run(self._prefix() + ["sh", "-c", script, "sh", *args],
                              stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=600)

    def backup(self, backup_script, *args):
        """Run backup.sh with these arguments; in a container the script is piped in."""
        if self.compose:
            with open(str(backup_script), "rb") as source:
                return subprocess.run(self._prefix() + ["sh", "-s", "--", *args], stdin=source,
                                      capture_output=True, text=True, timeout=3600)
        return subprocess.run(["sh", str(backup_script), *args], capture_output=True, text=True, timeout=3600)

    def archives(self, dest):
        """Archive names in the destination, newest first; only names the node accepts.

        A directory that does not exist answers with nothing, which is what a
        node that has never been backed up looks like.
        """
        done = self.shell('cd "$1" 2>/dev/null && ls -1 aerion-backup-*.tar.gz 2>/dev/null', dest)
        names = [line.strip().rsplit("/", 1)[-1] for line in done.stdout.splitlines()]
        return sorted((name for name in names if ARCHIVE_NAME.match(name)), key=archive_order, reverse=True)

    def size(self, dest, name):
        done = self.shell('wc -c < "$1"/"$2"', dest, name)
        try:
            return int(done.stdout.strip())
        except ValueError:
            return None

    def read_result(self, dest):
        """The scheduler's last result: a dict, or None when there is no file."""
        done = self.shell('cat "$1"/' + RESULT_FILE + ' 2>/dev/null', dest)
        if done.returncode != 0 or not done.stdout.strip():
            return None
        try:
            raw = json.loads(done.stdout)
        except ValueError:
            return {"unreadable": True}
        return raw if isinstance(raw, dict) else {"unreadable": True}

    def write_result(self, dest, payload):
        """Replace the result file atomically and privately where the data lives."""
        body = json.dumps(payload, ensure_ascii=False, sort_keys=True) + "\n"
        script = ('umask 077; d=$1; t="$d/.' + RESULT_FILE + '.$$"; '
                  'cat > "$t" && mv "$t" "$d/' + RESULT_FILE + '"')
        done = subprocess.run(self._prefix() + ["sh", "-c", script, "sh", dest],
                              input=body, capture_output=True, text=True, timeout=120)
        return done.returncode == 0
