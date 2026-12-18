import hashlib
import json
import tempfile
import unittest
from pathlib import Path

from schema_runtime import SCHEMA_VERSION
from service import EMPTY, Workspace
from sync import CONTENT_FIELDS, SyncError


def archive(flights):
    return {"version": SCHEMA_VERSION, "flights": flights, "missions": [], "audit": []}


def leg(ident="f1", note="outbound", **extra):
    row = {"id": ident, "date": "2025-03-01", "from": "SFO", "to": "PVG",
           "status": "flown", "note": note}
    row.update(extra)
    return row


def run(workspace, flights, revision):
    return workspace.save(archive(flights), revision)


class SyncTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.counter = 0

    def workspace(self, name=None):
        self.counter += 1
        path = Path(self.directory.name) / (name or ("w%d.db" % self.counter))
        workspace = Workspace(str(path))
        self.addCleanup(lambda: workspace.close())
        return workspace

    def pair(self):
        """Two devices that already share an empty workspace epoch."""
        left, right = self.workspace("left.db"), self.workspace("right.db")
        right.merge_sync(left.sync_bundle(0))
        return left, right

    def tick(self, workspace, seconds):
        workspace.sync.clock = lambda: seconds

    def note(self, workspace):
        return workspace.state()["state"]["flights"][0]["note"]

    # ------------------------------------------------------------- basics
    def test_fresh_workspace_has_device_epoch_and_no_ops(self):
        workspace = self.workspace()
        status = workspace.sync_status()
        self.assertRegex(status["deviceId"], r"^dev_[a-f0-9]{32}$")
        self.assertRegex(status["epoch"], r"^ep_[a-f0-9]{32}$")
        self.assertEqual(status["ops"], 0)
        self.assertEqual(status["cursor"], 0)
        bundle = workspace.sync_bundle(0)
        self.assertEqual(bundle["format"], "aerion-sync-v1")
        self.assertEqual(bundle["ops"], [])
        self.assertFalse(bundle["more"])

    def test_bootstrap_gives_existing_archive_a_first_operation(self):
        workspace = self.workspace()
        workspace.db.execute("DELETE FROM sync_ops")
        workspace.db.execute("DELETE FROM sync_fields")
        workspace.db.execute("DELETE FROM sync_entities")
        workspace.db.execute("UPDATE sync_meta SET value='0' WHERE key='bootstrapped'")
        state = archive([leg("old", updatedAt="2024-05-01T10:00:00+00:00")])
        workspace.db.execute("UPDATE state SET revision=1,body=? WHERE id=1", (json.dumps(state),))
        workspace.close()

        reopened = Workspace(str(Path(self.directory.name) / ("w%d.db" % self.counter)))
        self.addCleanup(reopened.close)
        self.assertEqual(reopened.sync_status()["ops"], 1)
        op = reopened.sync_bundle(0)["ops"][0]
        self.assertEqual(op["flightId"], "old")
        self.assertEqual(op["at"], "2024-05-01T10:00:00+00:00")
        self.assertTrue(op["complete"])
        self.assertEqual(set(op["fields"]) & {"from", "to", "date"}, {"from", "to", "date"})

    def test_local_ops_are_field_level_and_deletes_are_tombstones(self):
        workspace = self.workspace()
        first = run(workspace, [leg()], 0)
        bundle = workspace.sync_bundle(0)
        self.assertEqual(len(bundle["ops"]), 1)
        self.assertTrue(bundle["ops"][0]["complete"])

        flight = dict(first["state"]["flights"][0], note="edited")
        run(workspace, [flight], first["revision"])
        bundle = workspace.sync_bundle(0)
        self.assertEqual(len(bundle["ops"]), 2)
        self.assertEqual(bundle["ops"][1]["fields"], {"note": "edited"})
        self.assertFalse(bundle["ops"][1]["complete"])

        unchanged = run(workspace, [dict(flight)], first["revision"] + 1)
        self.assertEqual(len(workspace.sync_bundle(0)["ops"]), 2)

        run(workspace, [], unchanged["revision"])
        bundle = workspace.sync_bundle(0)
        self.assertEqual(bundle["ops"][-1]["kind"], "delete")
        self.assertEqual(workspace.state()["state"]["flights"], [])

    def test_merge_is_idempotent(self):
        left, right = self.pair()
        run(left, [leg()], 0)
        bundle = left.sync_bundle(0)
        first = right.merge_sync(bundle)
        self.assertEqual(first["applied"], 1)
        self.assertTrue(first["stateChanged"])
        second = right.merge_sync(bundle)
        self.assertEqual(second["applied"], 0)
        self.assertEqual(second["skipped"], 1)
        self.assertFalse(second["stateChanged"])
        self.assertEqual(len(right.state()["state"]["flights"]), 1)

    # ------------------------------------------------------------- merging
    def test_merge_preserves_memory_and_entity_facts(self):
        left, right = self.pair()
        self.tick(left, 1000.0)
        self.tick(right, 1000.0)
        initial = dict(archive([leg()]), memory=[
            {"id": "m1", "kind": "home_airport", "value": "PVG", "source": {"kind": "user"},
             "updatedAt": "2026-12-18T10:00:00Z"}], entityFacts=[
            {"id": "ef1", "kind": "airline", "entity": "QT", "field": "alliance", "value": "SkyTeam",
             "validFrom": "2010-01-01", "validTo": "2019-12-31", "source": {"kind": "user"}}])
        first = left.save(initial, 0)
        right.merge_sync(left.sync_bundle(0))
        current = right.state()
        self.assertEqual(current["state"]["flights"][0]["id"], "f1")
        self.tick(right, 1002.0)
        right.save(dict(current["state"], flights=[dict(current["state"]["flights"][0], note="right edit")],
                        memory=[{"id": "m2", "kind": "budget", "value": "5000", "source": {"kind": "user"},
                                 "updatedAt": "2026-12-18T10:01:00Z"}]), current["revision"])
        self.tick(left, 1001.0)
        left.merge_sync(right.sync_bundle(0))
        for workspace, memory_id in ((left, "m1"), (right, "m2")):
            final = workspace.state()["state"]
            self.assertEqual(final["flights"][0]["note"], "right edit")
            self.assertEqual([item["id"] for item in final["memory"]], [memory_id])
            self.assertEqual([item["id"] for item in final["entityFacts"]], ["ef1"] if workspace is left else [])

    def test_two_devices_merge_independent_fields(self):
        left, right = self.pair()
        self.tick(left, 1000.0)
        self.tick(right, 1000.0)
        first = run(left, [leg(seat="1A")], 0)
        right.merge_sync(left.sync_bundle(0))
        self.tick(left, 1001.0)
        run(left, [dict(first["state"]["flights"][0], seat="2B")], first["revision"])
        self.tick(right, 1002.0)
        current = right.state()
        run(right, [dict(current["state"]["flights"][0], note="from the other device")],
            current["revision"])

        right.merge_sync(left.sync_bundle(0))
        left.merge_sync(right.sync_bundle(0))
        for workspace in (left, right):
            flights = workspace.state()["state"]["flights"]
            self.assertEqual(len(flights), 1)
            self.assertEqual(flights[0]["seat"], "2B")
            self.assertEqual(flights[0]["note"], "from the other device")

    def test_losing_value_is_kept_and_can_be_restored(self):
        left, right = self.pair()
        self.tick(left, 1000.0)
        self.tick(right, 1000.0)
        first = run(left, [leg(note="base")], 0)
        right.merge_sync(left.sync_bundle(0))
        self.tick(left, 1001.0)
        run(left, [dict(first["state"]["flights"][0], note="left edit")], first["revision"])
        self.tick(right, 1002.0)
        current = right.state()
        run(right, [dict(current["state"]["flights"][0], note="right edit")], current["revision"])

        left.merge_sync(right.sync_bundle(0))
        self.assertEqual(self.note(left), "right edit")
        conflicts = left.sync_status()["conflicts"]
        self.assertEqual(len(conflicts), 1)
        conflict = conflicts[0]
        self.assertEqual(conflict["field"], "note")
        self.assertEqual(conflict["local"], "left edit")
        self.assertEqual(conflict["remote"], "right edit")
        self.assertEqual(conflict["winner"], "remote")
        self.assertIsNone(conflict["resolved"])

        restored = left.resolve_sync_conflict(conflict["id"], "restore")
        self.assertEqual(restored["resolved"], "restored")
        self.assertEqual(self.note(left), "left edit")
        self.assertEqual(left.sync_status()["conflicts"][0]["resolved"], "restored")
        with self.assertRaises(SyncError):
            left.resolve_sync_conflict(conflict["id"], "restore")

    def test_newer_tombstone_beats_a_stale_edit(self):
        left, right = self.pair()
        self.tick(left, 1000.0)
        self.tick(right, 1000.0)
        first = run(left, [leg(note="base")], 0)
        right.merge_sync(left.sync_bundle(0))

        self.tick(right, 1001.0)
        current = right.state()
        run(right, [dict(current["state"]["flights"][0], note="stale edit")], current["revision"])
        self.tick(left, 1002.0)
        current = left.state()
        run(left, [], current["revision"])

        left.merge_sync(right.sync_bundle(0))
        self.assertEqual(left.state()["state"]["flights"], [])
        record = [row for row in left.sync_status()["conflicts"] if row["field"] == "__record__"]
        self.assertTrue(record)
        self.assertEqual(record[0]["winner"], "local")

        right.merge_sync(left.sync_bundle(0))
        self.assertEqual(right.state()["state"]["flights"], [])

    def test_epoch_mismatch_is_rejected_but_a_fresh_device_adopts(self):
        left, other = self.workspace("left.db"), self.workspace("other.db")
        run(left, [leg()], 0)
        run(other, [leg("other", date="2025-04-01", from_="SFO")], 0)
        with self.assertRaises(SyncError) as raised:
            other.merge_sync(left.sync_bundle(0))
        self.assertEqual(raised.exception.status, 409)

        fresh = self.workspace("fresh.db")
        fresh.merge_sync(left.sync_bundle(0))
        self.assertEqual(fresh.sync_status()["epoch"], left.sync_status()["epoch"])
        self.assertEqual(len(fresh.state()["state"]["flights"]), 1)

    def test_offline_duplicate_identity_folds_onto_one_flight(self):
        left, right = self.pair()
        self.tick(left, 1000.0)
        self.tick(right, 1001.0)
        run(left, [leg("left-id", note="left")], 0)
        run(right, [leg("right-id", note="right")], 0)

        right.merge_sync(left.sync_bundle(0))
        left.merge_sync(right.sync_bundle(0))
        for workspace in (left, right):
            flights = workspace.state()["state"]["flights"]
            self.assertEqual(len(flights), 1)
            self.assertEqual(flights[0]["note"], "right")
        self.assertEqual(left.state()["state"]["flights"][0]["id"],
                         right.state()["state"]["flights"][0]["id"])

    def test_device_id_breaks_timestamp_ties(self):
        left, right = self.pair()
        self.tick(left, 1000.0)
        self.tick(right, 1000.0)
        first = run(left, [leg(note="base")], 0)
        right.merge_sync(left.sync_bundle(0))
        self.tick(left, 1005.0)
        self.tick(right, 1005.0)
        run(left, [dict(first["state"]["flights"][0], note="left")], first["revision"])
        current = right.state()
        run(right, [dict(current["state"]["flights"][0], note="right")], current["revision"])

        right.merge_sync(left.sync_bundle(0))
        left.merge_sync(right.sync_bundle(0))
        expected = "left" if left.sync_status()["deviceId"] > right.sync_status()["deviceId"] else "right"
        self.assertEqual(self.note(left), expected)
        self.assertEqual(self.note(right), expected)

    # ----------------------------------------------------------- validation
    def test_invalid_bundles_are_rejected(self):
        left, right = self.pair()
        run(left, [leg()], 0)
        bundle = left.sync_bundle(0)
        cases = []
        bad = json.loads(json.dumps(bundle)); bad["format"] = "other"; cases.append(bad)
        bad = json.loads(json.dumps(bundle)); bad["epoch"] = "nope"; cases.append(bad)
        bad = json.loads(json.dumps(bundle)); bad["ops"] = {}; cases.append(bad)
        bad = json.loads(json.dumps(bundle)); bad["ops"][0]["fields"] = {"token": "x"}; cases.append(bad)
        bad = json.loads(json.dumps(bundle)); bad["ops"][0]["at"] = "not a time"; cases.append(bad)
        bad = json.loads(json.dumps(bundle)); bad["ops"][0]["opId"] = "forged"; cases.append(bad)
        bad = json.loads(json.dumps(bundle)); bad["ops"][0]["fields"] = {"note": "x" * 5000}; cases.append(bad)
        for case in cases:
            with self.assertRaises(SyncError):
                right.merge_sync(case)
        self.assertEqual(right.state()["state"]["flights"], [])
        self.assertEqual(right.sync_status()["ops"], 0)

    # --------------------------------------------------------------- peers
    def test_pairing_token_is_hashed_scoped_and_revocable(self):
        workspace = self.workspace()
        issued = workspace.sync_create_peer("laptop")
        token = issued["token"]
        self.assertTrue(token.startswith("aer1p_"))
        self.assertNotEqual(issued["id"], token)
        row = workspace.db.execute("SELECT digest FROM sync_peers WHERE id=?", (issued["id"],)).fetchone()
        self.assertEqual(row["digest"], hashlib.sha256(token.encode()).hexdigest())
        self.assertNotIn(token, row["digest"])

        self.assertEqual(workspace.authenticate_sync_peer(token)["id"], issued["id"])
        self.assertIsNone(workspace.authenticate_sync_peer("aer1p_wrong"))
        self.assertEqual(len(workspace.sync_peers()), 1)
        workspace.sync_revoke_peer(issued["id"])
        self.assertIsNone(workspace.authenticate_sync_peer(token))
        self.assertTrue(workspace.sync_peers()[0]["revoked"])
        with self.assertRaises(SyncError):
            workspace.sync_revoke_peer(issued["id"])

    def test_bundle_does_not_carry_private_metadata(self):
        left, _ = self.pair()
        run(left, [leg(note="private note")], 0)
        text = json.dumps(left.sync_bundle(0))
        self.assertNotIn("aer1s_", text)
        self.assertNotIn("aer1p_", text)
        self.assertIn("private note", text)  # notes are part of the archive being replicated


if __name__ == "__main__":
    unittest.main()
