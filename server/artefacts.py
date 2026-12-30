"""Tenant-scoped artefact bytes store for the node.

The archive keeps artefact metadata only (``schema/archive.json``); this module
stores the bytes under a per-tenant prefix outside the archive and records the
small amount of metadata needed to serve them: an opaque id, validated content
type, byte count, SHA-256, retention and expiry. No path or content is ever
returned by an operator route, and there is no public URL.

Python standard library only. Author: HugoXK.
"""

import datetime as dt
import hashlib
import json
import os
import re
import shutil
import tempfile
import threading
import time
import uuid
import zipfile
from pathlib import Path

from schema_data import SCHEMA

ARTEFACT_ID = re.compile(r"^art_[a-f0-9]{32}$")
SHA256 = re.compile(r"^[0-9a-f]{64}$")
TENANT = re.compile(r"^(?:ws_[a-f0-9]{32}|local)$")
ARTIFACT = SCHEMA["artifact"]
MAX_BYTES = int(ARTIFACT["fields"]["bytes"]["max"])
# The product cap for a new upload (Owner decision on issue #116, 2026-12-19
# 06:34Z): 25 MB per file, decimal like the schema ceiling above. The schema
# bound stays the ceiling for a record, so an upload made before the decision
# is still listed, read and downloaded.
PRODUCT_MAX_BYTES = 25_000_000
KINDS = tuple(ARTIFACT["fields"]["kind"]["values"])
HOSTED_RETENTIONS = ("session", "workspace")
ACTIVE_TYPES = frozenset((
    "text/html", "application/xhtml+xml", "image/svg+xml",
    "text/javascript", "application/javascript", "application/x-javascript",
    "application/ecmascript", "text/ecmascript",
))
KIND_TYPES = {
    "image": ("image/",),
    "barcode": ("image/", "text/plain"),
    "pdf": ("application/pdf",),
    "text": ("text/",),
    "audio": ("audio/",),
    "email": ("message/rfc822", "text/plain"),
    "file": None,
}
TYPE_PATTERN = re.compile(r"^[a-z0-9][a-z0-9!#$&^_.+-]{0,62}/[a-z0-9][a-z0-9!#$&^_.+-]{0,62}$")

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS uploads(
  id TEXT PRIMARY KEY,
  tenant TEXT NOT NULL,
  kind TEXT NOT NULL,
  content_type TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  retention TEXT NOT NULL,
  created REAL NOT NULL,
  expires REAL
);
CREATE INDEX IF NOT EXISTS uploads_tenant ON uploads(tenant, created);
"""


class ArtefactError(Exception):
    def __init__(self, message, status=400, code="invalid_upload"):
        super().__init__(message)
        self.status = status
        self.code = code


def _stamp(epoch):
    return dt.datetime.fromtimestamp(float(epoch), dt.timezone.utc).isoformat()


def validate_tenant(tenant):
    if not isinstance(tenant, str) or not TENANT.match(tenant):
        raise ArtefactError("Invalid tenant", 404, "not_found")
    return tenant


def validate_content_type(content_type, kind):
    """Return the base media type, or refuse a kind/type pair that is not safe.

    The artefact schema's kind list is the source of truth for kinds and its
    byte bound is the source of truth for size. This function adds the
    content-type guard: a well-formed media type matching the kind, and never
    active web content that could execute if a browser ever opened it.
    """
    if not isinstance(kind, str) or kind not in KINDS:
        raise ArtefactError("Unknown artefact kind", 400, "invalid_kind")
    if kind == "link":
        raise ArtefactError("A link artefact has no bytes to upload", 400, "kind_not_uploadable")
    if not isinstance(content_type, str) or not content_type.strip():
        raise ArtefactError("Content-Type is required", 400, "content_type_required")
    base = content_type.split(";", 1)[0].strip().lower()
    if not TYPE_PATTERN.match(base):
        raise ArtefactError("Invalid Content-Type", 400, "invalid_content_type")
    if base in ACTIVE_TYPES:
        raise ArtefactError("Active content is not accepted", 400, "content_type_not_allowed")
    allowed = KIND_TYPES.get(kind)
    if allowed is None:
        return base
    for prefix in allowed:
        if (prefix.endswith("/") and base.startswith(prefix)) or base == prefix:
            return base
    raise ArtefactError("Content-Type does not match artefact kind", 400, "content_type_mismatch")


def validate_retention(retention, session_expires=None):
    if retention not in HOSTED_RETENTIONS:
        if retention == "device":
            raise ArtefactError("Device retention bytes stay on the device", 400, "device_retention_is_local")
        raise ArtefactError("Unknown retention", 400, "invalid_retention")
    if retention == "session" and session_expires is None:
        raise ArtefactError("Session retention needs an active session", 400, "session_retention_unavailable")
    return retention


def purge_tenant(root, tenant):
    """Remove one tenant's prefix; used when a workspace is deleted."""
    if root is None:
        return
    validate_tenant(tenant)
    base = Path(root)
    target = base / tenant
    try:
        if target.is_symlink():
            target.unlink()
        elif target.is_dir():
            shutil.rmtree(str(target))
    except OSError:
        pass


