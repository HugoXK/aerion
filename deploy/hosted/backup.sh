#!/bin/sh
# Back up, verify or restore a hosted node's data directory.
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
# The archive is a private file (mode 0600, and every member 0600) that appears
# under its final name only when it is complete. Each database is copied with
# SQLite's online backup, opened read-only, so the node keeps running, every
# copy is consistent on its own, and a file that vanished is an error rather
# than a new empty database. The control database is copied first and checked
# against the workspace files that follow: if a workspace was deleted in
# between, the archive could not be restored, so the attempt is discarded and
# retried, and the script fails rather than writing it.
#
# The last member is MANIFEST.sha256, the SHA-256 of every other member in
# `sha256sum -c` format, so `--verify` and `--restore` can tell that what they
# read is what was written. An archive written before the manifest existed
# still verifies its databases and says that the other files were not checked.
#
# A restore writes into a staging directory inside DATA_DIR, verifies every
# member and every database there, revokes every session and unused invite in
# the control database and every sync peer in the workspace databases — a
# restored node has no live credential — and only then moves the files into
# place. DATA_DIR carries `.aerion-restore-incomplete` from the first byte
# written until the last, and the service refuses to start on a directory that
# still has it.
#
# Model keys (<db-stem>.model.key) are credentials, not archive data. They are
# left out unless --with-model-keys is given; a restored node asks for the key
# again, or the owner rotates it.
#
# Python 3 standard library only; no tar, gzip or sqlite3 binary is needed.
set -eu
exec python3 - "$@" <<'PY'
import hashlib
import io
import os
import shutil
import sqlite3
import sys
import tarfile
import tempfile
import time
import urllib.parse
from pathlib import Path

os.umask(0o077)

SKIP = ("-wal", "-shm", "-journal", ".migration.lock")
KEY = ".model.key"
ATTEMPTS = 3
MANIFEST = "MANIFEST.sha256"
MANIFEST_HEADER = "# aerion-backup-manifest 1"
INCOMPLETE = ".aerion-restore-incomplete"
CHUNK = 1 << 20


def say(message):
    print(message, file=sys.stderr)


