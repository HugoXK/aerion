import io
import json
import os
import sqlite3
import tempfile
import unittest
from pathlib import Path

from oplog import emit
from readiness import Readiness
from schema_runtime import SCHEMA_VERSION
from service import EMPTY, Workspace


class ReadinessTests(unittest.TestCase):
    def test_probe_fails_closed_until_ready(self):
        clock = iter([100.0, 101.5, 102.0, 103.0, 104.0])
        readiness = Readiness(clock=lambda: next(clock))
        status, body = readiness.probe()
        self.assertEqual(status, 503)
        self.assertEqual(body["stage"], "starting")
        readiness.migrate(SCHEMA_VERSION)
        status, body = readiness.probe()
        self.assertEqual(status, 503)
        self.assertEqual(body["stage"], "migrating")
        readiness.mark_ready(SCHEMA_VERSION, 1)
        status, body = readiness.probe()
        self.assertEqual(status, 200)
        self.assertEqual(body["status"], "ready")
        self.assertEqual(body["migrationsApplied"], 1)
        self.assertIn("readySeconds", body)

    def test_failure_stays_unready_and_keeps_a_typed_code(self):
        readiness = Readiness()
        readiness.fail("unsupported_future_version")
        status, body = readiness.probe()
        self.assertEqual(status, 503)
        self.assertEqual(body["stage"], "failed")
        self.assertEqual(body["error"], "unsupported_future_version")


class OplogTests(unittest.TestCase):
    def test_only_allow_listed_fields_are_written(self):
        stream = io.StringIO()
        emit("boot.ready", stream=stream, schema=SCHEMA_VERSION, port=4174,
             token="super-secret", notes="PRIVATE_MARKER", route="/api/state")
        record = json.loads(stream.getvalue())
        self.assertEqual(record["event"], "boot.ready")
        self.assertEqual(record["schema"], SCHEMA_VERSION)
        self.assertEqual(record["route"], "/api/state")
        self.assertNotIn("token", record)
        self.assertNotIn("notes", record)
        self.assertNotIn("PRIVATE_MARKER", stream.getvalue())

    def test_long_values_are_truncated(self):
        stream = io.StringIO()
        emit("request.error", stream=stream, route="/" + "a" * 500)
        self.assertLessEqual(len(json.loads(stream.getvalue())["route"]), 80)


class MigrationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.path = Path(self.temp.name) / "workspace.db"

    def tearDown(self):
        self.temp.cleanup()

    def legacy(self, version, state):
        connection = sqlite3.connect(self.path)
        connection.executescript("""
        CREATE TABLE schema_version(version INTEGER PRIMARY KEY);
        CREATE TABLE state(id INTEGER PRIMARY KEY CHECK(id=1),revision INTEGER NOT NULL,body TEXT NOT NULL);
        """)
        connection.execute("INSERT INTO schema_version VALUES(?)", (version,))
        connection.execute("INSERT INTO state VALUES(1,1,?)", (json.dumps(state),))
        connection.commit()
        connection.close()

    def test_deferred_migration_publishes_readiness(self):
        readiness = Readiness()
        workspace = Workspace(self.path, readiness=readiness, migrate=False)
        try:
            self.assertFalse(readiness.is_ready)
            self.assertEqual(readiness.stage, "starting")
            self.assertEqual(workspace.migrate(), 0)
            self.assertTrue(readiness.is_ready)
            self.assertEqual(readiness.schema_version, SCHEMA_VERSION)
            self.assertEqual(readiness.migrations_applied, 0)
        finally:
            workspace.close()

    def test_upgrade_writes_a_private_pre_migration_backup(self):
        self.legacy(1, {"version": 1, "missions": [], "flights": [
            {"id": "f1", "date": "2020-01-01", "from": "PVG", "to": "SFO",
             "airline": "MU", "aircraft": "B789", "number": "MU1"}
        ]})
        readiness = Readiness()
        workspace = Workspace(self.path, readiness=readiness)
        try:
            backups = list(Path(self.temp.name).glob("workspace.db.pre-migration-v1-*.db"))
            self.assertEqual(len(backups), 1)
            self.assertEqual(os.stat(backups[0]).st_mode & 0o777, 0o600)
            with sqlite3.connect(backups[0]) as backup:
                body = json.loads(backup.execute("SELECT body FROM state").fetchone()[0])
            self.assertEqual(body["version"], 1)
            self.assertEqual(workspace.state()["state"]["version"], SCHEMA_VERSION)
            self.assertTrue(readiness.is_ready)
            self.assertEqual(readiness.migrations_applied, 1)
        finally:
            workspace.close()

    def test_fresh_database_needs_no_backup(self):
        workspace = Workspace(self.path)
        try:
            self.assertEqual(list(Path(self.temp.name).glob("*.pre-migration-*.db")), [])
            self.assertEqual(workspace.state()["revision"], 0)
        finally:
            workspace.close()

    def test_lock_file_is_created_private(self):
        workspace = Workspace(self.path)
        try:
            lock = Path(self.temp.name) / "workspace.db.migration.lock"
            self.assertTrue(lock.is_file())
            self.assertEqual(os.stat(lock).st_mode & 0o777, 0o600)
        finally:
            workspace.close()

    def test_future_version_fails_readiness(self):
        self.legacy(SCHEMA_VERSION + 1, EMPTY)
        readiness = Readiness()
        with self.assertRaises(Exception):
            Workspace(self.path, readiness=readiness)
        self.assertEqual(readiness.stage, "failed")
        self.assertEqual(readiness.error, "SchemaError")


if __name__ == "__main__":
    unittest.main()
