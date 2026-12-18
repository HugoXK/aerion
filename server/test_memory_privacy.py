"""Deletion leaves no residual personal memory on the node side.

Author: HugoXK. Python standard library only.
"""
import sqlite3
import unittest


class MemorySnapshotPrivacyTests(unittest.TestCase):
    def test_previous_snapshot_never_contains_cleared_memory_or_entity_facts(self):
        from test_github_routes import Node

        node = Node(self, tenancy=True)
        claimed = node.call("POST", "/api/session/claim",
                            body={"name": "Hugo", "email": "owner@example.com", "workspaceName": "Archive"})
        self.assertEqual(claimed.status, 200, claimed.raw)
        token = claimed.json()["token"]
        archive = {
            "version": 8, "missions": [], "flights": [],
            "memory": [{"id": "m-secret", "kind": "budget", "value": "SECRET-BUDGET",
                        "source": {"kind": "user", "ref": "settings"},
                        "updatedAt": "2026-12-18T10:00:00Z"}],
            "entityFacts": [{"id": "f-secret", "kind": "airline", "entity": "QT", "field": "alliance",
                             "value": "SecretAlliance", "validFrom": "2020-01-01",
                             "source": {"kind": "user"}}],
        }
        saved = node.call("POST", "/api/state", body={"revision": 0, "state": archive}, token=token)
        self.assertEqual(saved.status, 200, saved.raw)
        cleared = dict(archive, memory=[], entityFacts=[])
        saved = node.call("POST", "/api/state", body={"revision": 1, "state": cleared}, token=token)
        self.assertEqual(saved.status, 200, saved.raw)
        self.assertEqual(saved.json()["state"]["memory"], [])
        self.assertEqual(saved.json()["state"]["entityFacts"], [])

        previous = node.call("GET", "/api/previous", token=token)
        self.assertEqual(previous.status, 200, previous.raw)
        raw = previous.raw.decode("utf-8")
        self.assertNotIn("SECRET-BUDGET", raw)
        self.assertNotIn("SecretAlliance", raw)
        self.assertEqual(previous.json()["state"].get("memory", []), [])
        self.assertEqual(previous.json()["state"].get("entityFacts", []), [])

        databases = list(node.dir.rglob("*.db"))
        snapshots = []
        for path in databases:
            db = sqlite3.connect(path)
            try:
                rows = db.execute("SELECT body FROM snapshots").fetchall()
            except sqlite3.OperationalError:
                continue
            finally:
                db.close()
            snapshots.extend(row[0] for row in rows)
        self.assertTrue(snapshots, "the save path retains a previous snapshot row")
        self.assertTrue(all("SECRET-BUDGET" not in body and "SecretAlliance" not in body for body in snapshots))
