#!/bin/sh
# Back up or verify a hosted node's data directory.
#
#   backup.sh DATA_DIR DEST_DIR [--with-model-keys]
#   backup.sh --verify ARCHIVE
#   backup.sh --restore ARCHIVE DATA_DIR
#   backup.sh --self-test
#
# DATA_DIR is the directory that holds the node's databases: the adopted first
# workspace, the control database beside it, one file per further workspace,
# exports and model keys. With Compose it is the volume, reached from inside
# the container:
#
#   docker compose -f deploy/hosted/docker-compose.yml exec -T aerion \
#     sh -s -- /data /data/backup < deploy/hosted/backup.sh
#
# The archive is a private file (mode 0600, and every member 0600). Each
# database is copied with SQLite's online backup, so the node keeps running and
# every copy is consistent on its own. The control database is copied first and
# checked against the workspace files that follow: if a workspace was deleted
# in between, the archive could not be restored, so the attempt is discarded
# and retried, and the script fails rather than writing it.
#
# Model keys (<db-stem>.model.key) are credentials, not archive data. They are
# left out unless --with-model-keys is given; a restored node asks for the key
# again, or the owner rotates it.
#
# Python 3 standard library only; no tar, gzip or sqlite3 binary is needed.
set -eu
exec python3 - "$@" <<'PY'
import os
import shutil
import sqlite3
import sys
import tarfile
import tempfile
import time
from pathlib import Path

os.umask(0o077)

SKIP = ("-wal", "-shm", "-journal", ".migration.lock")
KEY = ".model.key"
ATTEMPTS = 3


def say(message):
    print(message, file=sys.stderr)


def files_under(data, dest):
    """Every file under data as (relative path, path), in a stable order."""
    found = []
    for root, dirs, names in os.walk(str(data)):
        here = Path(root)
        if here == dest or dest in here.parents:
            dirs[:] = []
            continue
        dirs.sort()
        for name in sorted(names):
            if name.endswith(SKIP) or ".tmp-" in name:
                continue
            path = here / name
            if path.is_file():
                found.append((path.relative_to(data).as_posix(), path))
    return found


def copy_database(source, target):
    source_db = sqlite3.connect(str(source), timeout=30)
    try:
        target_db = sqlite3.connect(str(target))
        try:
            source_db.backup(target_db)
        finally:
            target_db.close()
    finally:
        source_db.close()


def add_file(archive, arcname, path):
    stat = path.stat()
    info = tarfile.TarInfo(arcname)
    info.size = stat.st_size
    info.mtime = int(stat.st_mtime)
    info.mode = 0o600
    info.uid = info.gid = 0
    info.uname = info.gname = ""
    with open(str(path), "rb") as handle:
        archive.addfile(info, handle)


def live_workspaces(control):
    """The database file name of every workspace the control database still serves."""
    db = sqlite3.connect(str(control), timeout=30)
    try:
        rows = db.execute("SELECT path FROM workspaces WHERE deleted_at IS NULL").fetchall()
    finally:
        db.close()
    return {Path(row[0]).name for row in rows}


