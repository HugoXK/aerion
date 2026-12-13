import json
import sqlite3
import tempfile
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


if __name__ == "__main__":
    unittest.main()
