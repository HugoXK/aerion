import json
import sqlite3
import tempfile
import threading
import time
import unittest
from pathlib import Path

from tenancy import Registry, TenancyError, require, RANK, SESSION_TTL, INVITE_TTL


class FakeWorkspace:
    def __init__(self, path):
        self.path = path
        Path(path).write_text("workspace")
        self.closed = False

    def close(self):
        self.closed = True


class WaitReportingLock:
    """Stands in for the registry lock and sets ``waiting`` when a thread that
    does not hold the lock asks for it, which is the moment it blocks."""

    def __init__(self, lock, waiting):
        self.lock = lock
        self.waiting = waiting
        self.owner = None
        self.depth = 0

    def acquire(self, blocking=True, timeout=-1):
        thread = threading.current_thread()
        if self.owner is not None and thread is not self.owner:
            self.waiting.set()
        taken = self.lock.acquire(blocking, timeout)
        if taken:
            self.owner = thread
            self.depth += 1
        return taken

    def release(self):
        self.lock.release()
        self.depth -= 1
        if self.depth == 0:
            self.owner = None

    def __enter__(self):
        self.acquire()
        return self

    def __exit__(self, *_):
        self.release()


class TenancyTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.dir = Path(self.temp.name)
        self.clock = [1_000_000.0]
        self.registry = Registry(
            self.dir / "control.db",
            workspace_dir=self.dir / "workspaces",
            exports_dir=self.dir / "exports",
            factory=FakeWorkspace,
            clock=lambda: self.clock[0],
        )
        self.legacy = self.dir / "workspace.db"
        self.workspace = self.registry.adopt(self.legacy)
        self.owner = self.registry.claim("Hugo", "owner@example.com", "我的档案")

    def tearDown(self):
        self.registry.close_all()
        self.temp.cleanup()

    def secret(self, token):
        return token.rsplit(".", 1)[1]

    def invite(self, email="friend@example.com", role="viewer"):
        return self.registry.invite(self.owner, self.workspace["id"], email, "Friend", role)

    def test_claim_creates_one_owner_and_a_hashed_session(self):
        self.assertEqual(self.owner["role"], "owner")
        self.assertEqual(self.owner["workspace"]["name"], "我的档案")
        with self.assertRaises(TenancyError) as first:
            self.registry.claim("Other", "other@example.com")
        self.assertEqual(first.exception.status, 409)
        # Only a SHA-256 digest is stored; the token itself is never persisted.
        raw = self.registry.db.execute("SELECT secret_hash FROM sessions").fetchall()
        self.assertEqual(len(raw), 1)
        self.assertNotIn(self.secret(self.owner["token"]), raw[0]["secret_hash"])
        self.assertNotIn(self.owner["token"], self.registry.control_path)
        control = Path(self.registry.control_path).read_text(errors="ignore")
        self.assertNotIn(self.secret(self.owner["token"]), control)

    def test_missing_wrong_and_expired_sessions_are_rejected(self):
        for token in (None, "", "aer1s_nope", "aer1s_missing_secret"):
            with self.assertRaises(TenancyError) as error:
                self.registry.authenticate(token)
            self.assertEqual(error.exception.status, 401)
        ident = self.owner["token"].split("_", 1)[1].split(".", 1)[0]
        forged = "aer1s_%s.%s" % (ident, "x" * 43)
        with self.assertRaises(TenancyError):
            self.registry.authenticate(forged)
        self.clock[0] += SESSION_TTL + 1
        with self.assertRaises(TenancyError) as expired:
            self.registry.authenticate(self.owner["token"])
        self.assertEqual(expired.exception.status, 401)

    def test_concurrent_settings_requests_keep_the_same_workspace_and_member(self):
        from concurrent.futures import ThreadPoolExecutor
        from threading import Barrier

        start = Barrier(6)

        def read_settings(_):
            start.wait(timeout=10)
            for _ in range(30):
                principal = self.registry.authenticate(self.owner["token"])
                self.assertEqual(principal["workspace"], self.owner["workspace"])
                self.assertEqual(principal["member"], self.owner["member"])
                self.assertEqual(principal["role"], "owner")
                self.registry.workspaces_for(principal)

        with ThreadPoolExecutor(max_workers=6) as pool:
            list(pool.map(read_settings, range(6)))

    def test_rotation_revokes_the_previous_token(self):
        rotated = self.registry.rotate(self.owner["token"])
        self.assertNotEqual(rotated["token"], self.owner["token"])
        self.registry.authenticate(rotated["token"])
        with self.assertRaises(TenancyError):
            self.registry.authenticate(self.owner["token"])
        self.assertTrue(self.registry.logout(rotated["token"]))
        with self.assertRaises(TenancyError):
            self.registry.authenticate(rotated["token"])
        self.assertFalse(self.registry.logout(rotated["token"]))

    def test_role_matrix_is_monotonic(self):
        self.assertEqual(RANK["owner"], 3)
        viewer = {"role": "viewer"}
        self.assertIs(require(viewer, "viewer"), viewer)
        with self.assertRaises(TenancyError) as denied:
            require(viewer, "editor")
        self.assertEqual(denied.exception.status, 403)
        with self.assertRaises(TenancyError) as anonymous:
            require({}, "viewer")
        self.assertEqual(anonymous.exception.status, 401)

    def test_invites_are_single_use_and_can_only_raise_a_role(self):
        invite = self.invite("viewer@example.com", "viewer")
        self.assertNotIn(self.secret(invite["token"]), Path(self.registry.control_path).read_text(errors="ignore"))
        member = self.registry.accept(invite["token"])
        self.assertEqual(member["role"], "viewer")
        self.assertEqual(member["workspace"]["id"], self.workspace["id"])
        with self.assertRaises(TenancyError):
            self.registry.accept(invite["token"])
        # An active member is promoted through the role endpoint, not a second invite.
        upgraded = self.registry.change_role(self.owner, self.workspace["id"], member["member"]["id"], "editor")
        self.assertEqual(upgraded["role"], "editor")
        with self.assertRaises(TenancyError) as active:
            self.registry.invite(self.owner, self.workspace["id"], "viewer@example.com", "Friend", "viewer")
        self.assertEqual(active.exception.status, 409)

    def test_invites_expire_and_cannot_target_active_members(self):
        invite = self.invite()
        with self.assertRaises(TenancyError) as duplicate:
            self.registry.invite(self.owner, self.workspace["id"], "owner@example.com", "Owner", "viewer")
        self.assertEqual(duplicate.exception.status, 409)
        self.clock[0] += INVITE_TTL + 1
        with self.assertRaises(TenancyError) as expired:
            self.registry.accept(invite["token"])
        self.assertEqual(expired.exception.status, 401)

    def test_pending_invites_can_be_revoked_before_acceptance(self):
        viewer = self.registry.accept(self.invite()["token"])
        invite = self.registry.invite(self.owner, self.workspace["id"],
                                      "revoked@example.com", "Revoked", "editor")
        self.assertEqual(len(self.registry.pending_invites(self.workspace["id"])), 1)
        with self.assertRaises(TenancyError) as denied:
            self.registry.revoke_invite(viewer, self.workspace["id"], invite["id"])
        self.assertEqual(denied.exception.status, 403)
        self.registry.revoke_invite(self.owner, self.workspace["id"], invite["id"])
        with self.assertRaises(TenancyError) as accepted:
            self.registry.accept(invite["token"])
        self.assertEqual(accepted.exception.status, 401)
        self.assertEqual(self.registry.pending_invites(self.workspace["id"]), [])
        with self.assertRaises(TenancyError) as again:
            self.registry.revoke_invite(self.owner, self.workspace["id"], invite["id"])
        self.assertEqual(again.exception.status, 404)
        actions = [row["action"] for row in self.registry.audit(self.workspace["id"])]
        self.assertIn("invite.revoked", actions)

    def test_sessions_are_listed_without_secrets_and_revoked_by_scope(self):
        viewer = self.registry.accept(self.invite("viewer@example.com", "viewer")["token"])
        owner_rows = self.registry.sessions(self.owner, self.workspace["id"])
        self.assertEqual({row["memberId"] for row in owner_rows},
                         {self.owner["member"]["id"], viewer["member"]["id"]})
        blob = json.dumps(owner_rows)
        self.assertNotIn(self.secret(self.owner["token"]), blob)
        self.assertNotIn("aer1s", blob)
        self.assertTrue(next(row for row in owner_rows
                             if row["id"] == self.owner["session"]["id"])["current"])
        viewer_rows = self.registry.sessions(viewer, self.workspace["id"])
        self.assertEqual([row["id"] for row in viewer_rows], [viewer["session"]["id"]])
        owner_session = self.owner["session"]["id"]
        with self.assertRaises(TenancyError) as denied:
            self.registry.revoke_session(viewer, self.workspace["id"], owner_session)
        self.assertEqual(denied.exception.status, 403)
        with self.assertRaises(TenancyError) as current:
            self.registry.revoke_session(viewer, self.workspace["id"], viewer["session"]["id"])
        self.assertEqual(current.exception.status, 409)
        self.registry.revoke_session(self.owner, self.workspace["id"], viewer["session"]["id"])
        with self.assertRaises(TenancyError):
            self.registry.authenticate(viewer["token"])
        remaining = self.registry.sessions(self.owner, self.workspace["id"])
        self.assertEqual([row["id"] for row in remaining], [owner_session])
        actions = [row["action"] for row in self.registry.audit(self.workspace["id"])]
        self.assertIn("session.revoked", actions)

    def test_concurrent_reads_never_see_in_flight_state(self):
        # The registry shares one sqlite connection across request threads.
        # Route-facing reads (authenticate, describe, members, identities_of)
        # must hold the registry lock: an unlocked statement interleaves with a
        # locked write on that connection and misses rows that exist, which
        # the browser intermittently saw as 401/404/500 on /api/*.
        import threading
        failures = []
        stop = threading.Event()

        def hammer():
            while not stop.is_set():
                try:
                    self.registry.authenticate(self.owner["token"])
                    self.registry.describe(self.workspace["id"])
                    self.registry.members(self.workspace["id"])
                    self.registry.identities_of(self.owner["member"]["id"])
                except Exception as error:  # noqa: BLE001 - recorded, then asserted
                    failures.append(error)
                    stop.set()

        workers = [threading.Thread(target=hammer) for _ in range(4)]
        for worker in workers:
            worker.start()
        stop.wait(2.0)
        stop.set()
        for worker in workers:
            worker.join(timeout=2)
        self.assertEqual(failures, [])

    def test_route_reads_wait_for_a_locked_writer(self):
        # live_workspaces feeds the serving paths (profile, passport, pairing
        # resolution, the background worker), pending_invites the settings
        # view, and has_owner two error branches of GET /api/session that a
        # route thread reaches without the lock. All of them run on the one
        # sqlite connection the registry shares with request threads, so each
        # holds the registry lock while its statement runs: an unlocked
        # statement interleaves with a write that another thread has begun on
        # that connection and reads in-flight state.
        #
        # One read per round and a fixed number of rounds. The writer thread
        # holds the lock with a write transaction open until the read has
        # either waited for the lock or come back, then rolls the transaction
        # back, so the committed state is the same in every round. A read that
        # came back while the transaction was open read in-flight state, and
        # the round fails on its value. No timeout decides the outcome; the
        # waits only bound a hung thread.
        registry = self.registry
        workspace_id = self.workspace["id"]
        invite_id = self.invite()["id"]
        rounds = 25
        asked = threading.Event()     # the main thread asks for the next write
        opened = threading.Event()    # the write transaction is open
        closed = threading.Event()    # the transaction is rolled back and the lock is free
        waiting = threading.Event()   # the read of the round waited for the registry lock
        returned = threading.Event()  # the read of the round came back
        failures = []
        reads = (("live_workspaces", lambda: [row["id"] for row in registry.live_workspaces()],
                  [workspace_id]),
                 ("pending_invites", lambda: [row["id"] for row in registry.pending_invites(workspace_id)],
                  [invite_id]),
                 ("has_owner", registry.has_owner, True),
                 ("_owner_count", registry._owner_count, 1))

        def write_in_flight():
            try:
                for _ in range(rounds * len(reads)):
                    asked.wait()
                    asked.clear()
                    with registry.lock:
                        registry.db.execute("BEGIN IMMEDIATE")
                        try:
                            registry.db.execute("UPDATE workspaces SET suspended_at=? WHERE id=?",
                                                (self.clock[0], workspace_id))
                            registry.db.execute("UPDATE invites SET revoked=? WHERE id=?",
                                                (self.clock[0], invite_id))
                            registry.db.execute("UPDATE workspaces SET deleted_at=? WHERE id=?",
                                                (self.clock[0], workspace_id))
                            opened.set()
                            while not (waiting.is_set() or returned.is_set()):
                                time.sleep(0)
                        finally:
                            registry.db.execute("ROLLBACK")
                    closed.set()
            except Exception as error:  # noqa: BLE001 - asserted on the main thread
                failures.append(error)

        registry.lock = WaitReportingLock(registry.lock, waiting)
        writer = threading.Thread(target=write_in_flight, daemon=True)
        writer.start()
        try:
            for _ in range(rounds):
                for name, read, committed in reads:
                    for event in (opened, closed, waiting, returned):
                        event.clear()
                    asked.set()
                    if not opened.wait(10):
                        self.fail("the writer thread opened no transaction: %r" % failures)
                    try:
                        value = read()
                    finally:
                        returned.set()
                    if not closed.wait(10):
                        self.fail("the writer thread did not roll back: %r" % failures)
                    if value != committed:
                        failures.append("%s read %r while a write was in flight; the committed state is %r"
                                        % (name, value, committed))
        finally:
            writer.join(timeout=10)
            registry.lock = registry.lock.lock
        self.assertEqual(failures, [])

    def test_ownership_transfer_is_atomic_and_steps_the_actor_down(self):
        viewer = self.registry.accept(self.invite("viewer@example.com", "viewer")["token"])
        with self.assertRaises(TenancyError) as denied:
            self.registry.transfer_ownership(viewer, self.workspace["id"], self.owner["member"]["id"])
        self.assertEqual(denied.exception.status, 403)
        with self.assertRaises(TenancyError) as self_target:
            self.registry.transfer_ownership(self.owner, self.workspace["id"], self.owner["member"]["id"])
        self.assertEqual(self_target.exception.status, 409)
        result = self.registry.transfer_ownership(self.owner, self.workspace["id"], viewer["member"]["id"])
        self.assertEqual(result["to"]["role"], "owner")
        self.assertEqual(result["from"]["role"], "editor")
        # The old principal object is stale; the database role now denies owner actions.
        with self.assertRaises(TenancyError) as stale:
            self.registry.change_role(self.owner, self.workspace["id"], viewer["member"]["id"], "viewer")
        self.assertEqual(stale.exception.status, 403)
        self.registry.leave(self.owner, self.workspace["id"])
        self.assertEqual(self.owner["role"], "owner")
        with self.assertRaises(TenancyError):
            self.registry.authenticate(self.owner["token"])
        self.assertEqual(self.registry.authenticate(viewer["token"])["role"], "owner")
        actions = [row["action"] for row in self.registry.audit(self.workspace["id"])]
        self.assertIn("member.ownership_transferred", actions)

    def test_old_control_databases_gain_invite_revocation(self):
        path = self.dir / "legacy-control.db"
        db = sqlite3.connect(path)
        db.executescript(
            "CREATE TABLE invites(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, email TEXT NOT NULL,"
            " name TEXT NOT NULL, role TEXT NOT NULL, secret_hash TEXT NOT NULL, created TEXT NOT NULL,"
            " expires REAL NOT NULL, used TEXT, created_by TEXT NOT NULL);")
        db.close()
        upgraded = Registry(path, workspace_dir=self.dir / "legacy-workspaces",
                            exports_dir=self.dir / "legacy-exports", clock=lambda: self.clock[0])
        try:
            columns = {row["name"] for row in upgraded.db.execute("PRAGMA table_info(invites)")}
            self.assertIn("revoked", columns)
        finally:
            upgraded.close_all()

    def test_cross_tenant_switch_is_denied_and_sessions_stay_bound(self):
        other = self.registry.create_workspace(self.owner, "Club")["workspace"]
        stranger = self.invite("stranger@example.com", "viewer")
        outside = self.registry.accept(stranger["token"])
        self.assertEqual(outside["workspace"]["id"], self.workspace["id"])
        with self.assertRaises(TenancyError) as denied:
            self.registry.switch(outside["token"], other["id"])
        self.assertEqual(denied.exception.status, 403)
        # The failed switch does not revoke the original session.
        self.registry.authenticate(outside["token"])
        switched = self.registry.switch(self.owner["token"], other["id"])
        self.assertEqual(switched["workspace"]["id"], other["id"])
        with self.assertRaises(TenancyError):
            self.registry.authenticate(self.owner["token"])
        # A token bound to one workspace never resolves another.
        self.assertEqual(self.registry.authenticate(switched["token"])["workspace"]["id"], other["id"])
        listed = {row["id"] for row in self.registry.workspaces_for(switched)}
        self.assertEqual(listed, {self.workspace["id"], other["id"]})
        listed = {row["id"] for row in self.registry.workspaces_for(outside)}
        self.assertEqual(listed, {self.workspace["id"]})

    def test_the_last_owner_cannot_be_demoted_removed_or_leave(self):
        viewer = self.registry.accept(self.invite()["token"])
        with self.assertRaises(TenancyError):
            self.registry.change_role(self.owner, self.workspace["id"], self.owner["member"]["id"], "viewer")
        with self.assertRaises(TenancyError):
            self.registry.leave(self.owner, self.workspace["id"])
        with self.assertRaises(TenancyError):
            self.registry.remove_member(self.owner, self.workspace["id"], self.owner["member"]["id"])
        with self.assertRaises(TenancyError):
            self.registry.remove_member(viewer, self.workspace["id"], self.owner["member"]["id"])
        promoted = self.registry.invite(self.owner, self.workspace["id"], "second@example.com", "Second", "owner")
        second = self.registry.accept(promoted["token"])
        self.assertEqual(second["role"], "owner")
        demoted = self.registry.change_role(second, self.workspace["id"], self.owner["member"]["id"], "editor")
        self.assertEqual(demoted["role"], "editor")
        # A demoted editor can leave; the remaining owner cannot, because that
        # would leave the workspace without one.
        self.registry.leave(self.owner, self.workspace["id"])
        with self.assertRaises(TenancyError):
            self.registry.authenticate(self.owner["token"])
        with self.assertRaises(TenancyError):
            self.registry.leave(second, self.workspace["id"])
        remaining = [row for row in self.registry.members(self.workspace["id"]) if row["status"] == "active"]
        self.assertEqual(sorted(row["role"] for row in remaining), ["owner", "viewer"])

    def test_removed_members_lose_sessions_and_can_rejoin_by_invite(self):
        viewer = self.registry.accept(self.invite("viewer@example.com", "viewer")["token"])
        self.registry.remove_member(self.owner, self.workspace["id"], viewer["member"]["id"])
        with self.assertRaises(TenancyError):
            self.registry.authenticate(viewer["token"])
        again = self.registry.invite(self.owner, self.workspace["id"], "viewer@example.com", "Viewer", "editor")
        rejoined = self.registry.accept(again["token"])
        self.assertEqual(rejoined["role"], "editor")
        self.assertEqual(rejoined["member"]["id"], viewer["member"]["id"])

    def test_deletion_requires_confirmation_exports_and_removes_the_database(self):
        other = self.registry.create_workspace(self.owner, "Club")["workspace"]
        exported = []

        def export(ident):
            target = Path(self.registry.exports_dir) / (ident + ".json")
            target.write_text(json.dumps({"workspace": ident}))
            exported.append(ident)
            return target

        self.registry.open(self.workspace["id"])
        with self.assertRaises(TenancyError):
            self.registry.delete_workspace(self.owner, other["id"], "wrong", export)
        # The workspace that carries the current session cannot delete itself.
        with self.assertRaises(TenancyError):
            self.registry.delete_workspace(self.owner, self.workspace["id"], "我的档案", export)
        switched = self.registry.switch(self.owner["token"], other["id"])
        target = Path(self.workspace["path"])
        self.assertTrue(target.is_file())
        cleaned = []
        result = self.registry.delete_workspace(switched, self.workspace["id"], "我的档案", export,
                                                cleanup=lambda path: cleaned.append(path))
        self.assertEqual(exported, [self.workspace["id"]])
        self.assertEqual(cleaned, [str(target)])
        self.assertTrue(Path(result["export"]).is_file())
        self.assertFalse(target.is_file())
        # Sessions bound to the deleted workspace are revoked; the session that
        # performed the deletion lives in the other workspace and stays valid.
        with self.assertRaises(TenancyError):
            self.registry.authenticate(self.owner["token"])
        self.assertEqual(self.registry.authenticate(switched["token"])["workspace"]["id"], other["id"])
        # The last remaining workspace cannot be deleted.
        with self.assertRaises(TenancyError) as last:
            self.registry.delete_workspace(switched, other["id"], "Club", export)
        self.assertEqual(last.exception.status, 409)
        actions = [row["action"] for row in self.registry.audit(other["id"])]
        self.assertIn("workspace.deleted_from", actions)

    def test_owner_reentry_is_loopback_only_at_the_http_layer_and_never_creates_members(self):
        second = self.registry.create_workspace(self.owner, "Club")["workspace"]
        with self.assertRaises(TenancyError) as ambiguous:
            self.registry.reenter("owner@example.com")
        self.assertEqual(ambiguous.exception.status, 409)
        self.assertEqual({row["id"] for row in ambiguous.exception.details["choices"]},
                         {self.workspace["id"], second["id"]})
        chosen = self.registry.reenter("owner@example.com", second["id"])
        self.assertEqual(chosen["role"], "owner")
        self.assertEqual(chosen["workspace"]["id"], second["id"])
        with self.assertRaises(TenancyError) as missing:
            self.registry.reenter("nobody@example.com")
        self.assertEqual(missing.exception.status, 403)
        viewer = self.registry.accept(self.invite("viewer@example.com", "viewer")["token"])
        with self.assertRaises(TenancyError) as not_owner:
            self.registry.reenter("viewer@example.com")
        self.assertEqual(not_owner.exception.status, 403)
        actions = [row["action"] for row in self.registry.audit(second["id"])]
        self.assertIn("session.reentered", actions)

    def test_audit_is_bounded_and_never_contains_a_token(self):
        for index in range(120):
            self.registry.invite(self.owner, self.workspace["id"], "p%d@example.com" % index, "P", "viewer")
        rows = self.registry.audit(self.workspace["id"], limit=500)
        self.assertEqual(len(rows), 123)
        self.assertLessEqual(len(rows), 200)
        blob = json.dumps(rows)
        self.assertNotIn("aer1", blob)
        self.assertNotIn(self.secret(self.owner["token"]), blob)
        self.assertEqual(rows[0]["action"], "invite.created")


    # ---------------------------------------------------------- deletion races
    # The export is written between the transaction that decides and the
    # transaction that marks. The export callback is the seam: what it does is
    # what another request could have done in that window.

    def export_file(self, ident):
        target = Path(self.registry.exports_dir) / (ident + ".json")
        target.write_text(json.dumps({"workspace": ident}))
        return target

    def actor_elsewhere(self):
        self.registry.open(self.workspace["id"])
        other = self.registry.create_workspace(self.owner, "Other")["workspace"]
        return other, self.registry.switch(self.owner["token"], other["id"])

    def assert_untouched(self, workspace, mate):
        summary = self.registry.admin_workspace(workspace["id"])["workspace"]
        self.assertEqual(summary["state"], "active")
        self.assertIsNone(summary["export"])
        self.assertTrue(Path(workspace["path"]).is_file())
        self.assertEqual(self.registry.authenticate(mate["token"])["workspace"]["id"], workspace["id"])
        self.assertNotIn("workspace.deleted", [row["action"] for row in self.registry.audit(workspace["id"])])

    def test_a_deletion_that_loses_the_last_workspace_race_changes_nothing(self):
        other, actor = self.actor_elsewhere()
        mate = self.registry.accept(self.invite("mate@example.com", "editor")["token"])

        def export(ident):
            written = self.export_file(ident)
            # Another request removes the only other workspace while this export is being written.
            self.registry.admin_delete(other["id"], "Other", self.export_file)
            return written

        with self.assertRaises(TenancyError) as lost:
            self.registry.delete_workspace(actor, self.workspace["id"], "我的档案", export)
        self.assertEqual(lost.exception.status, 409)
        self.assertEqual(lost.exception.details["export"], self.workspace["id"] + ".json")
        self.assertTrue((Path(self.registry.exports_dir) / (self.workspace["id"] + ".json")).is_file(),
                        "the export that was written before the refusal stays")
        self.assert_untouched(self.workspace, mate)

    def test_a_deletion_by_a_demoted_owner_is_refused_after_the_export(self):
        self.registry.open(self.workspace["id"])
        second = self.registry.accept(
            self.registry.invite(self.owner, self.workspace["id"], "second@example.com", "Second", "owner")["token"])
        other = self.registry.create_workspace(second, "Other")["workspace"]
        actor = self.registry.switch(second["token"], other["id"])
        mate = self.registry.accept(self.invite("mate@example.com", "editor")["token"])

        def export(ident):
            written = self.export_file(ident)
            # The other owner demotes the actor while the export is being written.
            self.registry.change_role(self.owner, self.workspace["id"], second["member"]["id"], "viewer")
            return written

        with self.assertRaises(TenancyError) as demoted:
            self.registry.delete_workspace(actor, self.workspace["id"], "我的档案", export)
        self.assertEqual(demoted.exception.status, 403)
        self.assertEqual(demoted.exception.details["export"], self.workspace["id"] + ".json")
        self.assert_untouched(self.workspace, mate)

    def test_a_deletion_of_an_already_deleted_workspace_is_refused_after_the_export(self):
        other, actor = self.actor_elsewhere()

        def export(ident):
            written = self.export_file(ident)
            # The operator deletes the same workspace while the export is being written.
            self.registry.admin_delete(self.workspace["id"], "我的档案",
                                       lambda target: self.export_file("operator-" + target))
            return written

        with self.assertRaises(TenancyError) as gone:
            self.registry.delete_workspace(actor, self.workspace["id"], "我的档案", export)
        # Membership is resolved before the workspace, so a caller who is no
        # longer a member is told that and never learns more.
        self.assertEqual(gone.exception.status, 403)
        self.assertEqual(gone.exception.details["export"], self.workspace["id"] + ".json")
        summary = self.registry.admin_workspace(self.workspace["id"])["workspace"]
        self.assertEqual(summary["state"], "deleted")
        self.assertEqual(summary["export"], "operator-" + self.workspace["id"] + ".json",
                         "the first deletion's export is not overwritten")
        actions = [row["action"] for row in self.registry.audit(self.workspace["id"])]
        self.assertEqual(actions.count("workspace.deleted"), 1)

    def test_a_deletion_from_a_suspended_workspace_is_refused_after_the_export(self):
        other, actor = self.actor_elsewhere()
        self.registry.create_workspace(actor, "Extra")
        mate = self.registry.accept(self.invite("mate@example.com", "editor")["token"])

        def export(ident):
            written = self.export_file(ident)
            self.registry.suspend(other["id"], "abuse")
            return written

        with self.assertRaises(TenancyError) as refused:
            self.registry.delete_workspace(actor, self.workspace["id"], "我的档案", export)
        # A suspension ends the actor's session, and the session is read again
        # before the workspace is.
        self.assertEqual(refused.exception.status, 401)
        self.assertEqual(self.registry.admin_workspace(other["id"])["workspace"]["state"], "suspended")
        self.assert_untouched(self.workspace, mate)

    def test_a_deletion_with_a_revoked_session_is_refused_after_the_export(self):
        other, actor = self.actor_elsewhere()
        self.registry.create_workspace(actor, "Extra")
        mate = self.registry.accept(self.invite("mate@example.com", "editor")["token"])

        def export(ident):
            written = self.export_file(ident)
            self.registry.logout(actor["token"])
            return written

        with self.assertRaises(TenancyError) as refused:
            self.registry.delete_workspace(actor, self.workspace["id"], "我的档案", export)
        self.assertEqual(refused.exception.status, 401)
        self.assert_untouched(self.workspace, mate)