def fsync_dir(path):
    """Make a link or a rename durable. A directory that cannot be opened is left alone."""
    try:
        fd = os.open(str(path), os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass
    finally:
        os.close(fd)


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


def schema_objects(db):
    return int(db.execute("SELECT count(*) FROM sqlite_master").fetchone()[0])


def copy_database(source, target):
    """A consistent copy of one database, read from a connection that cannot create it.

    `mode=ro` is the point: a workspace file that disappeared between the
    directory walk and the copy raises, where a read-write connection would
    create an empty database in the live data directory and archive it. The
    copy is refused when it does not carry the source's schema.
    """
    source = Path(source)
    if not source.is_file() or source.stat().st_size == 0:
        raise sqlite3.OperationalError("not a database file: %s" % source)
    uri = "file:%s?mode=ro" % urllib.parse.quote(str(source))
    source_db = sqlite3.connect(uri, uri=True, timeout=30)
    try:
        target_db = sqlite3.connect(str(target))
        try:
            source_db.backup(target_db)
            expected = schema_objects(source_db)
        finally:
            target_db.close()
    finally:
        source_db.close()
    copied = sqlite3.connect(str(target))
    try:
        found = schema_objects(copied)
    finally:
        copied.close()
    if expected == 0 or found != expected:
        raise sqlite3.DatabaseError("the copy of %s carries %d schema objects, the source has %d"
                                    % (source, found, expected))


class HashingReader:
    """A file object that digests what is read from it."""

    def __init__(self, handle):
        self.handle = handle
        self.digest = hashlib.sha256()

    def read(self, size=-1):
        chunk = self.handle.read(size)
        self.digest.update(chunk)
        return chunk


def add_file(archive, arcname, path):
    stat = path.stat()
    info = tarfile.TarInfo(arcname)
    info.size = stat.st_size
    info.mtime = int(stat.st_mtime)
    info.mode = 0o600
    info.uid = info.gid = 0
    info.uname = info.gname = ""
    with open(str(path), "rb") as handle:
        reader = HashingReader(handle)
        archive.addfile(info, reader)
    return reader.digest.hexdigest()


def add_bytes(archive, arcname, payload):
    info = tarfile.TarInfo(arcname)
    info.size = len(payload)
    info.mtime = int(time.time())
    info.mode = 0o600
    info.uid = info.gid = 0
    info.uname = info.gname = ""
    archive.addfile(info, io.BytesIO(payload))


def live_workspaces(control):
    """The database file name of every workspace the control database still serves."""
    db = sqlite3.connect(str(control), timeout=30)
    try:
        rows = db.execute("SELECT path FROM workspaces WHERE deleted_at IS NULL").fetchall()
    finally:
        db.close()
    return {Path(row[0]).name for row in rows}


def publish(partial, final):
    """Give a finished file its name without ever replacing one that exists."""
    try:
        os.link(str(partial), str(final))
    except FileExistsError:
        raise
    except OSError:
        if final.exists():
            raise FileExistsError("a backup with this timestamp already exists in " + str(final.parent))
        os.rename(str(partial), str(final))
    partial.unlink()
    fsync_dir(final.parent)


def write_archive(data, dest, with_keys):
    """One attempt. Returns (archive path, missing workspaces, file count, database count)."""
    files = files_under(data, dest)
    ordered = sorted(files, key=lambda item: (not item[0].endswith(".control.db"), item[0]))
    for relative, _ in ordered:
        if relative == MANIFEST or "\n" in relative or "\r" in relative:
            raise ValueError("a file name the manifest cannot carry: %r" % relative)
    stem = "aerion-backup-" + time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
    target = dest / (stem + ".tar.gz")
    suffix = 0
    while target.exists():
        suffix += 1
        if suffix >= 100:
            raise FileExistsError("a backup with this timestamp already exists in " + str(dest))
        target = dest / ("%s-%d.tar.gz" % (stem, suffix))
    # The archive is written under a name that is not a backup, and gets its
    # name only when every byte is on disk: a process killed half way leaves
    # nothing an operator could mistake for a backup.
    partial = dest / (".%s.partial-%d" % (target.name, os.getpid()))
    handle = os.fdopen(os.open(str(partial), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb")
    names = set()
    control = None
    written = 0
    lines = [MANIFEST_HEADER]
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
                    digest = add_file(archive, relative, copy)
                    names.add(Path(relative).name)
                    if relative.endswith(".control.db"):
                        control = copy
                    else:
                        copy.unlink()
                else:
                    digest = add_file(archive, relative, path)
                lines.append("%s  %s" % (digest, relative))
                written += 1
            add_bytes(archive, MANIFEST, ("\n".join(lines) + "\n").encode("utf-8"))
            handle.flush()
            os.fsync(handle.fileno())
        missing = sorted(live_workspaces(control) - names) if control is not None else []
        if missing:
            # An archive that could not be restored never gets a name.
            partial.unlink()
            return target, missing, written, len(names)
        publish(partial, target)
    except BaseException:
        # A partial archive is worse than none: never leave one behind.
        try:
            partial.unlink()
        except FileNotFoundError:
            pass
        raise
    finally:
        shutil.rmtree(str(scratch), ignore_errors=True)
    return target, missing, written, len(names)


def backup(data, dest, with_keys):
    data = Path(data).resolve()
    dest = Path(dest).resolve()
    if not data.is_dir():
        return say("not a directory: %s" % data) or 1
    if (data / INCOMPLETE).exists():
        return say("%s is present: a restore into %s did not finish, so there is nothing to back up"
                   % (INCOMPLETE, data)) or 1
    dest.mkdir(parents=True, exist_ok=True)
    os.chmod(str(dest), 0o700)
    for attempt in range(1, ATTEMPTS + 1):
        try:
            target, missing, written, databases = write_archive(data, dest, with_keys)
        except (sqlite3.Error, OSError, ValueError) as error:
            say("attempt %d of %d failed: %s" % (attempt, ATTEMPTS, error))
            continue
        if not missing:
            print("wrote %s (%d files, %d databases, %d bytes)"
                  % (target.name, written, databases, target.stat().st_size))
            return 0
        say("attempt %d of %d: the node changed during the backup (no database for %s)"
            % (attempt, ATTEMPTS, ", ".join(missing)))
    say("no archive written: stop the node and run the backup again")
    return 1


def parse_manifest(text):
    """The manifest as {name: digest}. A line it cannot read is an error, never a guess."""
    listed = {}
    for line in text.splitlines():
        if not line or line.startswith("#"):
            continue
        parts = line.split("  ", 1)
        if len(parts) != 2 or len(parts[0]) != 64 or any(ch not in "0123456789abcdef" for ch in parts[0]):
            raise ValueError("a manifest line that cannot be read: %r" % line)
        if parts[1] in listed:
            raise ValueError("a name listed twice in the manifest: %r" % parts[1])
        listed[parts[1]] = parts[0]
    return listed


def read_manifest(archive, members):
    """The manifest of an archive, or None when it was written before manifests."""
    found = [member for member in members if member.name == MANIFEST]
    if not found:
        return None
    with archive.extractfile(found[0]) as source:
        text = source.read().decode("utf-8")
    if not text.startswith(MANIFEST_HEADER + "\n"):
        raise ValueError("a manifest without its format line")
    return parse_manifest(text)


def unsafe_members(members):
    return [member.name for member in members
            if not member.isfile() or member.name.startswith("/")
            or ".." in Path(member.name).parts or member.mode & 0o077]


def duplicate_names(members):
    names = [member.name for member in members]
    return sorted({name for name in names if names.count(name) > 1})


def copy_member(source, target):
    """Stream one member to a file, fsynced. Returns (digest, size)."""
    digest = hashlib.sha256()
    size = 0
    target.parent.mkdir(parents=True, exist_ok=True)
    with open(str(target), "wb") as out:
        while True:
            chunk = source.read(CHUNK)
            if not chunk:
                break
            digest.update(chunk)
            size += len(chunk)
            out.write(chunk)
        out.flush()
        os.fsync(out.fileno())
    os.chmod(str(target), 0o600)
    return digest.hexdigest(), size


def verify(archive_path):
    archive_path = Path(archive_path)
    try:
        archive = tarfile.open(str(archive_path), "r:gz")
    except (OSError, tarfile.TarError) as error:
        return say("cannot read %s: %s" % (archive_path, error)) or 1
    with archive:
        members = archive.getmembers()
        unsafe = unsafe_members(members)
        if unsafe:
            return say("unsafe or group/world-readable members: " + ", ".join(unsafe)) or 1
        duplicates = duplicate_names(members)
        if duplicates:
            return say("members listed more than once: " + ", ".join(duplicates)) or 1
        try:
            listed = read_manifest(archive, members)
        except (ValueError, UnicodeDecodeError) as error:
            return say("the manifest cannot be read: %s" % error) or 1
        # The databases are opened next to the archive when that is possible, so
        # a verify never depends on the size of /tmp.
        try:
            scratch = Path(tempfile.mkdtemp(prefix=".aerion-verify-", dir=str(archive_path.parent)))
        except OSError:
            scratch = Path(tempfile.mkdtemp(prefix="aerion-verify-"))
        failures = 0
        try:
            names = set()
            control = None
            matched = 0
            for member in members:
                if member.name == MANIFEST:
                    continue
                database = member.name.endswith(".db")
                target = scratch / member.name if database else None
                with archive.extractfile(member) as source:
                    if target is not None:
                        digest, size = copy_member(source, target)
                        names.add(Path(member.name).name)
                        if member.name.endswith(".control.db"):
                            control = target
                    elif listed is not None:
                        reader = HashingReader(source)
                        while reader.read(CHUNK):
                            pass
                        digest, size = reader.digest.hexdigest(), member.size
                    else:
                        continue
                if listed is not None:
                    if listed.get(member.name) != digest or member.size != size:
                        failures += 1
                        say("%s does not match the manifest" % member.name)
                    else:
                        matched += 1
                if target is not None:
                    db = sqlite3.connect(str(target))
                    try:
                        verdict = db.execute("PRAGMA integrity_check").fetchone()[0]
                        objects = schema_objects(db)
                    finally:
                        db.close()
                    print("%s integrity=%s objects=%d" % (member.name, verdict, objects))
                    failures += verdict != "ok" or objects == 0
            if listed is not None:
                extra = sorted(set(listed) - {member.name for member in members})
                if extra:
                    failures += 1
                    say("the manifest lists files the archive does not carry: " + ", ".join(extra))
            if control is not None:
                missing = sorted(live_workspaces(control) - names)
                if missing:
                    failures += 1
                    say("workspaces without a database: " + ", ".join(missing))
        finally:
            shutil.rmtree(str(scratch), ignore_errors=True)
    if listed is None:
        say("no manifest: the databases were checked, the other files were not")
    else:
        print("manifest: %d of %d files match" % (matched, len(listed)))
    print("verified %s: %d files, %d databases, %s"
          % (archive_path.name, len(members), len(names), "ok" if not failures else "FAILED"))
    return 1 if failures else 0


def revoke_credentials(directory, db_members):
    """A restored node has no live credential. Returns (sessions, invites, sync peers)."""
    stamp = time.strftime("%Y-%m-%dT%H:%M:%S+00:00", time.gmtime())
    sessions = invites = peers = 0
    for name in db_members:
        path = directory / name
        db = sqlite3.connect(str(path))
        try:
            tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            if name.endswith(".control.db"):
                if "sessions" in tables:
                    sessions += db.execute("UPDATE sessions SET revoked=? WHERE revoked IS NULL", (stamp,)).rowcount
                if "invites" in tables:
                    invites += db.execute("UPDATE invites SET revoked=? WHERE revoked IS NULL AND used IS NULL",
                                          (stamp,)).rowcount
            elif "sync_peers" in tables:
                peers += db.execute("UPDATE sync_peers SET revoked=1 WHERE revoked=0").rowcount
            db.commit()
        finally:
            db.close()
        for suffix in ("-wal", "-shm"):
            if Path(str(path) + suffix).exists():
                raise sqlite3.DatabaseError("%s did not close cleanly" % path)
    return sessions, invites, peers


def restore(archive_path, data):
    """Restore an archive into an empty directory, at the path the node recorded."""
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
        duplicates = duplicate_names(members)
        if duplicates:
            return say("members listed more than once: " + ", ".join(duplicates)) or 1
        try:
            listed = read_manifest(archive, members)
        except (ValueError, UnicodeDecodeError) as error:
            return say("the manifest cannot be read: %s" % error) or 1
        databases = {Path(member.name).name for member in members if member.name.endswith(".db")}
        db_members = sorted(member.name for member in members if member.name.endswith(".db"))
        # The control database stores the absolute path of every workspace, and
        # the service opens exactly that path. An archive restored anywhere else
        # would start a node that reads the old directory or adopts a second
        # copy of the first workspace, so it is refused before anything is
        # written rather than discovered later.
        control = [member.name for member in members if member.name.endswith(".control.db")]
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
        created = not data.exists()
        staging = None
        moved = 0
        try:
            data.mkdir(parents=True, exist_ok=True)
            os.chmod(str(data), 0o700)
            (data / INCOMPLETE).write_text("", encoding="utf-8")
            # Staging is inside the destination, not beside it: the destination
            # is often a mount point, and its parent may be read-only.
            staging = Path(tempfile.mkdtemp(prefix=".aerion-restore-", dir=str(data)))
            for member in members:
                if member.name == MANIFEST:
                    continue
                with archive.extractfile(member) as source:
                    digest, size = copy_member(source, staging / member.name)
                if listed is not None and (listed.get(member.name) != digest or member.size != size):
                    raise ValueError("%s does not match the manifest" % member.name)
            if listed is not None:
                extra = sorted(set(listed) - {member.name for member in members})
                if extra:
                    raise ValueError("the manifest lists files the archive does not carry: " + ", ".join(extra))
            for name in db_members:
                db = sqlite3.connect(str(staging / name))
                try:
                    verdict = db.execute("PRAGMA integrity_check").fetchone()[0]
                    objects = schema_objects(db)
                finally:
                    db.close()
                if verdict != "ok" or objects == 0:
                    raise sqlite3.DatabaseError("%s is not a usable database (%s, %d objects)" % (name, verdict, objects))
            if control:
                missing = sorted(live_workspaces(staging / control[0]) - databases)
                if missing:
                    raise ValueError("workspaces without a database: " + ", ".join(missing))
            sessions, invites, peers = revoke_credentials(staging, db_members)
            for root, dirs, files in os.walk(str(staging)):
                fsync_dir(root)
            for entry in sorted(staging.iterdir()):
                os.rename(str(entry), str(data / entry.name))
                moved += 1
            staging.rmdir()
            staging = None
            (data / INCOMPLETE).unlink()
            fsync_dir(data)
        except BaseException as error:
            if staging is not None:
                shutil.rmtree(str(staging), ignore_errors=True)
            if moved == 0:
                try:
                    (data / INCOMPLETE).unlink()
                except FileNotFoundError:
                    pass
                if created:
                    try:
                        data.rmdir()
                    except OSError:
                        pass
            if isinstance(error, (OSError, ValueError, sqlite3.Error, tarfile.TarError)):
                if moved:
                    say("restore failed after %d entries were moved: %s" % (moved, error))
                    say("%s stays marked incomplete and the node will refuse to start on it; clear it and restore again"
                        % data)
                else:
                    say("restore failed, nothing was written: %s" % error)
                return 1
            raise
    print("restored %s into %s (%d files; revoked %d sessions, %d unused invites, %d sync peers); "
          "start the node with the same --db path"
          % (archive_path.name, data, len(members) - (1 if listed is not None else 0), sessions, invites, peers))
    return 0


def rebuild(archive_path, target, change=None, repeat=None, drop_manifest=False):
    """A copy of an archive with one member changed, repeated or dropped. For the self-test."""
    with tarfile.open(str(archive_path), "r:gz") as source, \
            tarfile.open(str(target), "w:gz") as out:
        for member in source.getmembers():
            if drop_manifest and member.name == MANIFEST:
                continue
            payload = source.extractfile(member).read()
            if change is not None and member.name == change[0]:
                payload = change[1]
            info = tarfile.TarInfo(member.name)
            info.size = len(payload)
            info.mode = 0o600
            info.mtime = member.mtime
            out.addfile(info, io.BytesIO(payload))
            if repeat is not None and member.name == repeat:
                out.addfile(info, io.BytesIO(payload))


def self_test():
    with tempfile.TemporaryDirectory() as root:
        root = Path(root)
        data = root / "data"
        (data / "workspaces").mkdir(parents=True)
        (data / "exports").mkdir()
        control = sqlite3.connect(str(data / "workspace.db.control.db"))
        control.execute("PRAGMA journal_mode=WAL")
        control.execute("CREATE TABLE workspaces(id TEXT PRIMARY KEY, path TEXT NOT NULL, deleted_at TEXT)")
        control.execute("CREATE TABLE sessions(id TEXT PRIMARY KEY, revoked TEXT)")
        control.execute("CREATE TABLE invites(id TEXT PRIMARY KEY, used TEXT, revoked TEXT)")
        control.executemany("INSERT INTO workspaces VALUES(?,?,?)", [
            ("ws_a", str(data / "workspace.db"), None),
            ("ws_b", str(data / "workspaces" / "ws_b.db"), None),
            ("ws_c", str(data / "workspaces" / "ws_c.db"), "2026-01-01T00:00:00+00:00"),
        ])
        control.executemany("INSERT INTO sessions VALUES(?,?)", [
            ("ses_live", None), ("ses_revoked", "2026-01-01T00:00:00+00:00")])
        control.executemany("INSERT INTO invites VALUES(?,?,?)", [
            ("inv_open", None, None), ("inv_used", "2026-01-01T00:00:00+00:00", None),
            ("inv_revoked", None, "2026-01-01T00:00:00+00:00")])
        control.commit()
        control.close()
        for name in ("workspace.db", "workspaces/ws_b.db"):
            db = sqlite3.connect(str(data / name))
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("CREATE TABLE flights(id INTEGER PRIMARY KEY, note TEXT)")
            db.execute("INSERT INTO flights(note) VALUES(?)", ("备份演练",))
            db.execute("CREATE TABLE sync_peers(id TEXT PRIMARY KEY, revoked INTEGER NOT NULL DEFAULT 0)")
            db.executemany("INSERT INTO sync_peers(id,revoked) VALUES(?,?)", [("peer_live", 0), ("peer_revoked", 1)])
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
        assert names[-1] == MANIFEST, "the manifest is the last member"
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

        # A source that vanished is an error, and it is never created again.
        vanished = data / "workspaces" / "gone.db"
        try:
            copy_database(vanished, root / "copy.db")
            raise AssertionError("a vanished source was copied")
        except sqlite3.Error:
            pass
        assert not vanished.exists(), "a read-only connection never creates the source"
        assert not (root / "copy.db").exists()
        # An empty file is not a database, and neither is a copy without a schema.
        empty = root / "empty.db"
        empty.write_bytes(b"")
        try:
            copy_database(empty, root / "empty-copy.db")
            raise AssertionError("an empty file was copied")
        except sqlite3.Error:
            pass

        # A workspace the control database still serves but whose file is gone
        # cannot be restored: the attempt is discarded and nothing is written.
        (data / "workspaces" / "ws_b.db").unlink()
        assert backup(data, dest, False) == 1
        assert len(list(dest.iterdir())) == 2, "a refused backup leaves no archive"

        # The manifest is what makes a changed file, a repeated member and a
        # missing member visible; the databases alone would pass all three.
        tampered = root / "tampered.tar.gz"
        rebuild(first, tampered, change=("exports/workspace-ws_c-20260101T000000000000Z.private.json", b"{ }"))
        assert verify(tampered) == 1, "a changed file fails verification"
        repeated = root / "repeated.tar.gz"
        rebuild(first, repeated, repeat="exports/workspace-ws_c-20260101T000000000000Z.private.json")
        assert verify(repeated) == 1, "a repeated member fails verification"
        # An archive from before manifests still verifies its databases.
        older = root / "older.tar.gz"
        rebuild(first, older, drop_manifest=True)
        assert verify(older) == 0

        # A restore goes to the path the node recorded, into an empty directory.
        moved = root / "moved"
        data.rename(moved)
        assert restore(first, data) == 0
        assert (data / "workspaces" / "ws_b.db").is_file()
        assert (data / "workspace.db.control.db").stat().st_mode & 0o777 == 0o600
        assert not (data / INCOMPLETE).exists(), "a finished restore leaves no marker"
        assert not any(name.startswith(".aerion-restore-") for name in os.listdir(str(data)))
        # A restored node has no live credential.
        db = sqlite3.connect(str(data / "workspace.db.control.db"))
        assert db.execute("SELECT id FROM sessions WHERE revoked IS NULL").fetchall() == []
        assert db.execute("SELECT id FROM invites WHERE revoked IS NULL AND used IS NULL").fetchall() == []
        assert db.execute("SELECT id FROM invites WHERE used IS NOT NULL").fetchall() == [("inv_used",)]
        db.close()
        for name in ("workspace.db", "workspaces/ws_b.db"):
            db = sqlite3.connect(str(data / name))
            assert db.execute("SELECT id FROM sync_peers WHERE revoked=0").fetchall() == []
            assert db.execute("SELECT note FROM flights").fetchall() == [("备份演练",)]
            db.close()
        assert restore(first, data) == 1, "a directory that is not empty is refused"
        assert restore(first, root / "elsewhere") == 1, "a different path is refused"
        assert not (root / "elsewhere").exists(), "a refused restore writes nothing"

        # A restore that fails verification writes nothing, wherever it fails.
        data.rename(root / "moved-again")
        assert restore(tampered, data) == 1
        assert not data.exists(), "a failed restore leaves no directory"
        assert not any(name.startswith(".aerion-restore-") for name in os.listdir(str(root)))
        # An archive without a manifest restores as well.
        assert restore(older, data) == 0
        assert (data / "workspaces" / "ws_b.db").is_file()

        # A directory an unfinished restore left behind is not served and not backed up.
        (moved / INCOMPLETE).write_text("", encoding="utf-8")
        assert backup(moved, dest, False) == 1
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