class ArtefactStore:
    """Byte store plus upload metadata for one workspace database."""

    def __init__(self, db, root=None, clock=None):
        self.db = db
        self.clock = clock or time.time
        self.lock = threading.RLock()
        if root is None:
            self.root = Path(tempfile.mkdtemp(prefix="aerion-artefacts-"))
            self.ephemeral = True
        else:
            self.root = Path(root)
            self.ephemeral = False
        self.db.executescript(SCHEMA_SQL)

    def close(self):
        if self.ephemeral:
            shutil.rmtree(str(self.root), ignore_errors=True)

    def _prefix(self, tenant, create=False):
        validate_tenant(tenant)
        prefix = self.root / tenant
        if create:
            self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
            try:
                os.chmod(str(self.root), 0o700)
            except OSError:
                pass
            prefix.mkdir(mode=0o700, parents=True, exist_ok=True)
            try:
                os.chmod(str(prefix), 0o700)
            except OSError:
                pass
        return prefix

    def _view(self, row):
        artifact = {
            "id": row["id"],
            "kind": row["kind"],
            "receivedAt": _stamp(row["created"]),
            "contentSha256": row["sha256"],
            "bytes": int(row["bytes"]),
            "retention": row["retention"],
        }
        return {
            "artifact": artifact,
            "contentType": row["content_type"],
            "expiresAt": None if row["expires"] is None else _stamp(row["expires"]),
        }

    def _expired(self, row):
        return row["expires"] is not None and float(row["expires"]) <= float(self.clock())

    def _drop(self, row, *, explicit=False):
        path = self.root / row["tenant"] / row["id"]
        try:
            path.unlink()
        except FileNotFoundError:
            pass
        except OSError as exc:
            # Keep the locator for a retry when a user-requested deletion fails.
            if explicit:
                raise ArtefactError("File deletion failed", 503, "delete_failed") from exc
        self.db.execute("DELETE FROM uploads WHERE id=? AND tenant=?", (row["id"], row["tenant"]))

    def _live(self, tenant, ident):
        validate_tenant(tenant)
        if not isinstance(ident, str) or not ARTEFACT_ID.match(ident):
            return None
        row = self.db.execute("SELECT * FROM uploads WHERE id=? AND tenant=?", (ident, tenant)).fetchone()
        if row is None:
            return None
        if self._expired(row):
            with self.lock:
                self._drop(row)
            return None
        return row

    def create(self, tenant, *, kind, content_type, source, length, retention, session_expires=None):
        validate_tenant(tenant)
        if isinstance(length, bool) or not isinstance(length, int) or length < 0:
            raise ArtefactError("Invalid upload length", 400, "invalid_length")
        if length > min(MAX_BYTES, PRODUCT_MAX_BYTES):
            raise ArtefactError("Upload exceeds the product attachment cap", 413, "too_large")
        content_type = validate_content_type(content_type, kind)
        validate_retention(retention, session_expires)
        ident = "art_" + uuid.uuid4().hex
        now = float(self.clock())
        expires = float(session_expires) if retention == "session" else None
        prefix = self._prefix(tenant, create=True)
        temp = prefix / (".tmp-" + ident)
        target = prefix / ident
        digest = hashlib.sha256()
        total = 0
        try:
            fd = os.open(str(temp), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "wb") as out:
                while total < length:
                    chunk = source.read(min(65536, length - total))
                    if not chunk:
                        raise ArtefactError("Upload is shorter than Content-Length", 400, "incomplete_upload")
                    out.write(chunk)
                    digest.update(chunk)
                    total += len(chunk)
            os.chmod(str(temp), 0o600)
            os.replace(str(temp), str(target))
        except Exception:
            try:
                temp.unlink()
            except OSError:
                pass
            raise
        try:
            with self.lock:
                self.db.execute(
                    "INSERT INTO uploads(id,tenant,kind,content_type,bytes,sha256,retention,created,expires) "
                    "VALUES(?,?,?,?,?,?,?,?,?)",
                    (ident, tenant, kind, content_type, length, digest.hexdigest(), retention, now, expires))
                row = self.db.execute("SELECT * FROM uploads WHERE id=? AND tenant=?", (ident, tenant)).fetchone()
        except Exception:
            try:
                target.unlink()
            except OSError:
                pass
            raise
        return self._view(row)

    def retained(self, tenant):
        """Every live upload row with its id, as the export sees it.

        The same rule as ``list`` drops expired rows first, so an export never
        carries a record the workspace no longer retains. Unlike ``content``, a
        file that is missing on disk is not dropped here: the caller decides
        what a missing file means and must not have that decision made for it
        by a lookup that mutates the table.
        """
        validate_tenant(tenant)
        with self.lock:
            expired = self.db.execute(
                "SELECT * FROM uploads WHERE tenant=? AND expires IS NOT NULL AND expires<=?",
                (tenant, float(self.clock()))).fetchall()
            for row in expired:
                self._drop(row)
            return self.db.execute(
                "SELECT * FROM uploads WHERE tenant=? ORDER BY created,id", (tenant,)).fetchall()

    def stored(self, row):
        """The path of one stored file, and whether its bytes are on disk."""
        path = self.root / row["tenant"] / row["id"]
        return path, path.is_file()

    def import_file(self, tenant, ident, *, kind, content_type, source, length, sha256, retention,
                    created, session_expires=None):
        """Store one file under the id the archive already names.

        A restore puts an exported workspace back with the records it had, so
        the id cannot be a new one. Every bound of a new upload still applies:
        the schema ceiling, the product cap, the kind and type pair, and the
        retention rules. The bytes are hashed while they stream; they do not
        hash to ``sha256`` when the last byte lands, the file is removed and no
        row is written.
        """
        validate_tenant(tenant)
        if not isinstance(ident, str) or not ARTEFACT_ID.match(ident):
            raise ArtefactError("Invalid upload id", 400, "invalid_id")
        if isinstance(length, bool) or not isinstance(length, int) or length < 0:
            raise ArtefactError("Invalid upload length", 400, "invalid_length")
        if length > min(MAX_BYTES, PRODUCT_MAX_BYTES):
            raise ArtefactError("Upload exceeds the product attachment cap", 413, "too_large")
        content_type = validate_content_type(content_type, kind)
        validate_retention(retention, session_expires)
        if not isinstance(sha256, str) or not SHA256.match(sha256):
            raise ArtefactError("Invalid digest", 400, "invalid_digest")
        if isinstance(created, bool) or not isinstance(created, (int, float)) or created < 0:
            raise ArtefactError("Invalid upload time", 400, "invalid_created")
        now = float(self.clock())
        expires = float(session_expires) if retention == "session" else None
        prefix = self._prefix(tenant, create=True)
        temp = prefix / (".tmp-" + ident)
        target = prefix / ident
        if target.exists():
            raise ArtefactError("An upload with this id already exists", 409, "already_exists")
        digest = hashlib.sha256()
        total = 0
        try:
            fd = os.open(str(temp), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "wb") as out:
                with open(source, "rb") as stream:
                    for chunk in iter(lambda: stream.read(65536), b""):
                        out.write(chunk)
                        digest.update(chunk)
                        total += len(chunk)
            if total != length:
                raise ArtefactError("File is shorter than the manifest says", 400, "incomplete_upload")
            if digest.hexdigest() != sha256:
                raise ArtefactError("File does not hash to the manifest digest", 400, "digest_mismatch")
            os.chmod(str(temp), 0o600)
            os.replace(str(temp), str(target))
        except Exception:
            try:
                temp.unlink()
            except OSError:
                pass
            raise
        try:
            with self.lock:
                self.db.execute(
                    "INSERT INTO uploads(id,tenant,kind,content_type,bytes,sha256,retention,created,expires) "
                    "VALUES(?,?,?,?,?,?,?,?,?)",
                    (ident, tenant, kind, content_type, total, digest.hexdigest(), retention, created, expires))
                row = self.db.execute("SELECT * FROM uploads WHERE id=? AND tenant=?",
                                      (ident, tenant)).fetchone()
        except Exception:
            try:
                target.unlink()
            except OSError:
                pass
            raise
        return self._view(row)

    def list(self, tenant):
        validate_tenant(tenant)
        with self.lock:
            expired = self.db.execute(
                "SELECT * FROM uploads WHERE tenant=? AND expires IS NOT NULL AND expires<=?",
                (tenant, float(self.clock()))).fetchall()
            for row in expired:
                self._drop(row)
            rows = self.db.execute(
                "SELECT * FROM uploads WHERE tenant=? ORDER BY created,id", (tenant,)).fetchall()
        return [self._view(row) for row in rows]

    def get(self, tenant, ident):
        row = self._live(tenant, ident)
        return None if row is None else self._view(row)

    def content(self, tenant, ident):
        row = self._live(tenant, ident)
        if row is None:
            return None
        path = self.root / row["tenant"] / row["id"]
        if not path.is_file():
            with self.lock:
                self.db.execute("DELETE FROM uploads WHERE id=? AND tenant=?",
                                (row["id"], row["tenant"]))
            return None
        return path, self._view(row)

    def delete(self, tenant, ident):
        row = self._live(tenant, ident)
        if row is None:
            return None
        with self.lock:
            self._drop(row, explicit=True)
        return self._view(row)

    def purge(self, tenant):
        validate_tenant(tenant)
        with self.lock:
            self.db.execute("DELETE FROM uploads WHERE tenant=?", (tenant,))
        purge_tenant(self.root, tenant)

    def exportable(self, tenant, records):
        """The attachments an export carries, and the uploads it leaves out.

        Returns ``(carried, orphans)``: ``carried`` is a ``(row, path, record)``
        triple for each attachment, and ``orphans`` counts the live uploads the
        archive no longer names. An attachment is carried only when the archive
        still names it (``records`` maps the ids in ``state.artifacts`` to those
        records), its row is live and the bytes on disk measure and hash to what
        the row says. Anything else is left out: the package never carries bytes
        under a hash that was not measured, and the browser parser refuses a
        whole package whose file hash differs from the record's
        ``contentSha256``, so such a file is left out as well.
        """
        validate_tenant(tenant)
        carried = []
        orphans = 0
        for row in self.retained(tenant):
            record = records.get(row["id"])
            if not isinstance(record, dict):
                # Not exported and removed with the workspace: counted, so the
                # deletion can state how many were dropped instead of staying silent.
                orphans += 1
                continue
            path, on_disk = self.stored(row)
            name = export_name(record)
            if not on_disk or not EXPORT_NAME.match(name):
                continue
            if record.get("contentSha256") not in (None, "", row["sha256"]):
                continue
            if _measures(path, row):
                carried.append((row, path, record))
        return carried, orphans