class IdentityBase(unittest.TestCase):
    hosted = False

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.dir = Path(self.temp.name)
        self.clock = [1_000_000.0]
        self.registry = Registry(
            self.dir / "control.db",
            workspace_dir=self.dir / "workspaces",
            exports_dir=self.dir / "exports",
            factory=FakeWorkspace,
            clock=lambda: self.clock[0],
            hosted=self.hosted,
        )
        self.workspace = self.registry.adopt(self.dir / "workspace.db")
        self.owner = self.registry.claim("Hugo", "owner@example.com", "我的档案", bootstrap=self.hosted)

    def tearDown(self):
        self.registry.close_all()
        self.temp.cleanup()

    def link(self, principal, subject="4242", login="hugo", provider="github"):
        return self.registry.link_identity(principal["workspace"]["id"], principal["member"]["id"],
                                          provider, subject, login,
                                          revoke_session=principal["session"]["id"])

    def export(self, ident):
        target = self.registry.exports_dir / (ident + ".json")
        target.write_text(json.dumps({"workspace": ident}))
        return target

    def viewer(self, email="viewer@example.com", role="viewer"):
        invite = self.registry.invite(self.owner, self.workspace["id"], email, "Friend", role)
        return self.registry.accept(invite["token"])


class IdentityTests(IdentityBase):
    def test_linking_mints_an_identity_session_and_replaces_the_opener(self):
        result = self.link(self.owner)
        principal = result["principal"]
        self.assertTrue(result["created"])
        self.assertEqual(principal["auth"], "github")
        self.assertEqual(principal["session"]["auth"], "github")
        self.assertTrue(principal["session"]["identityId"].startswith("idn_"))
        self.assertEqual(principal["member"]["id"], self.owner["member"]["id"])
        with self.assertRaises(TenancyError):
            self.registry.authenticate(self.owner["token"])
        self.assertEqual(self.registry.authenticate(principal["token"])["auth"], "github")
        self.assertEqual(self.registry.identities_of(self.owner["member"]["id"]),
                         [{"provider": "github", "subject": "4242", "login": "hugo",
                           "created": "1970-01-12T13:46:40+00:00", "lastUsed": "1970-01-12T13:46:40+00:00"}])
        actions = [row["action"] for row in self.registry.audit(self.workspace["id"])]
        self.assertIn("identity.linked", actions)
        # A rename on the provider side is display-only: the subject is the identity.
        again = self.link(self.registry.authenticate(principal["token"]), login="hugo-renamed")
        self.assertFalse(again["created"])
        self.assertEqual([row["login"] for row in self.registry.identities_of(self.owner["member"]["id"])],
                         ["hugo-renamed"])
        self.assertEqual(self.registry.identities_of(self.owner["member"]["id"])[0]["subject"], "4242")
        self.assertEqual(len(self.registry.db.execute("SELECT * FROM identities").fetchall()), 1)

    def test_one_account_per_member_and_one_member_per_account_in_a_workspace(self):
        linked = self.link(self.owner)["principal"]
        with self.assertRaises(TenancyError) as different:
            self.link(self.registry.authenticate(linked["token"]), subject="9999")
        self.assertEqual(different.exception.status, 409)
        self.assertEqual(different.exception.details["code"], "identity_already_linked")
        viewer = self.viewer()
        self.link(viewer, subject="777")
        with self.assertRaises(TenancyError) as taken:
            self.link(self.viewer("editor@example.com", "editor"), subject="777")
        self.assertEqual(taken.exception.details["code"], "identity_in_use")
        self.assertEqual(len(self.registry.identities_of(viewer["member"]["id"])), 1)
        for provider, subject, login in (("gitlab", "4242", "hugo"), ("github", "42", "hugo"),
                                         ("github", "4242", "bad login"), ("github", "4242x", "hugo"),
                                         ("github", "4242", "-hugo")):
            with self.assertRaises(TenancyError, msg=(provider, subject, login)):
                self.registry.link_identity(self.workspace["id"], self.owner["member"]["id"],
                                            provider, subject, login,
                                            revoke_session=linked["session"]["id"])
        # The same account may bind a member of another workspace: that is the
        # multi-workspace case, and it is keyed by the immutable subject.
        other = self.registry.create_workspace(self.registry.authenticate(linked["token"]), "Club")
        member = self.registry._member(other["workspace"]["id"], other["memberId"])
        self.assertEqual(self.registry.identities_of(other["memberId"])[0]["subject"], "4242")
        self.assertEqual(member["role"], "owner")

    def test_sign_in_only_resolves_an_existing_binding(self):
        with self.assertRaises(TenancyError) as unbound:
            self.registry.sign_in("github", "4242")
        self.assertEqual(unbound.exception.status, 403)
        self.assertEqual(unbound.exception.details["code"], "identity_unbound")
        self.assertEqual(len(self.registry.members(self.workspace["id"])), 1)
        linked = self.link(self.owner)["principal"]
        signed_in = self.registry.sign_in("github", "4242")
        self.assertEqual(signed_in["member"]["id"], self.owner["member"]["id"])
        self.assertEqual(signed_in["auth"], "github")
        self.assertEqual(len(self.registry.members(self.workspace["id"])), 1, "sign-in never creates a member")
        with self.assertRaises(TenancyError):
            self.registry.sign_in("github", "1")
        with self.assertRaises(TenancyError):
            self.registry.sign_in("gitlab", "4242")
        # An email is never used to find a member.
        self.assertEqual(self.registry.sign_in("github", "4242")["member"]["email"], "owner@example.com")
        self.assertEqual(len(self.registry.db.execute("SELECT * FROM sessions WHERE revoked IS NULL").fetchall()), 3)

    def test_linking_needs_the_live_session_that_started_it(self):
        for opener in (None, "", "ses_missing", "not-a-session"):
            with self.assertRaises(TenancyError, msg=opener) as error:
                self.registry.link_identity(self.workspace["id"], self.owner["member"]["id"],
                                            "github", "4242", "hugo", revoke_session=opener)
            self.assertEqual(error.exception.status, 401)
        self.registry.logout(self.owner["token"])
        with self.assertRaises(TenancyError) as ended:
            self.link(self.owner)
        self.assertEqual(ended.exception.details["code"], "link_session_expired")
        viewer = self.viewer()
        with self.assertRaises(TenancyError) as foreign:
            self.registry.link_identity(self.workspace["id"], viewer["member"]["id"], "github", "4242", "hugo",
                                        revoke_session=self.owner["session"]["id"])
        self.assertEqual(foreign.exception.status, 401)
        self.assertEqual(self.registry.db.execute("SELECT COUNT(*) FROM identities").fetchone()[0], 0)
        self.assertEqual(self.registry.authenticate(viewer["token"])["auth"], "local")

    def test_an_identity_session_switches_only_where_it_is_bound(self):
        club = self.registry.create_workspace(self.owner, "Club")["workspace"]
        linked = self.link(self.owner)["principal"]
        self.assertEqual({row["id"] for row in self.registry.workspaces_for(linked)}, {self.workspace["id"]})
        with self.assertRaises(TenancyError) as denied:
            self.registry.switch(linked["token"], club["id"])
        self.assertEqual(denied.exception.status, 403)
        self.assertEqual(denied.exception.details["code"], "identity_not_linked")
        self.assertEqual(self.registry.authenticate(linked["token"])["workspace"]["id"], self.workspace["id"])
        # A loopback node keeps its email-based switch for local sessions.
        local = self.registry.reenter("owner@example.com", self.workspace["id"])
        self.assertEqual(self.registry.switch(local["token"], club["id"])["workspace"]["id"], club["id"])
        # A workspace created by an identity session is bound to it at once.
        made = self.registry.create_workspace(self.registry.authenticate(linked["token"]), "Second")["workspace"]
        switched = self.registry.switch(linked["token"], made["id"])
        self.assertEqual(switched["workspace"]["id"], made["id"])
        self.assertEqual(switched["auth"], "github")
        self.assertEqual({row["id"] for row in self.registry.workspaces_for(switched)},
                         {self.workspace["id"], made["id"]})
        self.assertEqual(self.registry.switch(switched["token"], self.workspace["id"])["member"]["id"],
                         self.owner["member"]["id"])
        actions = [row["action"] for row in self.registry.audit(made["id"])]
        self.assertIn("identity.linked", actions)

    def test_removal_leaving_and_deletion_drop_the_binding(self):
        viewer = self.viewer()
        self.link(viewer, subject="777", login="viewer")
        self.registry.remove_member(self.owner, self.workspace["id"], viewer["member"]["id"])
        self.assertEqual(self.registry.identities_of(viewer["member"]["id"]), [])
        with self.assertRaises(TenancyError):
            self.registry.sign_in("github", "777")
        again = self.registry.invite(self.owner, self.workspace["id"], "viewer@example.com", "Viewer", "editor")
        rejoined = self.registry.accept(again["token"])
        self.assertEqual(rejoined["member"]["id"], viewer["member"]["id"])
        self.assertEqual(self.registry.identities_of(viewer["member"]["id"]), [], "a rejoin must not revive a binding")
        with self.assertRaises(TenancyError):
            self.registry.sign_in("github", "777")

        second = self.viewer("second@example.com", "owner")
        self.link(second, subject="888", login="second")
        self.registry.leave(second, self.workspace["id"])
        self.assertEqual(self.registry.identities_of(second["member"]["id"]), [])

        linked = self.link(self.owner)["principal"]
        club = self.registry.create_workspace(self.registry.authenticate(linked["token"]), "Club")["workspace"]
        switched = self.registry.switch(linked["token"], club["id"])
        result = self.registry.delete_workspace(switched, self.workspace["id"], "我的档案", self.export)
        self.assertEqual(result["deleted"], self.workspace["id"])
        self.assertEqual(self.registry.identities_of(self.owner["member"]["id"]), [])
        self.assertEqual({row["id"] for row in self.registry.workspaces_for(switched)}, {club["id"]})
        self.assertEqual(self.registry.sign_in("github", "4242")["workspace"]["id"], club["id"],
                         "deleting one workspace leaves the binding in the other")

        spare = self.registry.create_workspace(self.registry.authenticate(switched["token"]), "Spare")
        self.assertEqual(len(self.registry.identities_of(spare["memberId"])), 1)
        self.assertTrue(self.registry.discard(spare["workspace"]["id"], "import_rejected"))
        self.assertEqual(self.registry.identities_of(spare["memberId"]), [])
        self.assertEqual(len(self.registry.identities_of(switched["member"]["id"])), 1)
        for action in ("identity.unlinked",):
            self.assertIn(action, [row["action"] for row in self.registry.audit(spare["workspace"]["id"])])

    def test_unlinking_ends_other_identity_sessions_and_downgrades_the_current_one(self):
        first = self.link(self.owner)["principal"]
        second = self.registry.sign_in("github", "4242")
        self.assertEqual(self.registry.unlink_identity(first, "github"), {"unlinked": "github"})
        with self.assertRaises(TenancyError):
            self.registry.authenticate(second["token"])
        current = self.registry.authenticate(first["token"])
        self.assertEqual(current["auth"], "local")
        self.assertIsNone(current["session"]["identityId"])
        self.assertEqual(self.registry.identities_of(first["member"]["id"]), [])
        with self.assertRaises(TenancyError):
            self.registry.sign_in("github", "4242")
        with self.assertRaises(TenancyError) as missing:
            self.registry.unlink_identity(current, "github")
        self.assertEqual(missing.exception.status, 404)
        self.assertIn("identity.unlinked", [row["action"] for row in self.registry.audit(self.workspace["id"])])

    def test_a_switched_session_belongs_to_the_workspace_it_is_in(self):
        linked = self.link(self.owner)["principal"]
        club = self.registry.create_workspace(linked, "Club")
        switched = self.registry.switch(linked["token"], club["workspace"]["id"])
        rows = {row["workspace_id"]: row["id"] for row in self.registry.db.execute(
            "SELECT id,workspace_id FROM identities WHERE subject=?", ("4242",))}
        self.assertEqual(switched["session"]["identityId"], rows[club["workspace"]["id"]])
        self.assertNotEqual(switched["session"]["identityId"], linked["session"]["identityId"])
        self.assertEqual(switched["session"]["authSubject"], "4242")

        # Unlinking in the first workspace ends the sessions that were opened
        # there and leaves the one that lives in the other workspace alone.
        signed_in = self.registry.sign_in("github", "4242", self.workspace["id"])
        self.assertEqual(self.registry.unlink_identity(signed_in, "github"), {"unlinked": "github"})
        with self.assertRaises(TenancyError):
            self.registry.authenticate(linked["token"])
        self.assertEqual(self.registry.authenticate(switched["token"])["auth"], "github")
        self.assertEqual([row["subject"] for row in self.registry.identities_of(club["memberId"])], ["4242"])
        self.assertEqual(self.registry.identities_of(self.owner["member"]["id"]), [])

    def test_rotation_keeps_the_identity_and_old_databases_gain_the_columns(self):
        linked = self.link(self.owner)["principal"]
        rotated = self.registry.rotate(linked["token"])
        self.assertEqual(rotated["auth"], "github")
        self.assertEqual(rotated["session"]["identityId"], linked["session"]["identityId"])
        self.assertEqual(rotated["session"]["authSubject"], "4242")
        self.assertEqual({row["id"] for row in self.registry.workspaces_for(rotated)}, {self.workspace["id"]})

        path = self.dir / "legacy-identity.db"
        db = sqlite3.connect(path)
        db.executescript(
            "CREATE TABLE sessions(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, member_id TEXT NOT NULL,"
            " secret_hash TEXT NOT NULL, created TEXT NOT NULL, expires REAL NOT NULL, last_used REAL NOT NULL,"
            " revoked TEXT, rotated_from TEXT);")
        db.close()
        upgraded = Registry(path, workspace_dir=self.dir / "legacy-workspaces",
                            exports_dir=self.dir / "legacy-exports", clock=lambda: self.clock[0])
        try:
            columns = {row["name"] for row in upgraded.db.execute("PRAGMA table_info(sessions)")}
            self.assertIn("auth", columns)
            self.assertIn("identity_id", columns)
        finally:
            upgraded.close_all()


