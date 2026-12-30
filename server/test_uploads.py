"""Tests for the hosted artefact upload store and its HTTP routes.

The store keeps bytes under a per-tenant prefix with an opaque id, validates
content type, the 25,000,000-byte product cap for a new upload and the
schema's 100,000,000-byte record ceiling, and expires records by retention. The HTTP tests run a real service on loopback: authentication is
required, the body is streamed, the download is an attachment with no-store,
and no path or public URL is returned.

Author: HugoXK. Python standard library only.
"""

import hashlib
import http.client
import io
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import json
import struct
import warnings
import zipfile
from artefacts import ARTIFACT, ArtefactError, ArtefactStore, KINDS, MAX_BYTES, PRODUCT_MAX_BYTES
from artefacts import DOCUMENT_MAX_BYTES, read_package
from schema_data import SCHEMA
from test_github_routes import Node, Response

LOCAL = "local"
WS_A = "ws_" + "a" * 32


def raw_call(node, method, path, body=b"", headers=None, token=None):
    head = {"Accept": "application/json", **(headers or {})}
    if token:
        head["Authorization"] = "Bearer " + token
    connection = http.client.HTTPConnection("127.0.0.1", node.port, timeout=15)
    try:
        connection.request(method, path, body=body, headers=head)
        response = connection.getresponse()
        return Response(response.status, response.getheaders(), response.read())
    finally:
        connection.close()


class StoreTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name) / "artefacts"
        self.db = sqlite3.connect(":memory:", check_same_thread=False, isolation_level=None)
        self.db.row_factory = sqlite3.Row
        self.addCleanup(self.db.close)
        self.clock = [1_000.0]
        self.store = ArtefactStore(self.db, root=self.root, clock=lambda: self.clock[0])

    def create(self, tenant=LOCAL, kind="text", content_type="text/plain", data=b"hello",
               retention="workspace", **kwargs):
        return self.store.create(tenant, kind=kind, content_type=content_type,
                                 source=io.BytesIO(data), length=len(data),
                                 retention=retention, **kwargs)

    def test_delete_failure_keeps_file_addressable_for_retry(self):
        ident = self.create()["artifact"]["id"]
        with mock.patch.object(Path, "unlink", side_effect=PermissionError("denied")):
            with self.assertRaises(ArtefactError) as caught:
                self.store.delete(LOCAL, ident)
        self.assertEqual(caught.exception.code, "delete_failed")
        path, _ = self.store.content(LOCAL, ident)
        self.assertEqual(path.read_bytes(), b"hello")
        self.store.delete(LOCAL, ident)
        self.assertFalse(path.exists())
        self.assertIsNone(self.store.get(LOCAL, ident))

    def test_round_trip_metadata_shape_hash_mode_and_tenant_prefix(self):
        view = self.create()
        artifact = view["artifact"]
        self.assertRegex(artifact["id"], r"^art_[a-f0-9]{32}$")
        self.assertEqual(sorted(artifact), sorted(
            ["id", "kind", "receivedAt", "contentSha256", "bytes", "retention"]))
        self.assertTrue(set(artifact) <= set(ARTIFACT["fields"]))
        self.assertEqual(artifact["kind"], "text")
        self.assertEqual(artifact["bytes"], 5)
        self.assertEqual(artifact["contentSha256"], hashlib.sha256(b"hello").hexdigest())
        self.assertEqual(artifact["retention"], "workspace")
        self.assertEqual(view["contentType"], "text/plain")
        self.assertIsNone(view["expiresAt"])
        self.assertTrue(set(KINDS) == set(ARTIFACT["fields"]["kind"]["values"]))
        path = self.root / LOCAL / artifact["id"]
        self.assertEqual(path.read_bytes(), b"hello")
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(path.parent.stat().st_mode & 0o777, 0o700)
        self.assertEqual(self.store.get(LOCAL, artifact["id"]), view)
        self.assertEqual(self.store.list(LOCAL), [view])
        self.assertEqual(self.store.get(WS_A, artifact["id"]), None)
        self.assertEqual(self.store.get(LOCAL, "../" + artifact["id"]), None)
        self.assertEqual(self.store.content(LOCAL, artifact["id"])[0], path)
        self.assertEqual(self.store.delete(LOCAL, artifact["id"]), view)
        self.assertFalse(path.exists())
        self.assertIsNone(self.store.delete(LOCAL, artifact["id"]))

    def test_content_type_and_kind_validation(self):
        good = [("image", "image/png"), ("barcode", "image/png"), ("pdf", "application/pdf"),
                ("text", "text/plain; charset=utf-8"), ("audio", "audio/mpeg"),
                ("email", "message/rfc822"), ("file", "application/octet-stream")]
        for kind, content_type in good:
            view = self.create(kind=kind, content_type=content_type, data=b"x")
            self.assertEqual(view["artifact"]["kind"], kind)
        bad = [("unknown", "text/plain", "invalid_kind"),
               ("link", "text/plain", "kind_not_uploadable"),
               ("text", "", "content_type_required"),
               ("text", "not a type", "invalid_content_type"),
               ("text", "text/html", "content_type_not_allowed"),
               ("file", "image/svg+xml", "content_type_not_allowed"),
               ("file", "application/javascript", "content_type_not_allowed"),
               ("pdf", "text/plain", "content_type_mismatch"),
               ("image", "application/pdf", "content_type_mismatch")]
        before = len(self.store.list(LOCAL))
        for kind, content_type, code in bad:
            with self.assertRaises(ArtefactError, msg=(kind, content_type)) as refused:
                self.create(kind=kind, content_type=content_type)
            self.assertEqual(refused.exception.code, code, (kind, content_type))
        self.assertEqual(len(self.store.list(LOCAL)), before, "a refused upload writes no record")

    def test_size_bound_is_the_schema_bound_and_partial_upload_cleans_up(self):
        self.assertEqual(MAX_BYTES, SCHEMA["artifact"]["fields"]["bytes"]["max"])
        self.assertEqual(MAX_BYTES, 100_000_000)
        with self.assertRaises(ArtefactError) as too_large:
            self.store.create(LOCAL, kind="text", content_type="text/plain",
                              source=io.BytesIO(b"x"), length=MAX_BYTES + 1,
                              retention="workspace")
        self.assertEqual((too_large.exception.status, too_large.exception.code), (413, "too_large"))
        with self.assertRaises(ArtefactError) as short:
            self.store.create(LOCAL, kind="text", content_type="text/plain",
                              source=io.BytesIO(b"abc"), length=10, retention="workspace")
        self.assertEqual((short.exception.status, short.exception.code), (400, "incomplete_upload"))
        self.assertEqual(self.store.list(LOCAL), [])
        self.assertEqual(list((self.root / LOCAL).iterdir()), [])

    def test_product_cap_refuses_a_larger_upload_and_accepts_exactly_the_cap(self):
        self.assertEqual(PRODUCT_MAX_BYTES, 25_000_000)
        self.assertLess(PRODUCT_MAX_BYTES, MAX_BYTES)
        with self.assertRaises(ArtefactError) as over_cap:
            self.store.create(LOCAL, kind="text", content_type="text/plain",
                              source=io.BytesIO(b"x"), length=PRODUCT_MAX_BYTES + 1,
                              retention="workspace")
        self.assertEqual((over_cap.exception.status, over_cap.exception.code), (413, "too_large"))
        self.assertEqual(self.store.list(LOCAL), [])
        self.assertFalse((self.root / LOCAL).exists(), "a refused upload writes no record, file or prefix")
        payload = b"\0" * PRODUCT_MAX_BYTES
        at_cap = self.store.create(LOCAL, kind="text", content_type="text/plain",
                                   source=io.BytesIO(payload), length=PRODUCT_MAX_BYTES,
                                   retention="workspace")
        self.assertEqual(at_cap["artifact"]["bytes"], PRODUCT_MAX_BYTES)
        self.assertEqual(at_cap["artifact"]["contentSha256"], hashlib.sha256(payload).hexdigest())

    def import_file(self, path, **overrides):
        """Import one file under a fixed id, with the same defaults as `create`."""
        ident = "art_" + "c" * 32
        fields = dict(kind="text", content_type="text/plain", source=path, length=len(self.PAYLOAD),
                      sha256=hashlib.sha256(self.PAYLOAD).hexdigest(), retention="workspace",
                      created=1_000.0)
        fields.update(overrides)
        return self.store.import_file(LOCAL, ident, **fields), ident

    PAYLOAD = b"restored-artefact-bytes"

    def test_import_file_stores_bytes_under_the_original_id_and_enforces_every_upload_bound(self):
        source = self.temp.name
        with tempfile.NamedTemporaryFile(dir=source, delete=False) as handle:
            handle.write(self.PAYLOAD)
            path = Path(handle.name)
        self.addCleanup(path.unlink)
        view, ident = self.import_file(path)
        self.assertEqual(view["artifact"]["id"], ident, "the archive record names this id")
        self.assertEqual(view["artifact"]["bytes"], len(self.PAYLOAD))
        self.assertEqual(view["artifact"]["contentSha256"], hashlib.sha256(self.PAYLOAD).hexdigest())
        self.assertEqual(view["artifact"]["retention"], "workspace")
        self.assertIsNone(view["expiresAt"])
        self.assertEqual(Path(self.store.content(LOCAL, ident)[0]).read_bytes(), self.PAYLOAD)
        self.assertEqual(self.store.get(LOCAL, ident), view)
        self.assertEqual(oct(path.stat().st_mode & 0o777), "0o600", "the staged source keeps its mode")
        # The same id twice: the stored file is never replaced.
        with self.assertRaises(ArtefactError) as twice:
            self.import_file(path)
        self.assertEqual((twice.exception.status, twice.exception.code), (409, "already_exists"))
        self.assertEqual(Path(self.store.content(LOCAL, ident)[0]).read_bytes(), self.PAYLOAD)

        refused = [
            (dict(length=MAX_BYTES + 1), 413, "too_large"),
            (dict(length=MAX_BYTES), 413, "too_large"),
            (dict(length=len(self.PAYLOAD) + 1), 400, "incomplete_upload"),
            (dict(sha256="0" * 64), 400, "digest_mismatch"),
            (dict(sha256="not-a-digest"), 400, "invalid_digest"),
            (dict(kind="link"), 400, "kind_not_uploadable"),
            (dict(content_type="text/html"), 400, "content_type_not_allowed"),
            (dict(content_type="application/pdf"), 400, "content_type_mismatch"),
            (dict(retention="device"), 400, "device_retention_is_local"),
            (dict(created=-1), 400, "invalid_created"),
        ]
        other = "art_" + "d" * 32
        for overrides, status, code in refused:
            with self.subTest(overrides=overrides):
                with self.assertRaises(ArtefactError) as refused_error:
                    fields = dict(kind="text", content_type="text/plain", source=path,
                                  length=len(self.PAYLOAD), sha256=hashlib.sha256(self.PAYLOAD).hexdigest(),
                                  retention="workspace", created=1_000.0)
                    fields.update(overrides)
                    self.store.import_file(LOCAL, other, **fields)
                self.assertEqual((refused_error.exception.status, refused_error.exception.code), (status, code))
        self.assertIsNone(self.store.get(LOCAL, other), "a refused import writes no row")
        self.assertEqual(sorted(item.name for item in (self.root / LOCAL).iterdir()), [ident],
                         "a refused import leaves no file behind")
        for bad_id in ("../" + other, "art_short", other.upper(), "", None, 7):
            with self.assertRaises(ArtefactError) as invalid:
                self.store.import_file(LOCAL, bad_id, kind="text", content_type="text/plain", source=path,
                                       length=len(self.PAYLOAD), sha256=hashlib.sha256(self.PAYLOAD).hexdigest(),
                                       retention="workspace", created=1_000.0)
            self.assertEqual((invalid.exception.status, invalid.exception.code), (400, "invalid_id"))
        with self.assertRaises(ArtefactError) as bad_tenant:
            self.store.import_file("../" + LOCAL, other, kind="text", content_type="text/plain", source=path,
                                   length=len(self.PAYLOAD), sha256=hashlib.sha256(self.PAYLOAD).hexdigest(),
                                   retention="workspace", created=1_000.0)
        self.assertEqual(bad_tenant.exception.code, "not_found")

    def test_import_file_promotes_a_session_upload_to_workspace_retention(self):
        """A restore keeps a session upload without keeping its expiry (#336, signed off
        by Chief acting for Owner, 2026-12-30)."""
        source = self.temp.name
        with tempfile.NamedTemporaryFile(dir=source, delete=False) as handle:
            handle.write(self.PAYLOAD)
            path = Path(handle.name)
        self.addCleanup(path.unlink)
        view, ident = self.import_file(path, retention="session", session_expires=500.0)
        self.assertEqual(view["artifact"]["retention"], "session")
        self.assertEqual(view["expiresAt"], "1970-01-01T00:08:20+00:00")
        self.assertIsNone(self.store.get(LOCAL, ident), "an expired session upload is dropped on read")

    def test_retained_reports_rows_and_their_files_without_dropping_a_missing_file(self):
        source = self.temp.name
        with tempfile.NamedTemporaryFile(dir=source, delete=False) as handle:
            handle.write(self.PAYLOAD)
            path = Path(handle.name)
        self.addCleanup(path.unlink)
        view, ident = self.import_file(path)
        rows = self.store.retained(LOCAL)
        self.assertEqual([row["id"] for row in rows], [ident])
        path, present = self.store.stored(rows[0])
        self.assertEqual(path, self.root / LOCAL / ident)
        self.assertTrue(present)
        Path(path).unlink()
        rows = self.store.retained(LOCAL)
        self.assertEqual([row["id"] for row in rows], [ident], "a missing file does not remove the row")
        path, present = self.store.stored(rows[0])
        self.assertFalse(present, "the row is reported, and the caller decides what a missing file means")
        # The lookup that serves a download is the one that drops such a row.
        self.assertIsNone(self.store.content(LOCAL, ident))
        self.assertEqual(self.store.retained(LOCAL), [])

    def test_an_export_carries_only_what_the_archive_names_and_the_disk_proves(self):
        import json
        import struct
        import zipfile
        from artefacts import check_package, export_manifest, export_name, write_package
        payload = b"attachment-bytes-" * 1000
        kept = self.create(data=payload, kind="pdf", content_type="application/pdf")["artifact"]
        kept_sha256 = hashlib.sha256(payload).hexdigest()
        missing = self.create(data=b"gone")["artifact"]
        tampered = self.create(data=b"recorded")["artifact"]
        (self.root / LOCAL / missing["id"]).unlink()
        (self.root / LOCAL / tampered["id"]).write_bytes(b"other bytes entirely")
        never_named = self.create(data=b"never-named")["artifact"]
        recorded_other_hash = self.create(data=b"recorded-hash")["artifact"]
        records = {item["id"]: {"id": item["id"], "kind": "pdf"} for item in (kept, missing, tampered)}
        records[recorded_other_hash["id"]] = {"id": recorded_other_hash["id"], "kind": "text",
                                              "contentSha256": "0" * 64}
        # Named and intact: carried. Named but missing, tampered, or recorded with another
        # hash: left out. Never named by the archive: not an export's business.
        # An upload that misses both hashes at once still counts once.
        both = self.create(data=b"both-wrong")["artifact"]
        (self.root / LOCAL / both["id"]).write_bytes(b"tampered as well")
        records[both["id"]] = {"id": both["id"], "kind": "text", "contentSha256": "0" * 64}
        carried, orphans, failed = self.store.exportable(LOCAL, records)
        self.assertEqual(orphans, 1, "the upload the archive never named is counted, not carried")
        self.assertEqual(failed, 3, "tampered, recorded with another hash and both at once; "
                                    "the upload missing from disk is not counted")
        self.assertEqual([row["id"] for row, _path, _record in carried], [kept["id"]])
        manifest = export_manifest(carried, "2026-12-30T04:00:00.000Z")
        self.assertEqual(manifest, {
            "kind": "aerion-artefacts", "version": 1, "exportedAt": "2026-12-30T04:00:00.000Z",
            "archive": "archive.json",
            "files": {kept["id"]: {"fileName": "artefacts/" + kept["id"] + ".pdf",
                                   "sha256": kept_sha256, "kind": "pdf",
                                   "contentType": "application/pdf"}}})
        # The entry name carries the extension of the content type the node stored.
        self.assertEqual(export_name({"id": "art_bound", "content_type": "image/png"}), "artefacts/art_bound.png")
        self.assertEqual(export_name({"id": "art_plain", "content_type": "text/plain"}), "artefacts/art_plain.bin")
        state = {"artifacts": [{"id": kept["id"], "kind": "pdf"}], "drafts": []}
        target = Path(self.temp.name) / "package.zip"
        with open(target, "wb") as out:
            write_package(out, manifest, state, carried)
        with zipfile.ZipFile(target) as package:
            self.assertEqual([info.compress_type for info in package.infolist()],
                             [zipfile.ZIP_STORED] * 3, "entries are stored, as the browser writes them")
            self.assertEqual(json.loads(package.read("archive.json")), state)
            self.assertEqual(package.read("artefacts/" + kept["id"] + ".pdf"), payload)
            header = package.getinfo("artefacts/" + kept["id"] + ".pdf").header_offset
        with open(target, "rb") as source:
            source.seek(header + 26)
            name_length, extra_length = struct.unpack("<HH", source.read(4))
            data_start = header + 30 + name_length + extra_length
        self.assertEqual(check_package(target, manifest, state, carried), hashlib.sha256(
            json.dumps(manifest, indent=2, ensure_ascii=False).encode("utf-8")).hexdigest())
        # One flipped byte inside a stored entry is caught by the read-back.
        with open(target, "r+b") as out:
            out.seek(data_start + 5)
            original = out.read(1)
            out.seek(data_start + 5)
            out.write(bytes([original[0] ^ 0xFF]))
        with self.assertRaises(ArtefactError):
            check_package(target, manifest, state, carried)