def _measures(path, row):
    """Whether the file at ``path`` has exactly the bytes and hash the row records."""
    digest = hashlib.sha256()
    total = 0
    try:
        with open(path, "rb") as source:
            while True:
                chunk = source.read(1 << 20)
                if not chunk:
                    break
                digest.update(chunk)
                total += len(chunk)
    except OSError:
        return False
    return total == row["bytes"] and digest.hexdigest() == row["sha256"]


EXPORT_KIND = "aerion-artefacts"
EXPORT_VERSION = 1
EXPORT_NAME = re.compile(r"^artefacts/[A-Za-z0-9._-]+$")
EXPORT_TYPES = {"image/jpeg": "jpg", "image/png": "png", "image/webp": "webp",
                "image/gif": "gif", "application/pdf": "pdf"}
EXPORT_STAMP = (1980, 1, 1, 0, 0, 0)


def export_type(record):
    """The content type a leg binding declares for one attachment, or None.

    The same rule as ``legBinding`` in ``src/artefacts.mjs``.
    """
    origin = record.get("origin")
    if isinstance(origin, str) and origin.startswith("leg:"):
        separator = origin.rfind("|")
        if separator >= 0 and origin[4:separator] and origin[separator + 1:] in EXPORT_TYPES:
            return origin[separator + 1:]
    return None


