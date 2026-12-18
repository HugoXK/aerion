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


def collection_archive(flights=None, **collections):
    state = archive(flights or [])
    for key in ("artifacts", "drafts", "assertions", "changeSets"):
        state[key] = collections.get(key, [])
    return state


def artifact(ident="art1", **extra):
    row = {"id": ident, "kind": "text", "receivedAt": "2026-01-01T09:00:00Z",
           "note": "receipt"}
    row.update(extra)
    return row


def draft(ident="d1", **extra):
    row = {"id": ident, "status": "draft", "text": "PVG to HND",
           "createdAt": "2026-01-01T10:00:00Z", "updatedAt": "2026-01-02T11:30:00Z"}
    row.update(extra)
    return row


def assertion(ident="as1", evidence=None, **extra):
    row = {"id": ident, "subject": "flight:1", "field": "seat", "value": "1A",
           "verdict": "user_confirmed", "evidenceIds": evidence or ["art1"]}
    row.update(extra)
    return row


def change_set(ident="cs1", items=None, **extra):
    row = {"id": ident, "author": "traveller", "status": "proposed",
           "idempotencyKey": (ident + "0" * 64)[:64],
           "createdAt": "2026-01-01T10:00:00Z", "updatedAt": "2026-01-01T10:00:00Z",
           "items": items or [{"changes": [{"field": "seat", "to": "1A"}],
                               "evidenceIds": ["art1"]}]}
    row.update(extra)
    return row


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

    # ----------------------------------------------------------- collections
    def collections(self, workspace):
        state = workspace.state()["state"]
        return {key: state[key] for key in ("artifacts", "drafts", "assertions", "changeSets")}

    def test_draft_and_collections_sync_with_timestamps(self):
        left, right = self.pair()
        self.tick(left, 1000.0)
        self.tick(right, 1000.0)
        state = collection_archive(
            [leg()], artifacts=[artifact()], drafts=[draft()], assertions=[assertion()],
            changeSets=[change_set(items=[
                {"draftId": "d1", "changes": [{"field": "seat", "to": "2B"}],
                 "evidenceIds": ["art1"]}])])
        first = left.save(state, 0)
        bundle = left.sync_bundle(0)
        self.assertEqual(bundle["collections"],
                         {"drafts": 1, "assertions": 1, "artifacts": 1, "changeSets": 1})
        self.assertEqual([op["collection"] for op in bundle["ops"]],
                         ["artifacts", "flights", "drafts", "assertions", "changeSets"])
        self.assertTrue(all("itemId" in op and "itemKey" in op
                            for op in bundle["ops"] if op["collection"] != "flights"))
        merged = right.merge_sync(bundle)
        self.assertGreaterEqual(merged["applied"], 4)
        self.assertEqual(merged["conflicts"], 0)
        right_state = right.state()["state"]
        recorded = next(row for row in first["state"]["drafts"] if row["id"] == "d1")
        self.assertEqual(right_state["drafts"], [recorded])
        self.assertEqual(right_state["drafts"][0]["createdAt"], "2026-01-01T10:00:00Z")
        self.assertEqual(right_state["drafts"][0]["updatedAt"], "2026-01-02T11:30:00Z")
        self.assertEqual(right_state["artifacts"], first["state"]["artifacts"])
        self.assertEqual(right_state["assertions"], first["state"]["assertions"])
        self.assertEqual(right_state["changeSets"], first["state"]["changeSets"])
        self.assertEqual(right.sync_status()["collections"],
                         {"drafts": 1, "assertions": 1, "artifacts": 1, "changeSets": 1})
        replay = right.merge_sync(bundle)
        self.assertEqual(replay["applied"], 0)
        self.assertEqual(replay["skipped"], len(bundle["ops"]))
        self.assertFalse(replay["stateChanged"])
        self.assertEqual(self.collections(right), self.collections(left))

    def test_draft_edit_merges_and_tombstones_remove_each_collection(self):
        left, right = self.pair()
        self.tick(left, 1000.0)
        self.tick(right, 1000.0)
        state = collection_archive(
            [], artifacts=[artifact()], drafts=[draft()], assertions=[assertion()],
            changeSets=[change_set(items=[
                {"draftId": "d1", "changes": [{"field": "seat", "to": "2B"}],
                 "evidenceIds": ["art1"]}])])
        left.save(state, 0)
        right.merge_sync(left.sync_bundle(0))

        self.tick(left, 1001.0)
        current = left.state()
        edited = dict(current["state"])
        edited["drafts"] = [dict(edited["drafts"][0], text="edited on left",
                                 updatedAt="2026-01-03T12:00:00Z")]
        left.save(edited, current["revision"])
        right.merge_sync(left.sync_bundle(0))
        self.assertEqual(right.state()["state"]["drafts"][0]["text"], "edited on left")
        self.assertEqual(right.state()["state"]["drafts"][0]["updatedAt"],
                         "2026-01-03T12:00:00Z")

        for collection in ("changeSets", "assertions", "drafts", "artifacts"):
            self.tick(left, 1002.0 + len(collection))
            before = left.state()
            next_state = dict(before["state"])
            next_state[collection] = []
            left.save(next_state, before["revision"])
            right.merge_sync(left.sync_bundle(0))
            self.assertEqual(right.state()["state"][collection], [],
                             "%s tombstone clears the second device" % collection)
        self.assertEqual(right.state()["state"]["changeSets"], [])

    def test_unresolved_references_are_reported_then_resolve_when_evidence_arrives(self):
        left, right = self.pair()
        self.tick(left, 1000.0)
        self.tick(right, 1000.0)
        state = collection_archive(
            [leg()], artifacts=[artifact()], drafts=[draft(artifactIds=["art1"])],
            assertions=[assertion()],
            changeSets=[change_set(items=[
                {"draftId": "d1", "changes": [{"field": "seat", "to": "2B"}],
                 "evidenceIds": ["art1"]}])])
        left.save(state, 0)
        full = left.sync_bundle(0)
        without_artifacts = json.loads(json.dumps(full))
        without_artifacts["ops"] = [op for op in without_artifacts["ops"]
                                    if op["collection"] != "artifacts"]
        first = right.merge_sync(without_artifacts)
        self.assertGreaterEqual(first["conflicts"], 3)
        loaded = right.state()["state"]
        self.assertEqual(loaded["artifacts"], [])
        self.assertEqual(loaded["drafts"], [])
        self.assertEqual(loaded["assertions"], [])
        self.assertEqual(loaded["changeSets"], [])
        conflicts = right.sync_status()["conflicts"]
        references = [row for row in conflicts if row["field"] == "__reference__"]
        self.assertEqual(len(references), 4)
        self.assertTrue(all(row["resolved"] is None for row in references))
        self.assertTrue(all(row["restorable"] is False for row in references))

        only_artifacts = json.loads(json.dumps(full))
        only_artifacts["ops"] = [op for op in only_artifacts["ops"]
                                 if op["collection"] == "artifacts"]
        second = right.merge_sync(only_artifacts)
        self.assertTrue(second["stateChanged"])
        resolved = right.state()["state"]
        self.assertEqual(len(resolved["artifacts"]), 1)
        self.assertEqual(len(resolved["drafts"]), 1)
        self.assertEqual(len(resolved["assertions"]), 1)
        self.assertEqual(len(resolved["changeSets"]), 1)
        self.assertTrue(all(row["resolved"] is not None for row in
                            right.sync_status()["conflicts"]
                            if row["field"] == "__reference__"))

        ordered_left = self.workspace("ordered-left.db")
        ordered_right = self.workspace("ordered-right.db")
        ordered_left.save(state, 0)
        reversed_bundle = json.loads(json.dumps(ordered_left.sync_bundle(0)))
        reversed_bundle["ops"] = list(reversed(reversed_bundle["ops"]))
        merged = ordered_right.merge_sync(reversed_bundle)
        self.assertEqual(merged["conflicts"], 0)
        final = ordered_right.state()["state"]
        for key in ("artifacts", "drafts", "assertions", "changeSets"):
            self.assertEqual(len(final[key]), 1, key + " resolves after ordering")

    def test_change_set_arrives_as_proposal_and_stale_base_is_a_conflict(self):
        left, right = self.pair()
        self.tick(left, 1000.0)
        self.tick(right, 1000.0)
        first = run(left, [leg("f1", seat="1A")], 0)
        right.merge_sync(left.sync_bundle(0))
        current = right.state()
        self.assertEqual(current["state"]["flights"][0]["revision"], 1)

        proposal = collection_archive(
            first["state"]["flights"],
            changeSets=[change_set("cs1", items=[
                {"legId": "f1", "base": 1,
                 "changes": [{"field": "seat", "to": "2B"}]}])])
        left.save(proposal, first["revision"])
        result = right.merge_sync(left.sync_bundle(0))
        self.assertEqual(result["conflicts"], 0)
        arrived = right.state()["state"]
        self.assertEqual(arrived["flights"][0]["seat"], "1A",
                         "a proposal never writes a leg")
        self.assertEqual(len(arrived["changeSets"]), 1)
        self.assertEqual(arrived["changeSets"][0]["status"], "proposed")

        current = right.state()
        edited = dict(current["state"])
        edited["flights"] = [dict(edited["flights"][0], seat="1C", revision=2)]
        right.save(edited, current["revision"])
        second_proposal = collection_archive(
            left.state()["state"]["flights"],
            changeSets=[change_set("cs2", items=[
                {"legId": "f1", "base": 1,
                 "changes": [{"field": "seat", "to": "3C"}]}])])
        left.save(second_proposal, left.state()["revision"])
        stale = right.merge_sync(left.sync_bundle(0))
        self.assertGreaterEqual(stale["conflicts"], 1)
        state = right.state()["state"]
        self.assertEqual(state["flights"][0]["seat"], "1C")
        self.assertEqual({row["id"] for row in state["changeSets"]}, {"cs1", "cs2"})
        base_conflicts = [row for row in right.sync_status()["conflicts"]
                          if row["field"] == "__base__"]
        self.assertEqual(len(base_conflicts), 1)
        self.assertEqual(base_conflicts[0]["collection"], "changeSets")
        self.assertEqual(base_conflicts[0]["local"], {"legId": "f1", "revision": 2})
        self.assertEqual(base_conflicts[0]["remote"], {"legId": "f1", "base": 1})
        self.assertFalse(base_conflicts[0]["restorable"])

    def test_two_device_replay_never_drops_a_collection(self):
        left, right = self.pair()
        self.tick(left, 1000.0)
        self.tick(right, 1000.0)
        base_state = collection_archive(
            [leg()], artifacts=[artifact("art1")],
            drafts=[draft("d1", artifactIds=["art1"])],
            assertions=[assertion("as1", evidence=["art1"])],
            changeSets=[change_set("cs1", items=[
                {"draftId": "d1", "changes": [{"field": "seat", "to": "2B"}],
                 "evidenceIds": ["art1"]}])])
        left.save(base_state, 0)
        right.merge_sync(left.sync_bundle(0))
        self.assertEqual(self.collections(right), self.collections(left))

        self.tick(right, 1001.0)
        current = right.state()
        added = dict(current["state"])
        added["artifacts"] = list(added["artifacts"]) + [artifact("art2")]
        added["drafts"] = list(added["drafts"]) + [
            draft("d2", artifactIds=["art2"], createdAt="2026-01-04T08:00:00Z",
                  updatedAt="2026-01-04T08:00:00Z")]
        added["assertions"] = list(added["assertions"]) + [
            assertion("as2", evidence=["art2"], value="2B")]
        added["changeSets"] = list(added["changeSets"]) + [
            change_set("cs2", items=[
                {"draftId": "d2", "changes": [{"field": "seat", "to": "2B"}],
                 "evidenceIds": ["art2"]}])]
        right.save(added, current["revision"])
        left.merge_sync(right.sync_bundle(0))
        right.merge_sync(left.sync_bundle(0))
        left.merge_sync(right.sync_bundle(0))
        expected = {"artifacts": {"art1", "art2"}, "drafts": {"d1", "d2"},
                    "assertions": {"as1", "as2"}, "changeSets": {"cs1", "cs2"}}
        for workspace in (left, right):
            for collection, ids in expected.items():
                got = {row["id"] for row in workspace.state()["state"][collection]}
                self.assertEqual(got, ids, collection + " survives replay")
        self.assertEqual(self.collections(left), self.collections(right))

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