def open_private(directory, stem):
    """A new archive file nobody else can read; never overwrite an existing one."""
    for suffix in range(0, 100):
        name = "%s.tar.gz" % stem if suffix == 0 else "%s-%d.tar.gz" % (stem, suffix)
        try:
            return Path(directory) / name, os.fdopen(
                os.open(str(Path(directory) / name), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb")
        except FileExistsError:
            continue
    raise FileExistsError("a backup with this timestamp already exists in " + str(directory))


def write_archive(data, dest, with_keys):
    """One attempt. Returns (archive path, missing workspaces, file count, database count)."""
    files = files_under(data, dest)
    ordered = sorted(files, key=lambda item: (not item[0].endswith(".control.db"), item[0]))
    stem = "aerion-backup-" + time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
    target, handle = open_private(dest, stem)
    names = set()
    control = None
    written = 0
    # The scratch copy of a database lives beside the archive, not in /tmp: a
    # container's /tmp is a small tmpfs and a workspace can be larger than it.
    scratch = Path(tempfile.mkdtemp(prefix=".aerion-backup-", dir=str(dest)))
    try:
        with handle, tarfile.open(fileobj=handle, mode="w:gz") as archive:
            for relative, path in ordered:
                if relative.endswith(KEY) and not with_keys:
                    continue
                if relative.endswith(".db"):
                    copy = scratch / Path(relative).name
                    copy_database(path, copy)
                    os.chmod(str(copy), 0o600)
                    add_file(archive, relative, copy)
                    names.add(Path(relative).name)
                    if relative.endswith(".control.db"):
                        control = copy
                    else:
                        copy.unlink()
                else:
                    add_file(archive, relative, path)
                written += 1
        missing = sorted(live_workspaces(control) - names) if control is not None else []
    except BaseException:
        # A partial archive is worse than none: never leave one behind.
        target.unlink()
        raise
    finally:
        shutil.rmtree(str(scratch), ignore_errors=True)
    return target, missing, written, len(names)


def backup(data, dest, with_keys):
    data = Path(data).resolve()
    dest = Path(dest).resolve()
    if not data.is_dir():
        return say("not a directory: %s" % data) or 1
    dest.mkdir(parents=True, exist_ok=True)
    os.chmod(str(dest), 0o700)
    for attempt in range(1, ATTEMPTS + 1):
        try:
            target, missing, written, databases = write_archive(data, dest, with_keys)
        except sqlite3.Error as error:
            say("attempt %d of %d failed: %s" % (attempt, ATTEMPTS, error))
            continue
        if not missing:
            print("wrote %s (%d files, %d databases, %d bytes)"
                  % (target.name, written, databases, target.stat().st_size))
            return 0
        target.unlink()
        say("attempt %d of %d: the node changed during the backup (no database for %s)"
            % (attempt, ATTEMPTS, ", ".join(missing)))
    say("no archive written: stop the node and run the backup again")
    return 1


def verify(archive_path):
    archive_path = Path(archive_path)
    try:
        archive = tarfile.open(str(archive_path), "r:gz")
    except (OSError, tarfile.TarError) as error:
        return say("cannot read %s: %s" % (archive_path, error)) or 1
    with archive:
        members = archive.getmembers()
        unsafe = [member.name for member in members
                  if not member.isfile() or member.name.startswith("/")
                  or ".." in Path(member.name).parts or member.mode & 0o077]
        if unsafe:
            return say("unsafe or group/world-readable members: " + ", ".join(unsafe)) or 1
        # The databases are opened next to the archive when that is possible, so
        # a verify never depends on the size of /tmp.
        try:
            scratch = Path(tempfile.mkdtemp(prefix=".aerion-verify-", dir=str(archive_path.parent)))
        except OSError:
            scratch = Path(tempfile.mkdtemp(prefix="aerion-verify-"))
        try:
            names = set()
            control = None
            failures = 0
            for member in members:
                if not member.name.endswith(".db"):
                    continue
                target = scratch / member.name
                target.parent.mkdir(parents=True, exist_ok=True)
                with archive.extractfile(member) as source, open(str(target), "wb") as out:
                    shutil.copyfileobj(source, out)
                names.add(Path(member.name).name)
                if member.name.endswith(".control.db"):
                    control = target
                db = sqlite3.connect(str(target))
                try:
                    verdict = db.execute("PRAGMA integrity_check").fetchone()[0]
                    objects = db.execute("SELECT count(*) FROM sqlite_master").fetchone()[0]
                finally:
                    db.close()
                print("%s integrity=%s objects=%d" % (member.name, verdict, objects))
                failures += verdict != "ok"
            if control is not None:
                missing = sorted(live_workspaces(control) - names)
                if missing:
                    failures += 1
                    say("workspaces without a database: " + ", ".join(missing))
        finally:
            shutil.rmtree(str(scratch), ignore_errors=True)
    print("verified %s: %d files, %d databases, %s"
          % (archive_path.name, len(members), len(names), "ok" if not failures else "FAILED"))
    return 1 if failures else 0


def restore(archive_path, data):
    """Extract an archive into an empty directory, at the path the node recorded."""
    archive_path = Path(archive_path)
    data = Path(data).resolve()
    if data.exists() and (not data.is_dir() or any(data.iterdir())):
        return say("not an empty directory: %s" % data) or 1
    try:
        archive = tarfile.open(str(archive_path), "r:gz")
    except (OSError, tarfile.TarError) as error:
        return say("cannot read %s: %s" % (archive_path, error)) or 1
    with archive:
        members = archive.getmembers()
        unsafe = [member.name for member in members
                  if not member.isfile() or member.name.startswith("/")
                  or ".." in Path(member.name).parts]
        if unsafe:
            return say("unsafe members: " + ", ".join(unsafe)) or 1
        # The control database stores the absolute path of every workspace, and
        # the service opens exactly that path. An archive restored anywhere else
        # would start a node that reads the old directory or adopts a second
        # copy of the first workspace, so it is refused before anything is
        # written rather than discovered later.
        control = [member.name for member in members if member.name.endswith(".control.db")]
        databases = {Path(member.name).name for member in members if member.name.endswith(".db")}
        if control:
            scratch = Path(tempfile.mkdtemp(prefix="aerion-restore-"))
            try:
                probe = scratch / "control.db"
                with archive.extractfile(control[0]) as source, open(str(probe), "wb") as out:
                    shutil.copyfileobj(source, out)
                db = sqlite3.connect(str(probe))
                try:
                    rows = db.execute("SELECT path FROM workspaces WHERE deleted_at IS NULL").fetchall()
                finally:
                    db.close()
            finally:
                shutil.rmtree(str(scratch), ignore_errors=True)
            elsewhere = sorted({row[0] for row in rows
                                if data != Path(row[0]).resolve().parent
                                and data not in Path(row[0]).resolve().parents})
            absent = sorted({row[0] for row in rows if Path(row[0]).name not in databases})
            if elsewhere or absent:
                say("this archive cannot be served from %s:" % data)
                for path in elsewhere:
                    say("  the node recorded %s; restore to that directory, or start the node with --db there" % path)
                for path in absent:
                    say("  no database for %s in the archive" % path)
                return 1
        data.mkdir(parents=True, exist_ok=True)
        os.chmod(str(data), 0o700)
        for member in members:
            target = data / member.name
            target.parent.mkdir(parents=True, exist_ok=True)
            with archive.extractfile(member) as source, open(str(target), "wb") as out:
                shutil.copyfileobj(source, out)
            os.chmod(str(target), 0o600)
    print("restored %s into %s (%d files); start the node with the same --db path"
          % (archive_path.name, data, len(members)))
    return 0


def self_test():
    with tempfile.TemporaryDirectory() as root:
        root = Path(root)
        data = root / "data"
        (data / "workspaces").mkdir(parents=True)
        (data / "exports").mkdir()
        control = sqlite3.connect(str(data / "workspace.db.control.db"))
        control.execute("PRAGMA journal_mode=WAL")
        control.execute("CREATE TABLE workspaces(id TEXT PRIMARY KEY, path TEXT NOT NULL, deleted_at TEXT)")
        control.executemany("INSERT INTO workspaces VALUES(?,?,?)", [
            ("ws_a", str(data / "workspace.db"), None),
            ("ws_b", str(data / "workspaces" / "ws_b.db"), None),
            ("ws_c", str(data / "workspaces" / "ws_c.db"), "2026-01-01T00:00:00+00:00"),
        ])
        control.commit()
        control.close()
        for name in ("workspace.db", "workspaces/ws_b.db"):
            db = sqlite3.connect(str(data / name))
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("CREATE TABLE flights(id INTEGER PRIMARY KEY, note TEXT)")
            db.execute("INSERT INTO flights(note) VALUES(?)", ("备份演练",))
            db.commit()
            db.close()
        (data / "workspace.model.key").write_text("not-a-real-key-0123456789", encoding="utf-8")
        (data / "exports" / "workspace-ws_c-20260101T000000000000Z.private.json").write_text("{}", encoding="utf-8")
        dest = root / "backups"

        assert backup(data, dest, False) == 0
        first = next(dest.iterdir())
        assert (first.stat().st_mode & 0o777) == 0o600, "the archive is private"
        with tarfile.open(str(first), "r:gz") as archive:
            names = [member.name for member in archive.getmembers()]
        assert names[0] == "workspace.db.control.db", "the control database is copied first"
        assert "workspace.model.key" not in names, "a model key is not archive data"
        assert not any(name.endswith(("-wal", "-shm")) for name in names), "no journal files"
        assert "exports/workspace-ws_c-20260101T000000000000Z.private.json" in names
        assert verify(first) == 0

        restored = root / "restored"
        with tarfile.open(str(first), "r:gz") as archive:
            for member in archive.getmembers():
                target = restored / member.name
                target.parent.mkdir(parents=True, exist_ok=True)
                with archive.extractfile(member) as source, open(str(target), "wb") as out:
                    shutil.copyfileobj(source, out)
        db = sqlite3.connect(str(restored / "workspaces" / "ws_b.db"))
        assert db.execute("SELECT note FROM flights").fetchall() == [("备份演练",)]
        db.close()

        assert backup(data, dest, True) == 0
        with tarfile.open(str(next(p for p in dest.iterdir() if p != first)), "r:gz") as archive:
            assert "workspace.model.key" in [member.name for member in archive.getmembers()]

        # A workspace the control database still serves but whose file is gone
        # cannot be restored: the attempt is discarded and nothing is written.
        (data / "workspaces" / "ws_b.db").unlink()
        assert backup(data, dest, False) == 1
        assert len(list(dest.iterdir())) == 2, "a refused backup leaves no archive"

        # A restore goes to the path the node recorded, into an empty directory.
        moved = root / "moved"
        data.rename(moved)
        assert restore(first, data) == 0
        assert (data / "workspaces" / "ws_b.db").is_file()
        assert (data / "workspace.db.control.db").stat().st_mode & 0o777 == 0o600
        assert restore(first, data) == 1, "a directory that is not empty is refused"
        assert restore(first, root / "elsewhere") == 1, "a different path is refused"
        assert not (root / "elsewhere").exists(), "a refused restore writes nothing"
    print("backup.sh self-test: PASS")
    return 0


def main(argv):
    if argv[:1] == ["--self-test"]:
        try:
            return self_test()
        except Exception as error:  # a failed self-test is a failed command
            say("backup.sh self-test: FAILED (%s: %s)" % (type(error).__name__, error))
            return 1
    if argv[:1] == ["--verify"]:
        if len(argv) != 2:
            return say("usage: backup.sh --verify ARCHIVE") or 2
        return verify(argv[1])
    if argv[:1] == ["--restore"]:
        if len(argv) != 3:
            return say("usage: backup.sh --restore ARCHIVE DATA_DIR") or 2
        return restore(argv[1], argv[2])
    if len(argv) not in (2, 3) or (len(argv) == 3 and argv[2] != "--with-model-keys"):
        say("usage: backup.sh DATA_DIR DEST_DIR [--with-model-keys]")
        say("       backup.sh --verify ARCHIVE")
        say("       backup.sh --restore ARCHIVE DATA_DIR")
        say("       backup.sh --self-test")
        return 2
    return backup(argv[0], argv[1], len(argv) == 3)


sys.exit(main(sys.argv[1:]))
PY