def export_name(record):
    """The entry name the browser export gives one attachment (``attachmentFileName``)."""
    declared = export_type(record)
    if declared is None:
        declared = "application/pdf" if record.get("kind") == "pdf" else "image/jpeg"
    return "artefacts/" + str(record.get("id", "")) + "." + EXPORT_TYPES[declared]


def export_manifest(carried, exported_at):
    """The package manifest, in the one shape the browser writes and reads."""
    files = {}
    for row, _path, record in carried:
        files[row["id"]] = {"fileName": export_name(record), "sha256": row["sha256"],
                            "kind": record.get("kind"),
                            "contentType": export_type(record) or "application/octet-stream"}
    return {"kind": EXPORT_KIND, "version": EXPORT_VERSION, "exportedAt": exported_at,
            "archive": "archive.json", "files": files}


def write_package(out, manifest, state, carried):
    """Write one browser export package to a seekable binary file object.

    Entries are stored, never deflated, the way the browser writes them, so the
    browser reader needs no inflate support to read the package back.
    """
    with zipfile.ZipFile(out, "w", zipfile.ZIP_STORED) as package:
        for name, document in (("manifest.json", manifest), ("archive.json", state)):
            encoded = json.dumps(document, indent=2, ensure_ascii=False).encode("utf-8")
            package.writestr(zipfile.ZipInfo(name, EXPORT_STAMP), encoded)
        for _row, path, record in carried:
            with open(path, "rb") as source:
                with package.open(zipfile.ZipInfo(export_name(record), EXPORT_STAMP), "w") as entry:
                    shutil.copyfileobj(source, entry, 1 << 20)