class HostedIdentityTests(IdentityBase):
    hosted = True

    def test_the_loopback_conveniences_are_refused(self):
        for call in (lambda: self.registry.claim("Other", "other@example.com"),
                     lambda: self.registry.reenter("owner@example.com"),
                     lambda: self.registry.reenter("owner@example.com", self.workspace["id"])):
            with self.assertRaises(TenancyError) as refused:
                call()
            self.assertEqual(refused.exception.status, 403)
            self.assertEqual(refused.exception.details["code"], "hosted_node")
        # The first owner is still creatable with the operator's bootstrap proof.
        self.assertEqual(self.owner["role"], "owner")
        with self.assertRaises(TenancyError) as second:
            self.registry.claim("Other", "other@example.com", bootstrap=True)
        self.assertEqual(second.exception.status, 409)

    def test_a_local_session_cannot_switch_or_delete_by_email(self):
        club = self.registry.create_workspace(self.owner, "Club")["workspace"]
        self.assertEqual([row["id"] for row in self.registry.workspaces_for(self.owner)], [self.workspace["id"]])
        with self.assertRaises(TenancyError) as denied:
            self.registry.switch(self.owner["token"], club["id"])
        self.assertEqual(denied.exception.status, 403)
        self.assertEqual(denied.exception.details["code"], "identity_required")
        with self.assertRaises(TenancyError) as deletion:
            self.registry.delete_workspace(self.owner, club["id"], "Club", self.export)
        self.assertEqual(deletion.exception.details["code"], "identity_required")
        self.assertEqual(self.registry.authenticate(self.owner["token"])["workspace"]["id"], self.workspace["id"])

    def test_an_identity_session_is_confined_to_its_bindings(self):
        club = self.registry.create_workspace(self.owner, "Club")["workspace"]
        linked = self.link(self.owner)["principal"]
        self.assertEqual([row["id"] for row in self.registry.workspaces_for(linked)], [self.workspace["id"]])
        with self.assertRaises(TenancyError) as denied:
            self.registry.switch(linked["token"], club["id"])
        self.assertEqual(denied.exception.details["code"], "identity_not_linked")
        made = self.registry.create_workspace(linked, "Second")["workspace"]
        switched = self.registry.switch(linked["token"], made["id"])
        self.assertEqual(switched["workspace"]["id"], made["id"])
        result = self.registry.delete_workspace(switched, self.workspace["id"], "我的档案", self.export)
        self.assertEqual(result["deleted"], self.workspace["id"])

    def test_the_last_owner_of_a_hosted_workspace_keeps_the_linked_account(self):
        linked = self.link(self.owner)["principal"]
        with self.assertRaises(TenancyError) as last:
            self.registry.unlink_identity(linked, "github")
        self.assertEqual(last.exception.status, 409)
        self.assertEqual(last.exception.details["code"], "last_owner_identity")
        second = self.viewer("second@example.com", "owner")
        self.assertEqual(self.registry.unlink_identity(linked, "github"), {"unlinked": "github"})
        self.assertEqual(self.registry.identities_of(second["member"]["id"]), [])
        with self.assertRaises(TenancyError) as none:
            self.registry.unlink_identity(second, "github")
        self.assertEqual(none.exception.status, 404)