class PackageReaderTests(unittest.TestCase):
    """The server reads a package by the browser's rules (``parseEntries``)."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / "package.zip"
        self.payload = b"attachment-bytes-" * 500
        self.digest = hashlib.sha256(self.payload).hexdigest()
        self.state = {"artifacts": [{"id": "art_a", "kind": "pdf", "contentSha256": self.digest}],
                      "drafts": []}
        self.entry = {"fileName": "artefacts/art_a.pdf", "sha256": self.digest, "kind": "pdf",
                      "contentType": "application/octet-stream"}
        self.manifest = {"kind": "aerion-artefacts", "version": 1, "exportedAt": "2026-12-30T05:00:00.000Z",
                         "archive": "archive.json", "files": {"art_a": self.entry}}

    def write(self, manifest=None, state=None, members=None, compression=zipfile.ZIP_STORED):
        with zipfile.ZipFile(self.path, "w", compression) as package:
            package.writestr("manifest.json", json.dumps(self.manifest if manifest is None else manifest))
            package.writestr("archive.json", json.dumps(self.state if state is None else state))
            for name, data in [("artefacts/art_a.pdf", self.payload)] if members is None else members:
                package.writestr(name, data)

    def refused(self):
        with self.assertRaises(ArtefactError) as refused:
            read_package(self.path)
        self.assertEqual((refused.exception.status, refused.exception.code),
                         (400, "artefact_export_corrupt"))
        return str(refused.exception)

    def test_a_sound_package_is_read_with_its_manifest_archive_and_file_sizes(self):
        self.write()
        manifest, archive, files = read_package(self.path)
        self.assertEqual((manifest, archive), (self.manifest, self.state))
        self.assertEqual(files, {"art_a": dict(self.entry, bytes=len(self.payload))})
        # The browser reader accepts a deflated member as well as a stored one.
        self.write(compression=zipfile.ZIP_DEFLATED)
        self.assertEqual(read_package(self.path)[2]["art_a"]["bytes"], len(self.payload))
        # A manifest may name a subset of the archive; the archive may hold more records.
        self.write(state={"artifacts": self.state["artifacts"] + [{"id": "art_b", "kind": "text"}]},
                   manifest=dict(self.manifest, files={}))
        self.assertEqual(read_package(self.path)[2], {})

    def test_damaged_bytes_wrong_hashes_and_missing_members_are_refused(self):
        # One flipped byte inside the stored member.
        self.write()
        with zipfile.ZipFile(self.path) as package:
            header = package.getinfo("artefacts/art_a.pdf").header_offset
        with open(self.path, "rb") as source:
            source.seek(header + 26)
            name_length, extra_length = struct.unpack("<HH", source.read(4))
            start = header + 30 + name_length + extra_length
        with open(self.path, "r+b") as out:
            out.seek(start + 7)
            original = out.read(1)
            out.seek(start + 7)
            out.write(bytes([original[0] ^ 0x5A]))
        self.refused()
        # Other bytes altogether, in a member whose CRC matches them.
        self.write(members=[("artefacts/art_a.pdf", b"other bytes entirely")])
        self.assertIn("does not hash", self.refused())
        # The member the manifest names is missing.
        self.write(members=[])
        self.assertIn("missing", self.refused())
        # The manifest hash disagrees with the member.
        self.write(manifest=dict(self.manifest, files={
            "art_a": dict(self.entry, sha256=hashlib.sha256(b"other").hexdigest())}))
        self.assertIn("does not hash", self.refused())

    def test_a_package_outside_the_browser_format_is_refused(self):
        self.write(manifest=dict(self.manifest, files={"art_missing": self.entry}))
        self.assertIn("does not have", self.refused())
        self.write(manifest=dict(self.manifest, kind="something-else"))
        self.assertIn("Not a supported", self.refused())
        self.write(manifest=dict(self.manifest, version=2))
        self.assertIn("Not a supported", self.refused())
        self.write(manifest=dict(self.manifest, files={"art_a": dict(self.entry, fileName="../art_a.pdf")}))
        self.assertIn("Invalid file name", self.refused())
        self.write(manifest=dict(self.manifest, files={"art_a": dict(self.entry, sha256="zz")}))
        self.assertIn("Invalid hash", self.refused())
        self.write(manifest=dict(self.manifest, files=[]))
        self.assertIn("no files", self.refused())
        # A record whose contentSha256 is not the member's hash.
        self.write(state={"artifacts": [{"id": "art_a", "kind": "pdf", "contentSha256": "0" * 64}]})
        self.assertIn("differs from the archive record", self.refused())
        # A truncated file and a file that is not a package at all.
        self.write()
        with open(self.path, "r+b") as out:
            out.truncate(40)
        self.assertIn("Not a readable ZIP", self.refused())
        self.path.write_bytes(b"not a zip")
        self.assertIn("Not a readable ZIP", self.refused())

    def test_duplicate_entries_and_oversized_documents_are_refused(self):
        self.write()
        # The writer only ever names manifest.json once; a second entry is built here on purpose.
        # Appending it makes zipfile report the repeated name, which is the condition under test.
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", UserWarning)
            with zipfile.ZipFile(self.path, "a") as package:
                package.writestr("manifest.json", json.dumps(self.manifest))
        self.assertIn("Duplicate", self.refused())
        with zipfile.ZipFile(self.path, "w") as package:
            package.writestr("archive.json", "[" + "," * DOCUMENT_MAX_BYTES + "]")
            package.writestr("manifest.json", json.dumps(self.manifest))
        self.assertIn("oversized", self.refused())


    def test_a_package_the_browser_writes_is_read_and_its_damaged_bytes_are_refused(self):
        import shutil
        import subprocess
        node = shutil.which("node")
        if node is None:
            self.skipTest("node is not installed")
        root = Path(__file__).resolve().parent.parent
        payload = b"browser-written attachment bytes " * 40
        ident = "art_" + "b2" * 16
        script = ("import { buildExportZip } from %s;\n"
                  "import { writeFileSync } from 'node:fs';\n"
                  "const payload = new TextEncoder().encode(%s);\n"
                  "const state = { artifacts: [{ id: %s, kind: 'pdf' }], drafts: [] };\n"
                  "const zip = buildExportZip({ state, files: new Map([[%s, { bytes: payload }]]),"
                  " now: '2026-12-30T05:00:00.000Z' });\n"
                  "writeFileSync(process.argv[1], zip);\n") % (
            json.dumps((root / "src" / "artefacts.mjs").as_uri()), json.dumps(payload.decode()),
            json.dumps(ident), json.dumps(ident))
        built = subprocess.run([node, "--input-type=module", "-e", script, str(self.path)], cwd=str(root),
                               capture_output=True, text=True)
        self.assertEqual(built.returncode, 0, built.stderr)
        manifest, archive, files = read_package(self.path)
        self.assertEqual((manifest["kind"], manifest["version"], manifest["exportedAt"], archive),
                         ("aerion-artefacts", 1, "2026-12-30T05:00:00.000Z",
                          {"artifacts": [{"id": ident, "kind": "pdf"}], "drafts": []}))
        self.assertEqual(files, {ident: {"fileName": "artefacts/%s.pdf" % ident,
                                         "sha256": hashlib.sha256(payload).hexdigest(),
                                         "kind": "pdf", "contentType": "application/octet-stream",
                                         "bytes": len(payload)}})
        # One flipped byte inside the stored member is refused by the server reader as well.
        data = bytearray(self.path.read_bytes())
        start = data.find(payload[:16])
        self.assertGreater(start, 0)
        data[start + 9] ^= 0x5A
        self.path.write_bytes(data)
        self.refused()


class UploadRouteTests(unittest.TestCase):

    def test_a_record_written_before_the_cap_is_still_listed_read_and_downloaded(self):
        # The window before the cap: the store accepted up to the schema bound.
        # The record must survive the cap unchanged.
        payload = b"y" * (PRODUCT_MAX_BYTES + 1)
        with mock.patch("artefacts.PRODUCT_MAX_BYTES", MAX_BYTES):
            view = self.store.create(LOCAL, kind="text", content_type="text/plain",
                                     source=io.BytesIO(payload), length=len(payload),
                                     retention="workspace")
        ident = view["artifact"]["id"]
        self.assertEqual(self.store.get(LOCAL, ident)["artifact"]["bytes"], len(payload))
        target, found = self.store.content(LOCAL, ident)
        self.assertEqual(Path(target).read_bytes(), payload)
        self.assertEqual(found["artifact"]["id"], ident)
        self.assertEqual([row["artifact"]["id"] for row in self.store.list(LOCAL)], [ident])

    def test_retention_and_expiry_remove_bytes_and_metadata(self):
        session = self.create(retention="session", session_expires=1_030.0)
        workspace = self.create(retention="workspace")
        self.assertEqual(session["expiresAt"], "1970-01-01T00:17:10+00:00")
        self.assertIsNone(workspace["expiresAt"])
        self.clock[0] = 1_030.0
        self.assertIsNone(self.store.get(LOCAL, session["artifact"]["id"]))
        self.assertFalse((self.root / LOCAL / session["artifact"]["id"]).exists())
        self.assertEqual([item["artifact"]["id"] for item in self.store.list(LOCAL)],
                         [workspace["artifact"]["id"]])
        with self.assertRaises(ArtefactError) as device:
            self.create(retention="device")
        self.assertEqual(device.exception.code, "device_retention_is_local")
        with self.assertRaises(ArtefactError) as no_session:
            self.create(retention="session")
        self.assertEqual(no_session.exception.code, "session_retention_unavailable")

    def test_purge_and_bad_tenant_never_escape_the_root(self):
        view = self.create()
        other = self.create(tenant=WS_A)
        for bad in ("../", "ws_short", "local/../ws_" + "a" * 32, "", None):
            with self.assertRaises(ArtefactError):
                self.store.list(bad)
        self.store.purge(LOCAL)
        self.assertFalse((self.root / LOCAL).exists())
        self.assertEqual(self.store.list(LOCAL), [])
        self.assertEqual(self.store.get(WS_A, other["artifact"]["id"])["artifact"]["id"],
                         other["artifact"]["id"])
        self.assertTrue((self.root / WS_A).is_dir())
        self.assertEqual(self.store.get(LOCAL, view["artifact"]["id"]), None)


class UploadRouteTests(unittest.TestCase):
    """The HTTP surface in single-user mode: a real node on loopback."""

    def setUp(self):
        self.node = Node(self, tenancy=False)
        session = self.node.call("GET", "/api/session")
        self.assertEqual(session.status, 200)
        self.token = session.json()["token"]

    MARKER = b"private-artefact-marker"

    def upload(self, body=MARKER, query="kind=text&retention=workspace",
               content_type="text/plain; charset=utf-8", **kwargs):
        return raw_call(self.node, "POST", "/api/uploads?" + query, body=body,
                        headers={"Content-Type": content_type}, token=self.token, **kwargs)

    def test_upload_metadata_content_and_delete_round_trip(self):
        uploaded = self.upload()
        self.assertEqual(uploaded.status, 200)
        data = uploaded.json()
        artifact = data["artifact"]
        ident = artifact["id"]
        self.assertEqual(data["contentType"], "text/plain")
        self.assertEqual(artifact["bytes"], len(self.MARKER))
        self.assertNotIn("url", data)
        self.assertNotIn("path", data)
        self.assertNotIn(str(self.node.dir), uploaded.raw.decode("utf-8"))
        self.assertNotIn("private-artefact-marker", uploaded.raw.decode("utf-8"))
        raw = (self.node.dir / "artefacts" / LOCAL / ident).read_bytes()
        self.assertEqual(raw, self.MARKER)

        listed = raw_call(self.node, "GET", "/api/uploads", token=self.token)
        self.assertEqual(listed.status, 200)
        self.assertEqual([item["artifact"]["id"] for item in listed.json()["uploads"]], [ident])
        meta = raw_call(self.node, "GET", "/api/uploads/" + ident, token=self.token)
        self.assertEqual(meta.status, 200)
        self.assertEqual(meta.json(), data)

        content = raw_call(self.node, "GET", "/api/uploads/%s/content" % ident, token=self.token)
        self.assertEqual(content.status, 200)
        self.assertEqual(content.raw, self.MARKER)
        self.assertEqual(content.header("Content-Type"), "text/plain")
        self.assertEqual(content.header("Content-Disposition"), 'attachment; filename="%s"' % ident)
        self.assertEqual(content.header("Cache-Control"), "no-store")
        self.assertEqual(content.header("X-Content-Type-Options"), "nosniff")
        self.assertIsNone(content.header("Location"))

        anonymous = raw_call(self.node, "GET", "/api/uploads/%s/content" % ident)
        self.assertEqual(anonymous.status, 401)
        deleted = raw_call(self.node, "POST", "/api/uploads/%s/delete" % ident, token=self.token)
        self.assertEqual(deleted.status, 200)
        self.assertEqual(deleted.json(), {"deleted": ident})
        self.assertFalse((self.node.dir / "artefacts" / LOCAL / ident).exists())
        for path in ("/api/uploads/" + ident, "/api/uploads/%s/content" % ident):
            self.assertEqual(raw_call(self.node, "GET", path, token=self.token).status, 404)
        self.assertEqual(raw_call(self.node, "GET", "/api/uploads", token=self.token).json(),
                         {"uploads": []})

    def test_session_advertises_the_upload_bound_and_binding_headers_are_checked_before_bytes(self):
        session = self.node.call("GET", "/api/session").json()
        self.assertEqual(session["uploadMaxBytes"], PRODUCT_MAX_BYTES)
        created = self.upload()
        self.assertEqual(created.status, 200)
        ident = created.json()["artifact"]["id"]
        path = self.node.dir / "artefacts" / LOCAL / ident
        self.assertEqual(path.read_bytes(), self.MARKER)
        stale = {
            "X-Aerion-Workspace": "ws_" + "a" * 32,
            "X-Aerion-Session": "ses_stale",
        }
        partial = {"X-Aerion-Workspace": "ws_" + "a" * 32}
        for headers in (stale, partial):
            listed = raw_call(self.node, "GET", "/api/uploads", headers=headers, token=self.token)
            self.assertEqual((listed.status, listed.json().get("code")), (409, "session_binding_changed"))
            self.assertNotIn(self.MARKER, listed.raw)
            meta = raw_call(self.node, "GET", "/api/uploads/" + ident, headers=headers, token=self.token)
            self.assertEqual(meta.status, 409)
            content = raw_call(self.node, "GET", "/api/uploads/%s/content" % ident,
                               headers=headers, token=self.token)
            self.assertEqual((content.status, content.json().get("code")), (409, "session_binding_changed"))
            self.assertNotIn(self.MARKER, content.raw)
            upload = raw_call(self.node, "POST", "/api/uploads?kind=text&retention=workspace",
                              body=b"NEW-BYTES", headers={"Content-Type": "text/plain", **headers},
                              token=self.token)
            self.assertEqual((upload.status, upload.json().get("code")), (409, "session_binding_changed"))
            self.assertEqual(len(list((self.node.dir / "artefacts" / LOCAL).iterdir())), 1)
            delete = raw_call(self.node, "POST", "/api/uploads/%s/delete" % ident,
                              headers=headers, token=self.token)
            self.assertEqual((delete.status, delete.json().get("code")), (409, "session_binding_changed"))
            self.assertEqual(path.read_bytes(), self.MARKER)
        self.assertEqual(raw_call(self.node, "GET", "/api/uploads", token=self.token).json()
                         ["uploads"][0]["artifact"]["id"], ident)

    def test_validation_errors_and_body_limit(self):
        cases = [
            ("kind=text", "text/plain", 400, "invalid_retention"),
            ("kind=text&retention=device", "text/plain", 400, "device_retention_is_local"),
            ("kind=link&retention=workspace", "text/plain", 400, "kind_not_uploadable"),
            ("kind=unknown&retention=workspace", "text/plain", 400, "invalid_kind"),
            ("kind=text&retention=workspace", "text/html", 400, "content_type_not_allowed"),
            ("kind=pdf&retention=workspace", "text/plain", 400, "content_type_mismatch"),
            ("kind=text&retention=workspace", "", 400, "content_type_required"),
        ]
        for query, content_type, status, code in cases:
            response = self.upload(query=query, content_type=content_type)
            self.assertEqual(response.status, status, (query, content_type))
            self.assertEqual(response.json()["code"], code, (query, content_type))
        no_session = raw_call(self.node, "POST", "/api/uploads?kind=text&retention=workspace",
                              body=b"x", headers={"Content-Type": "text/plain"})
        self.assertEqual(no_session.status, 401)
        for bound in (PRODUCT_MAX_BYTES, MAX_BYTES):
            too_large = raw_call(self.node, "POST", "/api/uploads?kind=text&retention=workspace",
                                 body=b"", headers={"Content-Type": "text/plain",
                                                    "Content-Length": str(bound + 1)},
                                 token=self.token)
            self.assertEqual(too_large.status, 413, bound)
            self.assertEqual(too_large.json()["code"], "too_large", bound)
        self.assertEqual(raw_call(self.node, "GET", "/api/uploads", token=self.token).json(),
                         {"uploads": []})
        bad_origin = raw_call(self.node, "POST", "/api/uploads?kind=text&retention=workspace",
                              body=b"x", headers={"Content-Type": "text/plain",
                                                  "Origin": "http://evil.example"}, token=self.token)
        self.assertEqual(bad_origin.status, 403)
        cross_site = raw_call(self.node, "POST", "/api/uploads?kind=text&retention=workspace",
                              body=b"x", headers={"Content-Type": "text/plain",
                                                  "Sec-Fetch-Site": "cross-site"}, token=self.token)
        self.assertEqual(cross_site.status, 403)


if __name__ == "__main__":
    unittest.main()