def check_package(path, manifest, state, carried):
    """Read a written package back and prove it says what it was told to say.

    Returns the SHA-256 of the manifest bytes as written. Raises
    ``ArtefactError`` when an entry is missing, differs from its document, or
    fails to hash to its manifest entry.
    """
    unreadable = ArtefactError("The export package did not read back as it was written", 500,
                               "export_unreadable")
    names = ["manifest.json", "archive.json"] + [export_name(record) for _row, _path, record in carried]
    if len(set(names)) != len(names):
        raise unreadable
    try:
        with zipfile.ZipFile(path) as package:
            if sorted(package.namelist()) != sorted(names):
                raise unreadable
            for name, document in (("manifest.json", manifest), ("archive.json", state)):
                written = json.loads(package.read(name).decode("utf-8"))
                if json.dumps(written, sort_keys=True, ensure_ascii=False) != \
                        json.dumps(document, sort_keys=True, ensure_ascii=False):
                    raise unreadable
            for row, _path, record in carried:
                digest = hashlib.sha256()
                with package.open(export_name(record)) as entry:
                    while True:
                        chunk = entry.read(1 << 20)
                        if not chunk:
                            break
                        digest.update(chunk)
                if digest.hexdigest() != row["sha256"]:
                    raise unreadable
            return hashlib.sha256(package.read("manifest.json")).hexdigest()
    except zipfile.BadZipFile:
        raise unreadable