class SignUpTests(unittest.TestCase):
    """Self-service tenants: an unbound account opens a workspace of its own."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.dir = Path(self.temp.name)
        self.clock = [1_000_000.0]

    def tearDown(self):
        self.temp.cleanup()

    def registry(self, owner=True, **options):
        registry = Registry(
            self.dir / "control.db",
            workspace_dir=self.dir / "workspaces",
            exports_dir=self.dir / "exports",
            factory=FakeWorkspace,
            clock=lambda: self.clock[0],
            hosted=True,
            **options,
        )
        self.addCleanup(registry.close_all)
        registry.adopt(self.dir / "workspace.db")
        self.owner = registry.claim("Hugo", "owner@example.com", "主档案", bootstrap=True) if owner else None
        return registry

    def counts(self, registry):
        return tuple(int(registry.db.execute("SELECT COUNT(*) FROM %s" % table).fetchone()[0])
                     for table in ("workspaces", "members", "identities"))

    def test_sign_up_opens_one_personal_workspace_and_then_signs_in(self):
        registry = self.registry(signup="open")
        result = registry.sign_up("github", "1234567", "Hugo-XK")
        self.assertTrue(result["created"])
        principal = result["principal"]
        self.assertEqual(principal["role"], "owner")
        self.assertEqual(principal["auth"], "github")
        self.assertEqual(principal["session"]["auth"], "github")
        self.assertEqual(principal["workspace"]["kind"], "personal")
        self.assertEqual(principal["workspace"]["name"], "Hugo-XK 的飞行档案")
        self.assertEqual(principal["member"]["name"], "Hugo-XK")
        self.assertEqual(principal["member"]["email"], "1234567+hugo-xk@users.noreply.github.com")
        self.assertEqual(registry.authenticate(principal["token"])["workspace"]["id"], principal["workspace"]["id"])
        self.assertEqual([row["id"] for row in registry.workspaces_for(principal)], [principal["workspace"]["id"]])
        self.assertEqual(registry.identities_of(principal["member"]["id"])[0]["subject"], "1234567")
        actions = {row["action"]: row["detail"] for row in registry.audit(principal["workspace"]["id"])}
        self.assertEqual(actions["workspace.created"]["via"], "signup")
        self.assertEqual(actions["member.claimed"]["via"], "signup")
        self.assertEqual(actions["identity.linked"]["login"], "Hugo-XK")
        # The operator's workspace keeps its single owner.
        self.assertEqual(len(registry.members(registry.default_workspace()["id"])), 1)
        # A second sign-in resolves the binding and creates nothing.
        again = registry.sign_up("github", "1234567", "Hugo-XK")
        self.assertFalse(again["created"])
        self.assertEqual(again["principal"]["workspace"]["id"], principal["workspace"]["id"])
        self.assertEqual(self.counts(registry), (2, 2, 1))
        path = Path(registry.workspace_path(principal["workspace"]["id"]))
        self.assertEqual(path.parent, self.dir / "workspaces")
        self.assertNotEqual(path, self.dir / "workspace.db")

    def test_sign_up_is_closed_unless_the_node_opened_itself(self):
        registry = self.registry()
        with self.assertRaises(TenancyError) as refused:
            registry.sign_up("github", "1234567", "Hugo-XK")
        self.assertEqual(refused.exception.status, 403)
        self.assertEqual(refused.exception.details["code"], "identity_unbound")
        self.assertEqual(self.counts(registry), (1, 1, 0))
        # A bound account resolves through the same entry point.
        registry.link_identity(self.owner["workspace"]["id"], self.owner["member"]["id"], "github", "1234567",
                               "Hugo-XK", revoke_session=self.owner["session"]["id"])
        result = registry.sign_up("github", "1234567", "Hugo-XK")
        self.assertFalse(result["created"])
        self.assertEqual(result["principal"]["member"]["id"], self.owner["member"]["id"])
        self.assertEqual(self.counts(registry), (1, 1, 1))

    def test_an_unclaimed_node_refuses_sign_up(self):
        registry = self.registry(owner=False, signup="open")
        with self.assertRaises(TenancyError) as refused:
            registry.sign_up("github", "1234567", "Hugo-XK")
        self.assertEqual(refused.exception.status, 403)
        self.assertEqual(refused.exception.details["code"], "node_unclaimed")
        self.assertEqual(self.counts(registry), (1, 0, 0))

    def test_the_account_limit_refuses_the_next_workspace_and_creates_nothing(self):
        registry = self.registry(signup="open", max_workspaces=2)
        first = registry.sign_up("github", "1234567", "Hugo-XK")["principal"]
        registry.create_workspace(first, "第二个")
        before = self.counts(registry)
        with self.assertRaises(TenancyError) as refused:
            registry.create_workspace(first, "第三个")
        self.assertEqual(refused.exception.status, 403)
        self.assertEqual(refused.exception.details["code"], "workspace_limit")
        self.assertEqual(self.counts(registry), before)
        # Another account starts from zero and is not affected by this one's usage.
        self.assertTrue(registry.sign_up("github", "7654321", "other")["created"])

    def test_the_node_limit_refuses_every_creation_path(self):
        registry = self.registry(signup="open", max_tenants=2)
        self.assertTrue(registry.sign_up("github", "1234567", "Hugo-XK")["created"])
        before = self.counts(registry)
        with self.assertRaises(TenancyError) as full:
            registry.sign_up("github", "7654321", "other")
        self.assertEqual(full.exception.status, 403)
        self.assertEqual(full.exception.details["code"], "node_full")
        with self.assertRaises(TenancyError) as also:
            registry.create_workspace(self.owner, "第三个")
        self.assertEqual(also.exception.details["code"], "node_full")
        self.assertEqual(self.counts(registry), before)

    def test_the_address_is_the_account_noreply_and_nothing_secret_is_stored(self):
        registry = self.registry(signup="open")
        principal = registry.sign_up("github", "1234567", "Hugo-XK")["principal"]
        self.assertEqual(principal["member"]["email"], "1234567+hugo-xk@users.noreply.github.com")
        control = Path(registry.control_path).read_text(errors="ignore")
        self.assertNotIn(principal["token"].rsplit(".", 1)[1], control)
        for provider, subject, login in (("gitlab", "1234567", "Hugo-XK"), ("github", "1234567x", "Hugo-XK"),
                                         ("github", "1234567", "bad login"), ("github", "1234567", "-hugo")):
            with self.assertRaises(TenancyError, msg=(provider, subject, login)):
                registry.sign_up(provider, subject, login)
        self.assertEqual(self.counts(registry), (2, 2, 1))

    def test_a_suspension_frees_no_slot_for_the_account_or_the_node(self):
        registry = self.registry(signup="open", max_workspaces=2, max_tenants=3)
        first = registry.sign_up("github", "1234567", "Hugo-XK")["principal"]
        second = registry.create_workspace(first, "第二个")["workspace"]
        registry.suspend(second["id"], "abuse")
        # The account still has a live workspace, so it signs in there; the
        # suspended one neither signs it out nor frees a slot.
        again = registry.sign_up("github", "1234567", "Hugo-XK")
        self.assertFalse(again["created"])
        self.assertEqual(again["principal"]["workspace"]["id"], first["workspace"]["id"])
        with self.assertRaises(TenancyError) as limit:
            registry.create_workspace(first, "第三个")
        self.assertEqual(limit.exception.details["code"], "workspace_limit")
        # The node has three workspaces and one of them is suspended: it is full.
        with self.assertRaises(TenancyError) as full:
            registry.sign_up("github", "7654321", "other")
        self.assertEqual(full.exception.details["code"], "node_full")
        self.assertEqual(self.counts(registry), (3, 3, 2))
        # An account whose only workspace is suspended is told so, not "unbound".
        registry.suspend(first["workspace"]["id"], "abuse")
        with self.assertRaises(TenancyError) as suspended:
            registry.sign_up("github", "1234567", "Hugo-XK")
        self.assertEqual(suspended.exception.details["code"], "workspace_suspended")
        self.assertEqual(self.counts(registry), (3, 3, 2))


class SuspensionTests(IdentityBase):
    """A suspended workspace is refused wherever a session or a token is resolved."""

    def counts(self):
        return tuple(int(self.registry.db.execute("SELECT COUNT(*) FROM %s" % table).fetchone()[0])
                     for table in ("workspaces", "members", "identities", "sessions", "invites"))

    def test_suspension_ends_every_session_and_deletes_nothing(self):
        viewer = self.viewer()
        linked = self.link(self.owner)["principal"]
        second = self.registry.sign_in("github", "4242")
        self.registry.open(self.workspace["id"])
        before = self.counts()
        result = self.registry.suspend(self.workspace["id"], "abuse report")
        self.assertTrue(result["changed"])
        self.assertEqual(result["revokedSessions"], 3)
        self.assertEqual(result["workspace"]["state"], "suspended")
        self.assertEqual(result["workspace"]["suspendedReason"], "abuse report")
        for token in (viewer["token"], linked["token"], second["token"]):
            with self.assertRaises(TenancyError, msg=token) as error:
                self.registry.authenticate(token)
            self.assertEqual(error.exception.status, 401)
        self.assertEqual(self.counts(), before, "a suspension deletes no row")
        self.assertEqual(self.registry.live_workspaces(), [])
        self.assertEqual([row["id"] for row in self.registry.active_workspaces()], [self.workspace["id"]])
        self.assertTrue(Path(self.workspace["path"]).is_file())
        self.assertEqual(len(self.registry.identities_of(self.owner["member"]["id"])), 1)
        # A session that outlives the revocation — another process suspended the
        # workspace while this one was minting — is refused by the guard itself.
        self.registry.db.execute("UPDATE sessions SET revoked=NULL WHERE id=?", (linked["session"]["id"],))
        with self.assertRaises(TenancyError) as refused:
            self.registry.authenticate(linked["token"])
        self.assertEqual(refused.exception.status, 403)
        self.assertEqual(refused.exception.details["code"], "workspace_suspended")
        again = self.registry.suspend(self.workspace["id"], "second notice")
        self.assertFalse(again["changed"])
        self.assertEqual(again["revokedSessions"], 0)
        self.assertEqual(again["workspace"]["suspendedReason"], "abuse report", "a repeat keeps the first reason")
        events = {row["action"]: row["detail"] for row in self.registry.audit(self.workspace["id"])}
        self.assertEqual(events["workspace.suspended"], {"reason": "abuse report"})

    def test_a_suspended_workspace_refuses_every_way_in_until_it_is_resumed(self):
        workspace_id = self.workspace["id"]
        club = self.registry.create_workspace(self.owner, "Club")["workspace"]
        linked = self.link(self.owner)["principal"]
        pending = self.registry.invite(linked, workspace_id, "late@example.com", "Late", "viewer")
        local = self.registry.reenter("owner@example.com", club["id"])
        self.registry.suspend(workspace_id)

        def refused(call, label):
            with self.assertRaises(TenancyError, msg=label) as error:
                call()
            self.assertEqual(error.exception.status, 403, label)
            self.assertEqual(error.exception.details["code"], "workspace_suspended", label)

        refused(lambda: self.registry.sign_in("github", "4242"), "sign in")
        refused(lambda: self.registry.sign_up("github", "4242", "hugo"), "sign up")
        refused(lambda: self.registry.invite(linked, workspace_id, "x@example.com", "X", "viewer"), "invite")
        refused(lambda: self.registry.accept(pending["token"]), "accept")
        refused(lambda: self.registry.switch(local["token"], workspace_id), "switch")
        refused(lambda: self.registry.reenter("owner@example.com", workspace_id), "re-enter")
        refused(lambda: self.registry.link_identity(workspace_id, self.owner["member"]["id"], "github", "999",
                                                   "other", revoke_session=linked["session"]["id"]), "link")
        # The refused switch wrote nothing: the session in the other workspace stands.
        self.assertEqual(self.registry.authenticate(local["token"])["workspace"]["id"], club["id"])
        self.assertEqual([row["id"] for row in self.registry.workspaces_for(local)], [club["id"]])
        self.assertEqual(len(self.registry.pending_invites(workspace_id)), 1, "a refused accept consumes no invite")

        resumed = self.registry.resume(workspace_id)
        self.assertTrue(resumed["changed"])
        self.assertEqual(resumed["workspace"]["state"], "active")
        self.assertIsNone(resumed["workspace"]["suspendedReason"])
        self.assertFalse(self.registry.resume(workspace_id)["changed"])
        # The sessions the suspension ended stay ended: members sign in again.
        with self.assertRaises(TenancyError):
            self.registry.authenticate(linked["token"])
        self.assertEqual(self.registry.sign_in("github", "4242")["workspace"]["id"], workspace_id)
        self.assertEqual(self.registry.accept(pending["token"])["role"], "viewer")
        self.assertEqual(self.registry.reenter("owner@example.com", workspace_id)["role"], "owner")
        actions = [row["action"] for row in self.registry.audit(workspace_id)]
        self.assertIn("workspace.resumed", actions)

    def test_someone_who_is_not_a_member_learns_nothing_about_a_suspended_workspace(self):
        club = self.registry.create_workspace(self.owner, "Club")["workspace"]
        club_owner = self.registry.switch(self.owner["token"], club["id"])
        outsider = self.registry.accept(
            self.registry.invite(club_owner, club["id"], "outsider@example.com", "Outsider", "viewer")["token"])
        linked = self.link(outsider, subject="555", login="outsider")["principal"]
        local = self.registry.accept(
            self.registry.invite(club_owner, club["id"], "second@example.com", "Second", "viewer")["token"])
        self.registry.suspend(self.workspace["id"])
        with self.assertRaises(TenancyError) as by_email:
            self.registry.switch(local["token"], self.workspace["id"])
        self.assertEqual(by_email.exception.status, 403)
        self.assertNotIn("code", by_email.exception.details)
        with self.assertRaises(TenancyError) as by_identity:
            self.registry.switch(linked["token"], self.workspace["id"])
        self.assertEqual(by_identity.exception.details["code"], "identity_not_linked")
        self.assertEqual(self.registry.authenticate(linked["token"])["workspace"]["id"], club["id"])
        self.assertEqual([row["id"] for row in self.registry.workspaces_for(linked)], [club["id"]])

    def test_old_control_databases_gain_the_suspension_columns(self):
        path = self.dir / "legacy-suspension.db"
        db = sqlite3.connect(path)
        db.executescript(
            "CREATE TABLE workspaces(id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'personal',"
            " path TEXT NOT NULL UNIQUE, created TEXT NOT NULL,"
            " deleted_at TEXT, deleted_reason TEXT, export_path TEXT);")
        db.close()
        upgraded = Registry(path, workspace_dir=self.dir / "legacy-workspaces",
                            exports_dir=self.dir / "legacy-exports", clock=lambda: self.clock[0])
        try:
            columns = {row["name"] for row in upgraded.db.execute("PRAGMA table_info(workspaces)")}
            self.assertIn("suspended_at", columns)
            self.assertIn("suspended_reason", columns)
        finally:
            upgraded.close_all()


class OperatorTests(IdentityBase):
    """The operator's methods take no actor and answer with metadata only."""

    def test_the_operator_reads_metadata_and_never_tenant_data(self):
        self.viewer()
        self.link(self.owner, subject="987654321", login="hugo")
        self.registry.invite(self.owner, self.workspace["id"], "pending@example.com", "Pending", "viewer")
        overview = self.registry.admin_overview()
        self.assertEqual(overview["node"], {"hosted": False, "signup": "invite", "maxWorkspaces": 5, "maxTenants": 0})
        self.assertEqual(overview["counts"], {"workspaces": 1, "active": 1, "suspended": 0, "deleted": 0,
                                              "members": 2, "sessions": 2, "identities": 1, "pendingInvites": 1})
        self.assertGreater(overview["bytes"], 0)
        rows = self.registry.admin_workspaces()
        self.assertEqual([row["id"] for row in rows], [self.workspace["id"]])
        row = rows[0]
        self.assertEqual(row["state"], "active")
        self.assertEqual((row["members"], row["sessions"], row["identities"], row["pendingInvites"]), (2, 2, 1, 1))
        self.assertEqual(row["lastSeen"], "1970-01-12T13:46:40+00:00")
        self.assertIsNone(row["export"])
        detail = self.registry.admin_workspace(self.workspace["id"])
        self.assertEqual(sorted((member["name"], member["role"]) for member in detail["members"]),
                         [("Friend", "viewer"), ("Hugo", "owner")])
        self.assertEqual([(item["provider"], item["login"]) for item in detail["identities"]], [("github", "hugo")])
        self.assertEqual({item["auth"] for item in detail["sessions"]}, {"local", "github"})
        blob = json.dumps([overview, rows, detail], ensure_ascii=False)
        for secret in ("owner@example.com", "viewer@example.com", "pending@example.com", "987654321",
                       str(self.workspace["path"]), "aer1"):
            self.assertNotIn(secret, blob)
        for ident in ("ws_missing", "", "not a workspace", None, 7):
            with self.assertRaises(TenancyError, msg=ident) as missing:
                self.registry.admin_workspace(ident)
            self.assertEqual(missing.exception.status, 404)

    def test_operator_deletion_exports_first_and_refuses_the_last_workspace(self):
        club = self.registry.create_workspace(self.owner, "Club")["workspace"]
        path = Path(self.registry.workspace_path(club["id"]))
        self.registry.open(club["id"])
        exported = []

        def export(ident):
            target = Path(self.registry.exports_dir) / (ident + ".json")
            target.write_text(json.dumps({"workspace": ident}))
            exported.append(ident)
            return target

        def failing(ident):
            raise RuntimeError("the disk is full")

        with self.assertRaises(TenancyError) as wrong:
            self.registry.admin_delete(club["id"], "wrong", export)
        self.assertEqual(wrong.exception.status, 400)
        self.assertEqual(exported, [])
        with self.assertRaises(RuntimeError):
            self.registry.admin_delete(club["id"], "Club", failing)
        self.assertEqual(self.registry.admin_workspace(club["id"])["workspace"]["state"], "active")
        self.assertTrue(path.is_file(), "a failed export leaves the workspace as it was")

        # A suspended workspace can be deleted; the suspension is cleared with it.
        self.registry.suspend(club["id"], "abuse")
        cleaned = []
        result = self.registry.admin_delete(club["id"], "Club", export, cleanup=lambda item: cleaned.append(item))
        self.assertEqual(exported, [club["id"]])
        self.assertEqual(result["deleted"], club["id"])
        self.assertTrue(Path(result["export"]).is_file())
        self.assertFalse(path.is_file())
        self.assertEqual(cleaned, [str(path)])
        summary = self.registry.admin_workspace(club["id"])["workspace"]
        self.assertEqual(summary["state"], "deleted")
        self.assertIsNone(summary["suspendedAt"])
        self.assertEqual(summary["export"], club["id"] + ".json")
        self.assertEqual(self.registry.identities_of(self.owner["member"]["id"]), [])
        self.assertEqual(self.registry.authenticate(self.owner["token"])["workspace"]["id"], self.workspace["id"])
        events = {row["action"]: row["detail"] for row in self.registry.audit(club["id"])}
        self.assertEqual(events["workspace.deleted"]["via"], "operator")
        for call in (lambda: self.registry.suspend(club["id"]),
                     lambda: self.registry.resume(club["id"]),
                     lambda: self.registry.admin_delete(club["id"], "Club", export)):
            with self.assertRaises(TenancyError, msg=call) as gone:
                call()
            self.assertEqual(gone.exception.status, 404)
        with self.assertRaises(TenancyError) as last:
            self.registry.admin_delete(self.workspace["id"], "我的档案", export)
        self.assertEqual(last.exception.status, 409)
        self.assertEqual(exported, [club["id"]], "the last workspace is refused before any export")
        counts = self.registry.admin_overview()["counts"]
        self.assertEqual((counts["workspaces"], counts["deleted"], counts["active"]), (1, 1, 1))

    def test_the_operator_audit_is_bounded_filtered_and_never_contains_a_token(self):
        club = self.registry.create_workspace(self.owner, "Club")["workspace"]
        for index in range(60):
            self.registry.invite(self.owner, self.workspace["id"], "p%d@example.com" % index, "P", "viewer")
        everything = self.registry.admin_audit()
        self.assertEqual(everything[0]["action"], "invite.created")
        self.assertEqual(len(self.registry.admin_audit(5)), 5)
        self.assertEqual(len(self.registry.admin_audit(0)), 1)
        self.assertLessEqual(len(self.registry.admin_audit(100000)), 500)
        with self.assertRaises(TenancyError):
            self.registry.admin_audit("many")
        only_club = self.registry.admin_audit(100, club["id"])
        self.assertTrue(only_club)
        self.assertEqual({row["workspaceId"] for row in only_club}, {club["id"]})
        blob = json.dumps(everything, ensure_ascii=False)
        self.assertNotIn("aer1", blob)
        self.assertNotIn(self.owner["token"].rsplit(".", 1)[1], blob)
        self.assertNotIn("owner@example.com", blob)


    def test_operator_deletion_that_loses_the_last_workspace_race_changes_nothing(self):
        club = self.registry.create_workspace(self.owner, "Club")["workspace"]
        path = Path(self.registry.workspace_path(club["id"]))
        self.registry.open(club["id"])
        in_club = self.registry.switch(self.owner["token"], club["id"])
        mate = self.registry.accept(
            self.registry.invite(in_club, club["id"], "mate@example.com", "Mate", "viewer")["token"])

        def export(ident):
            written = self.export(ident)
            # Another operator request removes the other workspace while this export is being written.
            self.registry.admin_delete(self.workspace["id"], "我的档案", self.export)
            return written

        with self.assertRaises(TenancyError) as lost:
            self.registry.admin_delete(club["id"], "Club", export)
        self.assertEqual(lost.exception.status, 409)
        self.assertEqual(lost.exception.details["code"], "last_workspace")
        self.assertEqual(lost.exception.details["export"], club["id"] + ".json")
        summary = self.registry.admin_workspace(club["id"])["workspace"]
        self.assertEqual(summary["state"], "active")
        self.assertIsNone(summary["export"])
        self.assertTrue(path.is_file())
        self.assertEqual(self.registry.authenticate(mate["token"])["workspace"]["id"], club["id"])
        self.assertNotIn("workspace.deleted", [row["action"] for row in self.registry.audit(club["id"])])


