"""Tests for the local ``workspace_meta`` table of the node.

The table records when a new empty local archive was created (``createdAt``)
and when it was last restored from a backup (``restoredAt``).  It is local
bookkeeping only: it is never part of the archive, the export, the backup
state or the state body, and metric 1 reads it to decide what it can count.

Author: HugoXK. Python standard library only.
"""
import datetime
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import service
from service import DomainError, Workspace
from test_github_routes import Node
import acceptance_metrics as metrics

STAMP = "2026-01-01T00:00:00+00:00"
KEYS = ("restoredAt", "workspace_meta")


def meta(path):
    """The ``workspace_meta`` rows of a database file, or ``None`` without the table."""
    db = sqlite3.connect(str(path))
    try:
        if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_meta'").fetchone():
            return None
        return dict(db.execute("SELECT key,value FROM workspace_meta").fetchall())
    finally:
        db.close()


class WorkspaceMetaTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / "workspace.db"

    def open(self, path=None, **kwargs):
        workspace = Workspace(str(path or self.path), **kwargs)
        self.addCleanup(workspace.db.close)
        return workspace

    def rows(self, workspace):
        return dict(workspace.db.execute("SELECT key,value FROM workspace_meta").fetchall())

    def test_a_new_local_file_records_when_it_was_created_and_is_empty(self):
        workspace = self.open(first_creation=True)
        rows = self.rows(workspace)
        self.assertEqual(sorted(rows), ["createdAt"])
        self.assertTrue(rows["createdAt"].endswith("+00:00"))
        self.assertEqual(workspace.state()["state"], service.EMPTY)

    def test_reopening_keeps_the_stamp_and_never_overwrites_it(self):
        with mock.patch.object(service, "now", return_value=STAMP):
            self.open(first_creation=True)
        reopened = self.open()
        self.assertEqual(self.rows(reopened), {"createdAt": STAMP})
        again = self.open(first_creation=True)
        self.assertEqual(self.rows(again), {"createdAt": STAMP})

    def test_memory_and_a_database_without_the_flag_get_no_row(self):
        memory = Workspace(":memory:")
        self.addCleanup(memory.db.close)
        self.assertEqual(self.rows(memory), {})
        self.assertEqual(self.rows(self.open()), {})
        self.assertEqual(self.rows(self.open(first_creation=True, path=":memory:")), {})

    def test_starting_twice_on_one_database_stamps_once_and_tenancy_stamps_nothing(self):
        database = None
        for _ in range(2):
            node = Node(self, tenancy=False, configured=False, environment={})
            node.stop()
            database = node.dir / "workspace.db"
        self.assertEqual(sorted(meta(database)), ["createdAt"])
        first = meta(database)["createdAt"]
        tenanted = Node(self, tenancy=True, configured=False, environment={})
        self.assertNotIn("createdAt", meta(tenanted.dir / "workspace.db") or {})
        self.assertEqual(meta(database)["createdAt"], first)

    def test_restore_keeps_the_creation_time_and_marks_the_restore(self):
        with mock.patch.object(service, "now", return_value=STAMP):
            workspace = self.open(first_creation=True)
        archive = workspace.backup()
        with mock.patch.object(service, "now", return_value="2026-01-02T00:00:00+00:00"):
            workspace.restore_backup(archive, 0)
        self.assertEqual(self.rows(workspace), {"createdAt": STAMP, "restoredAt": "2026-01-02T00:00:00+00:00"})

    def test_a_second_restore_updates_the_marker_and_a_refused_one_writes_nothing(self):
        workspace = self.open()
        archive = workspace.backup()
        with mock.patch.object(service, "now", return_value="2026-01-02T00:00:00+00:00"):
            workspace.restore_backup(archive, workspace.state()["revision"])
        with mock.patch.object(service, "now", return_value="2026-01-03T00:00:00+00:00"):
            workspace.restore_backup(archive, workspace.state()["revision"])
        self.assertEqual(self.rows(workspace), {"restoredAt": "2026-01-03T00:00:00+00:00"})
        with mock.patch.object(service, "now", return_value="2026-01-04T00:00:00+00:00"):
            with self.assertRaises(DomainError):
                workspace.restore_backup(dict(archive, research=[{"id": "bad"}]), workspace.state()["revision"])
        self.assertEqual(self.rows(workspace), {"restoredAt": "2026-01-03T00:00:00+00:00"})

    def test_metric_1_counts_a_restored_archive_as_unmeasured(self):
        def archive(**rows):
            return dict(rows, audit=[], state={"revision": 0, "state": service.EMPTY}, snapshots=[])
        now = metrics.moment(STAMP) + datetime.timedelta(days=2)
        both = metrics.activation_outcome(archive(created_at=STAMP, restored_at=STAMP), now)
        self.assertEqual(both, ("unknown", metrics.RESTORED_ARCHIVE))
        restored = metrics.activation_outcome(archive(restored_at=STAMP), now)
        self.assertEqual(restored, ("unknown", metrics.RESTORED_ARCHIVE))
        neither = metrics.activation_outcome(archive(), now)
        self.assertEqual(neither, ("unknown", metrics.CREATION_NOT_RECORDED))
        created = metrics.activation_outcome(archive(created_at=STAMP), now)
        self.assertNotEqual(created, ("unknown", metrics.RESTORED_ARCHIVE))

    def test_open_and_upgrade_never_write_the_restore_marker(self):
        self.open(first_creation=True)
        reopened = self.open(migrate=False)
        self.assertNotIn("restoredAt", self.rows(reopened))
        upgraded = self.open(migrate=True)
        self.assertNotIn("restoredAt", self.rows(upgraded))

    def test_a_hosted_import_writes_no_creation_time(self):
        node = Node(self, environment={"AERION_ADMIN_TOKEN": "admin-" + "0123456789abcdef" * 2})
        claimed = node.call("POST", "/api/session/claim",
                            body=dict(name="Hugo", email="owner@example.com", workspaceName="主档案"))
        self.assertEqual(claimed.status, 200, claimed.raw)
        archive = Workspace(":memory:").backup()
        imported = node.call("POST", "/api/workspaces/import", body={"name": "imported", "archive": archive},
                             token=claimed.json()["token"])
        self.assertEqual(imported.status, 200, imported.raw)
        files = sorted(node.dir.rglob("*.db"))
        self.assertTrue(files)
        for path in files:
            self.assertNotIn("createdAt", meta(path) or {}, path)

    def test_the_stamps_are_in_no_export_backup_or_state(self):
        with mock.patch.object(service, "now", return_value=STAMP):
            workspace = self.open(first_creation=True)
            workspace.restore_backup(workspace.backup(), 0)
        stamps = list(self.rows(workspace).values())
        export = service.write_export(self.path.parent, "export.json", workspace.backup())
        bodies = [workspace.backup(), workspace.state(), json.loads(export.read_text())]
        for body in bodies:
            text = json.dumps(body, default=str)
            for key in KEYS + tuple(stamps):
                self.assertNotIn(key, text)
        schema = (Path(__file__).resolve().parent.parent / "schema" / "archive.json").read_text()
        for key in KEYS:
            self.assertNotIn(key, schema)


if __name__ == "__main__":
    unittest.main()