# The two JSON members of a package are read as documents. An archive larger
# than this could never be restored: the JSON import route that carries the same
# export beside the package already refuses a body above it.
DOCUMENT_MAX_BYTES = 5 * 1024 * 1024


def _member_sha256(package, info):
    digest = hashlib.sha256()
    with package.open(info) as member:
        while True:
            chunk = member.read(1 << 20)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def read_package(path):
    """Read one export package by the rules of the browser's ``parseEntries``.

    Returns ``(manifest, archive, files)``. ``files`` maps each attachment id to
    its manifest entry with the size of its member. Every rule the browser
    applies is applied here and nothing else is accepted: one entry per name, a
    manifest and an archive of a supported kind and version, a manifest that
    names only records the archive has, and a member that hashes to its manifest
    entry and to the record's ``contentSha256``. A member is hashed from the
    file in chunks and never held in memory. Anything else raises
    ``ArtefactError`` 400 ``artefact_export_corrupt``.
    """
    def corrupt(message):
        return ArtefactError(message, 400, "artefact_export_corrupt")

    try:
        with zipfile.ZipFile(path) as package:
            infos = package.infolist()
            names = [info.filename for info in infos]
            if len(set(names)) != len(names):
                raise corrupt("Duplicate ZIP entry")
            for info in infos:
                if info.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
                    raise corrupt("Unsupported ZIP compression: " + info.filename)
            entries = {info.filename: info for info in infos}
            documents = []
            for name in ("manifest.json", "archive.json"):
                info = entries.get(name)
                if info is None or info.file_size > DOCUMENT_MAX_BYTES:
                    raise corrupt("Missing or oversized " + name)
                try:
                    documents.append(json.loads(package.read(info).decode("utf-8")))
                except (UnicodeDecodeError, ValueError):
                    raise corrupt(name + " is not valid JSON")
            manifest, archive = documents
            if not isinstance(manifest, dict) or manifest.get("kind") != EXPORT_KIND \
                    or manifest.get("version") != EXPORT_VERSION:
                raise corrupt("Not a supported Aerion artefact export package")
            if not isinstance(archive, dict) or not isinstance(archive.get("artifacts", []), list):
                raise corrupt("The package archive has no artifact list")
            records = {}
            for record in archive.get("artifacts", []):
                if isinstance(record, dict) and record.get("id") is not None:
                    records[record["id"]] = record
            declared = manifest.get("files")
            if not isinstance(declared, dict):
                raise corrupt("The manifest has no files")
            files = {}
            for ident, entry in declared.items():
                record = records.get(ident)
                if record is None:
                    raise corrupt("The manifest names a record the archive does not have: " + str(ident))
                if not isinstance(entry, dict):
                    raise corrupt("Invalid manifest entry: " + str(ident))
                name = entry.get("fileName")
                if not isinstance(name, str) or not EXPORT_NAME.match(name):
                    raise corrupt("Invalid file name in the manifest")
                digest = entry.get("sha256")
                if not isinstance(digest, str) or not SHA256.match(digest):
                    raise corrupt("Invalid hash in the manifest: " + str(ident))
                info = entries.get(name)
                if info is None:
                    raise corrupt("Attachment file missing from the package: " + name)
                if _member_sha256(package, info) != digest:
                    raise corrupt("Attachment file does not hash to its manifest entry: " + name)
                if record.get("contentSha256") and record["contentSha256"] != digest:
                    raise corrupt("Attachment hash differs from the archive record: " + str(ident))
                files[ident] = {"fileName": name, "sha256": digest, "bytes": info.file_size,
                                "kind": entry.get("kind"), "contentType": entry.get("contentType")}
            return manifest, archive, files
    except (zipfile.BadZipFile, EOFError) as error:
        raise corrupt("Not a readable ZIP package") from error