if __name__ == "__main__":
    unittest.main()


class ArtefactTenancyTests(unittest.TestCase):
    """Cross-tenant coverage for every hosted upload route over real HTTP."""

    ADMIN = "admin-" + "0123456789abcdef" * 2
    MARKER = b"TENANT-A-PRIVATE-MARKER"

    def setUp(self):
        from test_github_routes import Node
        from test_uploads import raw_call
        self.raw_call = raw_call
        self.node = Node(self, environment={"AERION_ADMIN_TOKEN": self.ADMIN})
        claimed = self.node.call("POST", "/api/session/claim",
                                 body={"name": "Hugo", "email": "owner@example.com",
                                       "workspaceName": "Alpha"})
        self.assertEqual(claimed.status, 200)
        self.ws_a = claimed.json()["workspace"]["id"]
        self.ws_b = self.node.call("POST", "/api/workspaces", body={"name": "Beta"},
                                   token=claimed.json()["token"]).json()["workspace"]["id"]
        switched = self.node.call("POST", "/api/session/switch",
                                  body={"workspaceId": self.ws_b}, token=claimed.json()["token"])
        self.assertEqual(switched.status, 200)
        self.token_b = switched.json()["token"]
        reentered = self.node.call("POST", "/api/session/reenter",
                                   body={"email": "owner@example.com", "workspaceId": self.ws_a})
        self.assertEqual(reentered.status, 200)
        self.token_a = reentered.json()["token"]

    def upload(self, token=None, marker=MARKER, query="kind=text&retention=workspace"):
        token = token or self.token_a
        response = self.raw_call(self.node, "POST", "/api/uploads?" + query, body=marker,
                                 headers={"Content-Type": "text/plain"}, token=token)
        self.assertEqual(response.status, 200)
        return response.json()["artifact"]["id"]

    def test_the_export_taken_before_deletion_carries_the_attachments_the_archive_names(self):
        import hashlib
        import json
        import stat
        import zipfile
        payload = b"TENANT-A-PRIVATE-MARKER-" * 2000
        uploaded = self.raw_call(self.node, "POST", "/api/uploads?kind=text&retention=workspace", body=payload,
                                 headers={"Content-Type": "text/plain"}, token=self.token_a)
        self.assertEqual(uploaded.status, 200)
        ident = uploaded.json()["artifact"]["id"]
        self.upload(marker=b"NEVER-NAMED-BY-THE-ARCHIVE")
        current = self.raw_call(self.node, "GET", "/api/state", token=self.token_a).json()
        # The archive names the upload with the record the upload route handed back.
        current["state"]["artifacts"] = [uploaded.json()["artifact"]]
        saved = self.raw_call(self.node, "POST", "/api/state", body=json.dumps(current).encode(),
                              headers={"Content-Type": "application/json"}, token=self.token_a)
        self.assertEqual(saved.status, 200)
        # The owner deletes Alpha from the other workspace, as the route requires.
        deleted = self.raw_call(self.node, "POST", "/api/workspaces/%s/delete" % self.ws_a,
                                body=json.dumps({"confirm": "Alpha"}).encode(),
                                headers={"Content-Type": "application/json"}, token=self.token_b)
        self.assertEqual(deleted.status, 200)
        self.assertEqual(deleted.json()["unexportedOrphanUploads"], 1)
        exports = self.node.dir / "exports"
        name = deleted.json()["export"]
        archive = json.loads((exports / name).read_text(encoding="utf-8"))
        package_name = name.replace(".private.json", ".artefacts.zip")
        package = exports / package_name
        self.assertEqual(stat.S_IMODE(package.stat().st_mode), 0o600)
        with zipfile.ZipFile(package) as export:
            manifest = json.loads(export.read("manifest.json"))
            digest = hashlib.sha256(export.read("manifest.json")).hexdigest()
            self.assertEqual(json.loads(export.read("archive.json")), archive["state"])
            self.assertEqual(export.read("artefacts/%s.bin" % ident), payload)
        self.assertEqual(archive["artefacts"], {"file": package_name, "bytes": package.stat().st_size,
                                                "manifestSha256": digest})
        self.assertEqual(manifest["kind"], "aerion-artefacts")
        self.assertEqual(manifest["files"], {ident: {"fileName": "artefacts/%s.bin" % ident,
                                                    "sha256": hashlib.sha256(payload).hexdigest(),
                                                    "kind": "text",
                                                    "contentType": "text/plain"}})
        self.assertNotIn(b"NEVER-NAMED", package.read_bytes(), "an upload the archive never names is not exported")
        self.assertFalse((self.node.dir / "artefacts" / self.ws_a).exists())

    def test_an_operator_deletion_states_the_uploads_it_did_not_export(self):
        import json
        self.upload(token=self.token_b, marker=b"BETA-NEVER-NAMED")
        deleted = self.raw_call(self.node, "POST", "/api/admin/workspaces/%s/delete" % self.ws_b,
                                body=json.dumps({"confirm": "Beta"}).encode(),
                                headers={"Content-Type": "application/json"}, token=self.ADMIN)
        self.assertEqual(deleted.status, 200)
        self.assertEqual(deleted.json()["unexportedOrphanUploads"], 1)
        exports = self.node.dir / "exports"
        self.assertEqual([path.name for path in exports.iterdir()], [deleted.json()["export"]],
                         "nothing was carried, so no package is written")
        archive = json.loads((exports / deleted.json()["export"]).read_text(encoding="utf-8"))
        self.assertNotIn("artefacts", archive)

    def companion(self, payload):
        """A companion package as the node writes it, with the hash of its manifest."""
        import hashlib
        import io
        import json
        from artefacts import export_manifest, write_package
        ident = "art_" + "b" * 32
        source = self.node.dir / "payload.bin"
        source.write_bytes(payload)
        carried = [({"id": ident, "sha256": hashlib.sha256(payload).hexdigest(), "content_type": "text/plain"}, source,
                    {"id": ident, "kind": "text"})]
        manifest = export_manifest(carried, "2026-12-30T05:00:00.000Z")
        out = io.BytesIO()
        write_package(out, manifest, {"artifacts": [{"id": ident, "kind": "text"}]}, carried)
        return out.getvalue(), hashlib.sha256(
            json.dumps(manifest, indent=2, ensure_ascii=False).encode("utf-8")).hexdigest()

    def staged(self, body, declared, digest, headers=None, token=None):
        return self.raw_call(self.node, "POST",
                             "/api/import/artefacts?bytes=%d&manifestSha256=%s" % (declared, digest),
                             body=body, headers=headers, token=token or self.token_a)

    def staging(self):
        return self.node.dir / "artefact-staging"

    def test_an_owner_streams_a_companion_package_and_it_is_staged_for_her_session(self):
        data, digest = self.companion(b"COMPANION-PACKAGE-BYTES-" * 300)
        self.assertEqual(list(self.staging().iterdir()), [], "a start leaves nothing staged")
        staged = self.staged(data, len(data), digest, headers={"Content-Type": "application/zip"})
        self.assertEqual(staged.status, 200, staged.raw[:200])
        body = staged.json()
        self.assertEqual(sorted(body), ["bytes", "import", "manifestSha256"])
        self.assertEqual((body["bytes"], body["manifestSha256"]), (len(data), digest))
        self.assertGreaterEqual(len(body["import"]), 40)
        files = list(self.staging().iterdir())
        self.assertEqual(len(files), 1)
        self.assertNotEqual(files[0].name, body["import"], "the token is never the file's name")
        self.assertEqual(oct(files[0].stat().st_mode & 0o777), "0o600")
        self.assertEqual(oct(self.staging().stat().st_mode & 0o777), "0o700")
        self.assertEqual(files[0].read_bytes(), data)
        # Chunked framing carries the same kind of package without a Content-Length.
        other, other_digest = self.companion(b"CHUNKED-COMPANION-" * 200)
        framed = (b"%x\r\n" % 100 + other[:100] + b"\r\n" + b"%x\r\n" % (len(other) - 100)
                  + other[100:] + b"\r\n0\r\n\r\n")
        chunked = self.staged(framed, len(other), other_digest, headers={"Transfer-Encoding": "chunked"})
        self.assertEqual(chunked.status, 200, chunked.raw[:200])
        self.assertEqual(chunked.json()["bytes"], len(other))
        self.assertEqual(len(list(self.staging().iterdir())), 2)

    def test_a_companion_that_fails_its_declaration_is_refused_and_leaves_nothing(self):
        data, digest = self.companion(b"COMPANION-PACKAGE-BYTES-" * 300)
        cases = [("length_mismatch", lambda: self.staged(data, len(data) + 1, digest)),
                 ("manifest_mismatch", lambda: self.staged(data, len(data), "0" * 64)),
                 ("artefact_export_corrupt", lambda: self.staged(data[:-40] + bytes(40), len(data), digest)),
                 ("invalid_digest", lambda: self.staged(data, len(data), "zz")),
                 ("invalid_length", lambda: self.staged(data, -1, digest))]
        for code, call in cases:
            response = call()
            self.assertEqual((response.status, response.json().get("code")), (400, code), response.raw[:200])
        self.assertEqual(list(self.staging().iterdir()), [])
        # A chunked body that goes on past the declared size.
        framed = b"%x\r\n" % (len(data) + 5) + data + b"12345\r\n0\r\n\r\n"
        longer = self.staged(framed, len(data), digest, headers={"Transfer-Encoding": "chunked"})
        self.assertEqual((longer.status, longer.json().get("code")), (400, "length_mismatch"), longer.raw[:200])
        self.assertEqual(list(self.staging().iterdir()), [])

    def test_a_companion_the_volumes_cannot_hold_is_refused_with_507(self):
        data, digest = self.companion(b"COMPANION-PACKAGE-BYTES-" * 300)
        enormous = 1 << 62
        refused = self.staged(data, enormous, digest, headers={"Content-Length": str(enormous)})
        self.assertEqual(refused.status, 507, refused.raw[:200])
        self.assertEqual(refused.json(), {"error": "Not enough space to stage the package",
                                          "code": "insufficient_storage"})
        self.assertEqual(list(self.staging().iterdir()), [])

    def test_the_staging_route_keeps_the_guards_of_the_upload_route(self):
        data, digest = self.companion(b"COMPANION-PACKAGE-BYTES-" * 300)
        cross_site = self.staged(data, len(data), digest, headers={"Sec-Fetch-Site": "cross-site"})
        self.assertEqual(cross_site.status, 403)
        anonymous = self.staged(data, len(data), digest, token="not-a-session")
        self.assertEqual(anonymous.status, 401)
        self.assertEqual(list(self.staging().iterdir()), [])

    def test_only_post_stages_a_companion_package(self):
        data, digest = self.companion(b"COMPANION-PACKAGE-BYTES-" * 300)
        path = "/api/import/artefacts?bytes=%d&manifestSha256=%s" % (len(data), digest)
        # A GET is a read the node serves, so it reaches the route; it must not
        # stage what it carries. The other methods never reach the route.
        got = self.raw_call(self.node, "GET", path, body=data, headers={"Content-Type": "application/zip"},
                            token=self.token_a)
        self.assertEqual((got.status, got.json()), (405, {"error": "Method not allowed"}), got.raw[:200])
        self.assertEqual(got.header("Allow"), "POST")
        self.assertEqual(list(self.staging().iterdir()), [], "a refused method stages nothing")
        for method in ("PUT", "DELETE"):
            refused = self.raw_call(self.node, method, path, token=self.token_a)
            self.assertEqual(refused.status, 405, method)
        self.assertEqual(list(self.staging().iterdir()), [])
        # The method the route is documented with still stages the package.
        staged = self.staged(data, len(data), digest, headers={"Content-Type": "application/zip"})
        self.assertEqual((staged.status, len(list(self.staging().iterdir()))), (200, 1))

    def companions(self, *payloads):
        """A companion package whose manifest declares one member per payload."""
        import hashlib
        import io
        import json
        from artefacts import export_manifest, write_package
        carried, records = [], []
        for index, payload in enumerate(payloads):
            ident = "art_" + chr(ord("b") + index) * 32
            source = self.node.dir / ("payload-%d.bin" % index)
            source.write_bytes(payload)
            carried.append(({"id": ident, "sha256": hashlib.sha256(payload).hexdigest(),
                             "content_type": "text/plain"}, source, {"id": ident, "kind": "text"}))
            records.append({"id": ident, "kind": "text"})
        manifest = export_manifest(carried, "2026-12-30T05:00:00.000Z")
        out = io.BytesIO()
        write_package(out, manifest, {"artifacts": records}, carried)
        return out.getvalue(), hashlib.sha256(
            json.dumps(manifest, indent=2, ensure_ascii=False).encode("utf-8")).hexdigest()

    def staged_events(self, token=None):
        """The audit page a member reads, and its `artefact.staged` rows."""
        import json
        response = self.node.call("GET", "/api/audit?limit=200", token=token or self.token_a)
        self.assertEqual(response.status, 200, response.raw[:200])
        events = response.json()["events"]
        return json.dumps(events), [event for event in events if event["action"] == "artefact.staged"]

    def test_a_staged_companion_package_writes_one_audit_row_that_carries_counts_only(self):
        import io
        import json
        import zipfile
        data, digest = self.companions(b"FIRST-MEMBER-CONTENT-" * 40, b"SECOND-MEMBER-CONTENT-" * 60)
        manifest = json.loads(zipfile.ZipFile(io.BytesIO(data)).read("manifest.json"))
        self.assertEqual(len(manifest["files"]), 2)
        # An upload by the same session names the member its rows are written by.
        self.upload()
        _, rows = self.staged_events()
        self.assertEqual(rows, [])
        staged = self.staged(data, len(data), digest, headers={"Content-Type": "application/zip"})
        self.assertEqual(staged.status, 200, staged.raw[:200])
        answer = staged.json()
        text, rows = self.staged_events()
        # One row per staged package, and it is the newest event.
        self.assertEqual(len(rows), 1, text[:600])
        row = rows[0]
        newest = json.loads(text)[0]
        self.assertEqual((newest["id"], newest["action"]), (row["id"], "artefact.staged"))
        uploaded = [event for event in json.loads(text) if event["action"] == "artefact.uploaded"]
        self.assertEqual((row["memberId"], row["actorKind"], row["actorId"], row["outcome"]),
                         (uploaded[0]["memberId"], "member", uploaded[0]["memberId"], "ok"))
        # The agreed fields, and nothing else: the bytes as received and the
        # number of members the manifest declares.
        self.assertEqual(row["detail"], {"bytes": len(data), "files": 2})
        self.assertEqual(row["detail"]["bytes"], answer["bytes"])
        # The row never carries the import token, a member's name, hash or
        # content, or the manifest hash the minimal default leaves out.
        forbidden = [answer["import"], answer["manifestSha256"],
                     "FIRST-MEMBER-CONTENT", "SECOND-MEMBER-CONTENT"]
        for entry in manifest["files"].values():
            forbidden += [entry["fileName"], entry["sha256"]]
        for value in forbidden:
            self.assertNotIn(value, text, "the audit page carries a value it must not: " + value)
        # The row belongs to the workspace of the member who staged the package.
        _, other = self.staged_events(token=self.token_b)
        self.assertEqual(other, [])

    def test_a_refused_staging_writes_no_audit_row(self):
        data, digest = self.companion(b"COMPANION-PACKAGE-BYTES-" * 300)
        enormous = 1 << 62
        framed = b"%x\r\n" % (len(data) + 5) + data + b"12345\r\n0\r\n\r\n"
        refused = [("invalid_length", lambda: self.staged(data, -1, digest)),
                   ("length_mismatch", lambda: self.staged(data, len(data) + 1, digest)),
                   ("length_mismatch", lambda: self.staged(framed, len(data), digest,
                                                          headers={"Transfer-Encoding": "chunked"})),
                   ("manifest_mismatch", lambda: self.staged(data, len(data), "0" * 64)),
                   ("artefact_export_corrupt",
                    lambda: self.staged(data[:-40] + bytes(40), len(data), digest)),
                   ("insufficient_storage",
                    lambda: self.staged(data, enormous, digest, headers={"Content-Length": str(enormous)})),
                   ("session_binding_changed",
                    lambda: self.staged(data, len(data), digest, headers={"X-Aerion-Workspace": self.ws_b}))]
        _, rows = self.staged_events()
        self.assertEqual(rows, [])
        for code, call in refused:
            response = call()
            self.assertEqual(response.json().get("code"), code, response.raw[:200])
        cross_site = self.staged(data, len(data), digest, headers={"Sec-Fetch-Site": "cross-site"})
        self.assertEqual(cross_site.status, 403)
        anonymous = self.staged(data, len(data), digest, token="not-a-session")
        self.assertEqual(anonymous.status, 401)
        self.assertEqual(list(self.staging().iterdir()), [])
        _, rows = self.staged_events()
        self.assertEqual(rows, [])

    def test_an_archive_that_is_not_an_object_is_refused_as_an_invalid_archive(self):
        # A number, a boolean or a list is no export. The import is refused as it
        # was before attachments existed, whether or not a package is offered:
        # not with a server error, and not as an export that needs a package.
        count = lambda: len(self.raw_call(self.node, "GET", "/api/session", token=self.token_a).json()["workspaces"])
        before = count()
        for archive in (5, True, ["artefacts"]):
            for offered in ({}, {"artefacts": {"import": "anything"}}):
                refused = self.json_call("/api/workspaces/import", dict({"name": "No", "archive": archive}, **offered),
                                         self.token_a)
                self.assertEqual((refused.status, refused.json()), (400, {"error": "Invalid workspace archive"}),
                                 (archive, offered, refused.raw[:200]))
        self.assertEqual(count(), before, "a refused import leaves no workspace behind")

    def json_call(self, path, body, token):
        return self.raw_call(self.node, "POST", path, body=json.dumps(body).encode(),
                             headers={"Content-Type": "application/json"}, token=token)

    def test_an_export_restored_to_a_new_workspace_keeps_its_attachments_readable(self):
        import json
        payload = b"SESSION-RETAINED-ATTACHMENT-" * 200
        uploaded = self.raw_call(self.node, "POST", "/api/uploads?kind=text&retention=session", body=payload,
                                 headers={"Content-Type": "text/plain"}, token=self.token_a)
        self.assertEqual(uploaded.status, 200, uploaded.raw[:200])
        view = uploaded.json()["artifact"]
        self.assertEqual(view["retention"], "session")
        current = self.raw_call(self.node, "GET", "/api/state", token=self.token_a).json()
        current["state"]["artifacts"] = [view]
        self.assertEqual(self.json_call("/api/state", current, self.token_a).status, 200)
        deleted = self.json_call("/api/workspaces/%s/delete" % self.ws_a, {"confirm": "Alpha"}, self.token_b)
        self.assertEqual(deleted.status, 200, deleted.raw[:200])
        exports = self.node.dir / "exports"
        archive = json.loads((exports / deleted.json()["export"]).read_text(encoding="utf-8"))
        package = (exports / archive["artefacts"]["file"]).read_bytes()
        staged = self.staged(package, archive["artefacts"]["bytes"], archive["artefacts"]["manifestSha256"],
                             token=self.token_b)
        self.assertEqual(staged.status, 200, staged.raw[:200])
        claim = {"name": "Restored", "archive": archive, "artefacts": {"import": staged.json()["import"]}}
        # Check the actual response boundary. Looking after the HTTP call
        # returns can miss a cleanup that races the client.
        from http.server import BaseHTTPRequestHandler
        from unittest.mock import patch
        published = []
        end_headers = BaseHTTPRequestHandler.end_headers
        def observe(handler):
            if handler.path == "/api/workspaces/import":
                published.append(list(self.staging().iterdir()))
            return end_headers(handler)
        with patch.object(BaseHTTPRequestHandler, "end_headers", observe):
            restored = self.json_call("/api/workspaces/import", claim, self.token_b)
        self.assertEqual(published, [[]])
        self.assertEqual(restored.status, 200, restored.raw[:300])
        ident = restored.json()["workspace"]["id"]
        self.assertEqual(list(self.staging().iterdir()), [], "the package is removed once it is used")
        switched = self.json_call("/api/session/switch", {"workspaceId": ident}, self.token_b)
        self.assertEqual(switched.status, 200, switched.raw[:200])
        token = switched.json()["token"]
        listed = self.raw_call(self.node, "GET", "/api/uploads", token=token).json()["uploads"]
        self.assertEqual([item["artifact"]["id"] for item in listed], [view["id"]])
        self.assertEqual(listed[0]["artifact"]["retention"], "workspace",
                         "a session-retained attachment is restored for the workspace")
        content = self.raw_call(self.node, "GET", "/api/uploads/%s/content" % view["id"], token=token)
        self.assertEqual(content.status, 200)
        self.assertEqual(content.raw, payload)
        # The claim was spent by the restore.
        again = self.json_call("/api/workspaces/import", claim, token)
        self.assertEqual((again.status, again.json().get("code")), (404, "import_not_found"))

    def test_an_import_refuses_a_package_that_is_not_the_companion_of_its_export(self):
        import io
        import json
        import zipfile
        data, digest = self.companion(b"COMPANION-PACKAGE-BYTES-" * 300)
        staged = self.staged(data, len(data), digest)
        self.assertEqual(staged.status, 200, staged.raw[:200])
        claim = {"import": staged.json()["import"]}
        with zipfile.ZipFile(io.BytesIO(data)) as bundle:
            state = json.loads(bundle.read("archive.json"))
        described = {"format": "aerion-workspace-v1", "state": state, "research": [],
                     "artefacts": {"file": "x.zip", "bytes": len(data), "manifestSha256": digest}}
        before = len(self.raw_call(self.node, "GET", "/api/session", token=self.token_a).json()["workspaces"])
        # Another session cannot spend the claim, and the package stays for its own session.
        other = self.json_call("/api/workspaces/import", {"name": "No", "archive": described, "artefacts": claim},
                               self.token_b)
        self.assertEqual((other.status, other.json().get("code")), (404, "import_not_found"), other.raw[:200])
        self.assertEqual(len(list(self.staging().iterdir())), 1)
        # The archive describes another package than the one the claim names.
        other_package = dict(described, artefacts=dict(described["artefacts"], manifestSha256="0" * 64))
        mismatch = self.json_call("/api/workspaces/import", {"name": "No", "archive": other_package,
                                                             "artefacts": claim}, self.token_a)
        self.assertEqual((mismatch.status, mismatch.json().get("code")), (409, "artefact_import_mismatch"),
                         mismatch.raw[:200])
        self.assertEqual(list(self.staging().iterdir()), [])
        # An export that names a companion is not restored without it; a claim is not taken without one.
        needed = self.json_call("/api/workspaces/import", {"name": "No", "archive": described}, self.token_a)
        self.assertEqual((needed.status, needed.json().get("code")), (400, "artefacts_required"), needed.raw[:200])
        bare = dict(described, artefacts=None)
        del bare["artefacts"]
        stray_claim = self.json_call("/api/workspaces/import", {"name": "No", "archive": bare,
                                                                "artefacts": {"import": "anything"}}, self.token_a)
        self.assertEqual((stray_claim.status, stray_claim.json().get("code")), (400, "invalid_import"),
                         stray_claim.raw[:200])
        after = len(self.raw_call(self.node, "GET", "/api/session", token=self.token_a).json()["workspaces"])
        self.assertEqual(after, before, "a refused import creates no workspace")

    def tamper(self, token, payload):
        """Upload, let the archive name it, then replace the bytes on disk."""
        uploaded = self.raw_call(self.node, "POST", "/api/uploads?kind=text&retention=workspace", body=payload,
                                 headers={"Content-Type": "text/plain"}, token=token)
        view = uploaded.json()["artifact"]
        current = self.raw_call(self.node, "GET", "/api/state", token=token).json()
        current["state"]["artifacts"] = current["state"]["artifacts"] + [view]
        self.assertEqual(self.json_call("/api/state", current, token).status, 200)
        (self.node.dir / "artefacts" / self.ws_a / view["id"]).write_bytes(b"not the recorded bytes")
        return view["id"]

    def test_an_upload_whose_bytes_fail_their_hash_is_left_out_counted_and_removed(self):
        self.tamper(self.token_a, b"RECORDED-BYTES-" * 100)
        exports = self.node.dir / "exports"
        deleted = self.json_call("/api/workspaces/%s/delete" % self.ws_a, {"confirm": "Alpha"}, self.token_b)
        self.assertEqual(deleted.status, 200, deleted.raw[:200])
        self.assertEqual(tuple(deleted.json()[key] for key in
                               ("exportedUploads", "unexportedOrphanUploads", "unexportedIntegrityFailedUploads")),
                         (0, 0, 1))
        self.assertEqual([path.name for path in exports.iterdir()], [deleted.json()["export"]],
                         "nothing was carried, so no package is written")
        self.assertNotIn("artefacts", json.loads((exports / deleted.json()["export"]).read_text(encoding="utf-8")),
                         "the JSON export names no package")
        self.assertFalse((self.node.dir / "artefacts" / self.ws_a).exists(), "the bytes go with the workspace")

    def test_an_operator_deletion_counts_the_uploads_that_failed_their_hash(self):
        uploaded = self.raw_call(self.node, "POST", "/api/uploads?kind=text&retention=workspace", body=b"RECORDED",
                                 headers={"Content-Type": "text/plain"}, token=self.token_b)
        view = uploaded.json()["artifact"]
        current = self.raw_call(self.node, "GET", "/api/state", token=self.token_b).json()
        current["state"]["artifacts"] = [view]
        self.assertEqual(self.json_call("/api/state", current, self.token_b).status, 200)
        self.upload(token=self.token_b, marker=b"HEALTHY-BUT-NEVER-NAMED")
        (self.node.dir / "artefacts" / self.ws_b / view["id"]).write_bytes(b"replaced")
        deleted = self.json_call("/api/admin/workspaces/%s/delete" % self.ws_b, {"confirm": "Beta"}, self.ADMIN)
        self.assertEqual(deleted.status, 200, deleted.raw[:200])
        self.assertEqual(tuple(deleted.json()[key] for key in
                               ("exportedUploads", "unexportedOrphanUploads", "unexportedIntegrityFailedUploads")),
                         (0, 1, 1))

    def test_a_workspace_without_attachments_exports_no_package_and_restores_as_before(self):
        exports = self.node.dir / "exports"
        deleted = self.json_call("/api/admin/workspaces/%s/delete" % self.ws_b, {"confirm": "Beta"}, self.ADMIN)
        self.assertEqual(deleted.status, 200, deleted.raw[:200])
        self.assertEqual(tuple(deleted.json()[key] for key in
                               ("exportedUploads", "unexportedOrphanUploads", "unexportedIntegrityFailedUploads")),
                         (0, 0, 0))
        self.assertEqual([path.name for path in exports.iterdir()], [deleted.json()["export"]])
        archive = json.loads((exports / deleted.json()["export"]).read_text(encoding="utf-8"))
        self.assertNotIn("artefacts", archive, "an export with nothing to carry names no package")
        restored = self.json_call("/api/workspaces/import", {"name": "Beta again", "archive": archive}, self.token_a)
        self.assertEqual(restored.status, 200, restored.raw[:200])
        self.assertEqual(restored.json()["imported"], True)

    def test_every_upload_route_refuses_another_workspace(self):
        ident = self.upload()
        self.assertTrue((self.node.dir / "artefacts" / self.ws_a / ident).is_file())
        self.assertFalse((self.node.dir / "artefacts" / self.ws_b / ident).exists())
        self.assertEqual(self.raw_call(self.node, "GET", "/api/uploads", token=self.token_a).json()
                         ["uploads"][0]["artifact"]["id"], ident)
        listed_b = self.raw_call(self.node, "GET", "/api/uploads", token=self.token_b)
        self.assertEqual(listed_b.status, 200)
        self.assertEqual(listed_b.json(), {"uploads": []})
        for path in ("/api/uploads/" + ident, "/api/uploads/%s/content" % ident):
            response = self.raw_call(self.node, "GET", path, token=self.token_b)
            self.assertEqual(response.status, 404, path)
            self.assertNotIn(self.MARKER, response.raw)
        refused = self.raw_call(self.node, "POST", "/api/uploads/%s/delete" % ident,
                                token=self.token_b)
        self.assertEqual(refused.status, 404)
        self.assertTrue((self.node.dir / "artefacts" / self.ws_a / ident).is_file(),
                        "another workspace cannot delete the bytes")
        other = self.upload(token=self.token_b, marker=b"TENANT-B-PRIVATE-MARKER")
        self.assertEqual(self.raw_call(self.node, "GET", "/api/uploads/" + other,
                                       token=self.token_a).status, 404)
        self.assertEqual(self.raw_call(self.node, "GET", "/api/uploads/%s/content" % other,
                                       token=self.token_a).status, 404)
        self.assertEqual(self.raw_call(self.node, "POST", "/api/uploads/%s/delete" % other,
                                       token=self.token_a).status, 404)
        anonymous = self.raw_call(self.node, "GET", "/api/uploads/%s/content" % ident)
        self.assertEqual(anonymous.status, 401)
        denied = self.raw_call(self.node, "DELETE", "/api/uploads/%s/content" % ident,
                               token=self.token_a)
        self.assertEqual(denied.status, 405)

    def test_operator_metadata_never_exposes_upload_bytes_ids_hashes_or_paths(self):
        ident = self.upload()
        artifact = self.raw_call(self.node, "GET", "/api/uploads/" + ident,
                                 token=self.token_a).json()["artifact"]
        deleted = self.raw_call(self.node, "POST", "/api/uploads/%s/delete" % ident,
                                token=self.token_a)
        self.assertEqual(deleted.status, 200, deleted.raw)
        admin = {"Authorization": "Bearer " + self.ADMIN}
        paths = ("/api/admin/overview", "/api/admin/workspaces",
                 "/api/admin/workspaces/" + self.ws_a, "/api/admin/audit?limit=200")
        blob = b""
        for path in paths:
            response = self.raw_call(self.node, "GET", path, headers=admin)
            self.assertEqual(response.status, 200, path)
            blob += response.raw
        text = blob.decode("utf-8")
        for secret in (ident, artifact["contentSha256"], str(self.node.dir), "/artefacts",
                       self.MARKER.decode("utf-8")):
            self.assertNotIn(secret, text)
        self.assertIn("artefact.uploaded", text, "the operator still sees the action kind")
        self.assertIn("artefact.deleted", text, "the operator still sees the action kind")

    def test_deleting_a_workspace_purges_its_artefacts_and_keeps_another_tenant(self):
        keep = self.upload()
        gone = self.upload(token=self.token_b, marker=b"TENANT-B-PRIVATE-MARKER")
        self.assertTrue((self.node.dir / "artefacts" / self.ws_b / gone).is_file())
        admin = {"Authorization": "Bearer " + self.ADMIN, "Content-Type": "application/json"}
        deleted = self.raw_call(self.node, "POST",
                                "/api/admin/workspaces/" + self.ws_b + "/delete",
                                body=json.dumps({"confirm": "Beta"}).encode(), headers=admin)
        self.assertEqual(deleted.status, 200, deleted.raw)
        self.assertEqual(deleted.json()["deleted"], self.ws_b)
        self.assertFalse((self.node.dir / "artefacts" / self.ws_b).exists(),
                         "deleting a workspace removes its artefact prefix")
        self.assertTrue((self.node.dir / "artefacts" / self.ws_a / keep).is_file(),
                        "another tenant's artefacts are untouched")
        self.assertEqual(self.raw_call(self.node, "GET", "/api/uploads/" + keep,
                                       token=self.token_a).status, 200)

    def binding(self, token):
        session = self.raw_call(self.node, "GET", "/api/session", token=token).json()
        return {
            "X-Aerion-Workspace": session["workspace"]["id"],
            "X-Aerion-Session": session["session"]["id"],
        }

    def test_upload_routes_validate_bindings_before_touching_bytes(self):
        bind_a, bind_b = self.binding(self.token_a), self.binding(self.token_b)
        rev_a = self.raw_call(self.node, "GET", "/api/state", token=self.token_a).json()["revision"]
        rev_b = self.raw_call(self.node, "GET", "/api/state", token=self.token_b).json()["revision"]
        self.assertEqual(rev_a, rev_b, "the stale-binding case is tested at equal revisions")
        ident = self.upload()
        path_a = self.node.dir / "artefacts" / self.ws_a / ident
        self.assertTrue(path_a.is_file())
        calls = [
            ("GET", "/api/uploads", None),
            ("GET", "/api/uploads/" + ident, None),
            ("GET", "/api/uploads/%s/content" % ident, None),
            ("POST", "/api/uploads?kind=text&retention=workspace", self.MARKER + b"-STALE"),
            ("POST", "/api/uploads/%s/delete" % ident, None),
        ]
        for method, route, body in calls:
            headers = {"Content-Type": "text/plain"} if body is not None else {}
            stale = self.raw_call(self.node, method, route, body=body or b"",
                                  headers={**headers, **bind_b}, token=self.token_a)
            self.assertEqual((stale.status, stale.json().get("code")),
                             (409, "session_binding_changed"), (method, route))
            if "content" in route or route == "/api/uploads":
                self.assertNotIn(self.MARKER, stale.raw)
            reverse = self.raw_call(self.node, method, route, body=body or b"",
                                    headers={**headers, **bind_a}, token=self.token_b)
            self.assertEqual((reverse.status, reverse.json().get("code")),
                             (409, "session_binding_changed"), (method, route, "reverse"))
            if "content" in route or route == "/api/uploads":
                self.assertNotIn(self.MARKER, reverse.raw)
        self.assertTrue(path_a.is_file(), "a stale delete never removes the bytes")
        self.assertEqual(path_a.read_bytes(), self.MARKER)
        self.assertEqual(self.raw_call(self.node, "GET", "/api/uploads", token=self.token_a).json()
                         ["uploads"][0]["artifact"]["id"], ident)
        self.assertEqual(self.raw_call(self.node, "GET", "/api/uploads", token=self.token_b).json(),
                         {"uploads": []})
        self.assertEqual(len(list((self.node.dir / "artefacts" / self.ws_a).iterdir())), 1)
        partial = self.raw_call(self.node, "GET", "/api/uploads",
                                headers={"X-Aerion-Workspace": self.ws_a}, token=self.token_a)
        self.assertEqual(partial.status, 409)
        legacy = self.raw_call(self.node, "GET", "/api/uploads/%s/content" % ident,
                               token=self.token_a)
        self.assertEqual((legacy.status, legacy.raw), (200, self.MARKER))

    def test_viewer_and_revoked_sessions_are_denied_without_side_effects(self):
        bind_a = self.binding(self.token_a)
        ident = self.upload()
        path_a = self.node.dir / "artefacts" / self.ws_a / ident

        def json_call(method, route, body=None, token=self.token_a):
            response = self.raw_call(self.node, method, route,
                                     body=json.dumps(body).encode() if body is not None else b"",
                                     headers={"Content-Type": "application/json"}, token=token)
            return response

        invite = json_call("POST", "/api/workspaces/%s/invites" % self.ws_a,
                           {"email": "viewer@example.com", "name": "Viewer", "role": "viewer"})
        self.assertEqual(invite.status, 200, invite.raw)
        accepted = json_call("POST", "/api/session/accept", {"token": invite.json()["token"]}, token=None)
        self.assertEqual(accepted.status, 200, accepted.raw)
        viewer = accepted.json()
        self.assertEqual(viewer["role"], "viewer")
        bind_v = {
            "X-Aerion-Workspace": viewer["workspace"]["id"],
            "X-Aerion-Session": viewer["session"]["id"],
        }
        viewer_token = viewer["token"]
        read = self.raw_call(self.node, "GET", "/api/uploads/%s/content" % ident,
                             headers=bind_v, token=viewer_token)
        self.assertEqual((read.status, read.raw), (200, self.MARKER), "a viewer may read")
        for headers, token, status in (
            ({**{"Content-Type": "text/plain"}, **bind_v}, viewer_token, 403),
            ({**{"Content-Type": "text/plain"}, **bind_a}, viewer_token, 403),
        ):
            refused = self.raw_call(self.node, "POST", "/api/uploads?kind=text&retention=workspace",
                                    body=b"VIEWER-BYTES", headers=headers, token=token)
            self.assertEqual(refused.status, status, refused.raw)
        refused_delete = self.raw_call(self.node, "POST", "/api/uploads/%s/delete" % ident,
                                       headers=bind_v, token=viewer_token)
        self.assertEqual(refused_delete.status, 403)
        self.assertEqual(path_a.read_bytes(), self.MARKER)
        self.assertEqual(len(list((self.node.dir / "artefacts" / self.ws_a).iterdir())), 1)

        # Revoke the viewer's session, then prove the revoked token is refused
        # before any read, upload or delete even with its stale binding headers.
        revoked = json_call("POST", "/api/workspaces/%s/sessions/%s" % (self.ws_a, viewer["session"]["id"]),
                            {"action": "revoke"})
        self.assertEqual(revoked.status, 200, revoked.raw)
        stale_headers = {
            "X-Aerion-Workspace": viewer["workspace"]["id"],
            "X-Aerion-Session": viewer["session"]["id"],
        }
        checks = [
            ("GET", "/api/uploads/" + ident, b"", {}),
            ("GET", "/api/uploads/%s/content" % ident, b"", {}),
            ("POST", "/api/uploads?kind=text&retention=workspace", b"REVOKED-BYTES",
             {"Content-Type": "text/plain"}),
            ("POST", "/api/uploads/%s/delete" % ident, b"", {}),
        ]
        for method, route, body, headers in checks:
            refused = self.raw_call(self.node, method, route, body=body,
                                    headers={**headers, **stale_headers}, token=viewer_token)
            self.assertEqual(refused.status, 401, (method, route))
            if "content" in route or route == "/api/uploads":
                self.assertNotIn(self.MARKER, refused.raw)
        self.assertEqual(path_a.read_bytes(), self.MARKER)
        self.assertEqual(len(list((self.node.dir / "artefacts" / self.ws_a).iterdir())), 1)
        self.assertEqual(self.raw_call(self.node, "GET", "/api/uploads", headers=bind_a,
                                       token=self.token_a).json()["uploads"][0]["artifact"]["id"],
                         ident)

    def test_sync_routes_are_scoped_to_the_authenticated_workspace(self):
        ident = self.upload()
        changes_a = self.raw_call(self.node, "GET", "/api/sync/changes", token=self.token_a)
        changes_b = self.raw_call(self.node, "GET", "/api/sync/changes", token=self.token_b)
        self.assertEqual((changes_a.status, changes_b.status), (200, 200))
        self.assertNotEqual(changes_a.json().get("epoch"), changes_b.json().get("epoch"))
        self.assertNotIn(ident, changes_a.raw.decode("utf-8"))
        self.assertNotIn(ident, changes_b.raw.decode("utf-8"))
        merged = self.raw_call(self.node, "POST", "/api/sync/merge",
                               body=json.dumps(changes_b.json()).encode(),
                               headers={"Content-Type": "application/json"},
                               token=self.token_b)
        self.assertEqual(merged.status, 200)
