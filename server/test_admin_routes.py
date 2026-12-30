"""HTTP tests for the operator console: a real service on loopback.

The node runs in a thread with an admin token in its environment, and every
request goes over a real socket, so the status codes, the headers and the
refusals are the ones an operator's browser would meet. GitHub is the fake
opener of the sign-in tests, so nothing here leaves the machine.

Author: HugoXK. Python standard library only.
"""
import hashlib
import json
import os
import sqlite3
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from service import serve
from test_github_routes import BOOTSTRAP, CODE, PUBLIC_HOST, Flow, Node

ADMIN = "admin-" + "0123456789abcdef" * 2
UNKNOWN = "ws_" + "0" * 32
READ_ROUTES = ("/api/admin/overview", "/api/admin/workspaces", "/api/admin/audit",
               "/api/admin/metrics", "/api/admin/metrics/history",
               "/api/admin/workspaces/" + UNKNOWN)
WRITE_ROUTES = ("/api/admin/workspaces/%s/suspend", "/api/admin/workspaces/%s/resume",
                "/api/admin/workspaces/%s/delete")
MARKER = "OPERATOR-CONSOLE-PRIVATE-MARKER"
OTHER_GENERATED_AT = "2026-02-02T00:00:00.000Z"
STATE = {
    "version": 2,
    "missions": [],
    "flights": [{
        "id": "console-flight",
        "date": "2026-01-02",
        "from": "PVG",
        "to": "SFO",
        "status": "flown",
        "marketingCarrier": "MU",
        "aircraftActual": "B789",
        "flightNumber": "MU1",
        "note": MARKER,
    }],
}


def public_snapshot(generated_at="2026-01-01T00:00:00.000Z"):
    """A sealed public snapshot: the same shape the app publishes, signed here."""
    snapshot = {
        "snapshotVersion": 3,
        "kind": "aerion-public",
        "generatedAt": generated_at,
        "taxonomyVersion": "2026.12.1",
        "aggregates": {"flights": 1, "airports": 2, "airlines": 1, "aircraft": 1, "km": 9877},
        "coverage": {"airlines": {"seen": 1, "total": 100}, "aircraft": {"seen": 1, "total": 100},
                     "families": {"seen": 1, "total": 20}},
        "airlines": [["MU", 1]],
        "aircraft": [["B789", 1]],
        "revokedAt": None,
    }
    payload = json.dumps(snapshot, ensure_ascii=False, separators=(",", ":"))
    snapshot["signature"] = hashlib.sha256(payload.encode()).hexdigest()
    return snapshot


def method_for(path):
    return "POST" if path.endswith(("/suspend", "/resume", "/delete")) else "GET"


def session_token(node):
    """A credential a member of the node holds: a session or the single-user token."""
    claimed = node.call("POST", "/api/session/claim", body=dict(name="Hugo", email="owner@example.com"))
    if claimed.status == 200:
        return claimed.json()["token"]
    return node.call("GET", "/api/session").json()["token"]


class AbsentRouteTests(unittest.TestCase):
    def test_a_node_without_the_token_has_no_admin_routes(self):
        for node in (Node(self), Node(self, tenancy=False)):
            token = session_token(node)
            paths = READ_ROUTES + tuple(route % UNKNOWN for route in WRITE_ROUTES) + ("/api/admin",)
            for path in paths:
                for headers in ({}, {"Authorization": "Bearer " + token},
                                {"Cookie": "aerion_session=" + token}, {"Authorization": "Bearer " + ADMIN}):
                    response = node.call(method_for(path), path, headers=headers)
                    self.assertEqual(response.status, 404, (method_for(path), path, headers))
                    self.assertEqual(response.json()["error"], "Not found")


class AdminRouteTests(Flow, unittest.TestCase):
    """A loopback node with an admin token: the operator's own routes."""

    hosted = False
    environment = {"AERION_ADMIN_TOKEN": ADMIN}

    def admin(self, method, path, body=None, **kwargs):
        kwargs.setdefault("token", ADMIN)
        return self.request(method, path, body=body, **kwargs)

    def owner(self):
        claimed = self.claim()
        self.assertEqual(claimed.status, 200)
        return claimed.json()["token"], claimed.json()["workspace"]["id"]

    def seed(self, token):
        """Put a flight with a private note into the tenant's archive."""
        saved = self.request("POST", "/api/state", body={"revision": 0, "state": STATE}, token=token)
        self.assertEqual(saved.status, 200, saved.raw)

    def reenter(self, workspace_id):
        response = self.request("POST", "/api/session/reenter",
                                body={"email": "owner@example.com", "workspaceId": workspace_id})
        self.assertEqual(response.status, 200, response.raw)
        return response.json()["token"]

    def unrevoke(self, session_id):
        """Pretend another process suspended the workspace after this session."""
        connection = sqlite3.connect(str(self.node.dir / "workspace.db.control.db"), timeout=15)
        try:
            connection.execute("UPDATE sessions SET revoked=NULL WHERE id=?", (session_id,))
            connection.commit()
        finally:
            connection.close()

    def test_only_the_admin_token_opens_the_routes(self):
        owner, workspace_id = self.owner()
        for path in READ_ROUTES + tuple(route % workspace_id for route in WRITE_ROUTES):
            anonymous = self.request(method_for(path), path)
            self.assertEqual(anonymous.status, 401, path)
            self.assertEqual(anonymous.json()["code"], "admin_unauthorized")
        # A member session, a cookie and the bootstrap token are not the operator.
        for path in ("/api/admin/overview", "/api/admin/workspaces/%s/suspend" % workspace_id):
            for headers in ({"Authorization": "Bearer " + owner}, {"Cookie": "aerion_session=" + owner},
                            {"Authorization": "Bearer " + BOOTSTRAP}, {"Authorization": ADMIN},
                            {"Authorization": "Bearer " + ADMIN + "x"}, {"Authorization": "bearer " + ADMIN},
                            {"Authorization": "Bearer  " + ADMIN}, {"Authorization": "Basic " + ADMIN}):
                response = self.request(method_for(path), path, headers=headers)
                self.assertEqual(response.status, 401, (path, headers))
                self.assertEqual(response.json()["code"], "admin_unauthorized")
                self.assertEqual(response.header("cache-control"), "no-store")
        cross_site = self.admin("GET", "/api/admin/overview", headers={"Sec-Fetch-Site": "cross-site"})
        self.assertEqual(cross_site.status, 403)
        self.assertEqual(self.admin("GET", "/api/admin/overview").status, 200)
        # Paths that are not routes stay a plain 404, also for the operator.
        for method, path in (("GET", "/api/admin"), ("GET", "/api/admin/nope"), ("POST", "/api/admin/overview"),
                             ("GET", "/api/admin/workspaces/%s/suspend" % workspace_id),
                             ("POST", "/api/admin/workspaces/%s/rename" % workspace_id),
                             ("GET", "/api/admin/workspaces/not-an-id")):
            self.assertEqual(self.admin(method, path).status, 404, (method, path))
        self.assertEqual(self.request("GET", "/api/state", token=owner).status, 200,
                         "none of the refusals touched the owner's session")

    def test_the_operator_reads_metadata_and_never_tenant_data(self):
        owner, workspace_id = self.owner()
        self.seed(owner)
        other = self.request("POST", "/api/workspaces", body={"name": "俱乐部"}, token=owner).json()["workspace"]["id"]
        self.request("POST", "/api/workspaces/%s/invites" % workspace_id,
                     body={"email": "viewer@example.com", "name": "审阅者", "role": "viewer"}, token=owner)
        state, nonce, _ = self.pending(self.start("link", token=owner))
        linked = self.callback(code=CODE, state=state, nonce=nonce)
        self.assertEqual(linked.header("location"), "/?github=linked")

        overview = self.admin("GET", "/api/admin/overview")
        self.assertEqual(overview.status, 200)
        self.assertEqual(overview.header("cache-control"), "no-store")
        body = overview.json()
        # The operator's own links are metadata about the node, and a node
        # without them says so rather than naming a contact nobody set.
        self.assertEqual(body["node"], {"hosted": False, "signup": "invite", "maxWorkspaces": 5, "maxTenants": 0,
                                        "support": {"configured": False, "url": ""},
                                        "statusPage": {"configured": False, "url": ""}})
        self.assertEqual(body["counts"], {"workspaces": 2, "active": 2, "suspended": 0, "deleted": 0,
                                          "members": 2, "sessions": 1, "identities": 1, "pendingInvites": 1})
        self.assertGreater(body["bytes"], 0)
        listed = self.admin("GET", "/api/admin/workspaces").json()["workspaces"]
        self.assertEqual(sorted(row["name"] for row in listed), ["主档案", "俱乐部"])
        self.assertEqual({row["state"] for row in listed}, {"active"})
        detail = self.admin("GET", "/api/admin/workspaces/" + workspace_id)
        self.assertEqual(detail.status, 200)
        body = detail.json()
        self.assertEqual(body["workspace"]["id"], workspace_id)
        self.assertEqual([(row["name"], row["role"]) for row in body["members"]], [("Hugo", "owner")])
        self.assertEqual([(row["provider"], row["login"]) for row in body["identities"]], [("github", "Hugo-XK")])
        self.assertEqual([row["auth"] for row in body["sessions"]], ["github"])
        audit = self.admin("GET", "/api/admin/audit?limit=5").json()["events"]
        self.assertEqual(len(audit), 5)
        self.assertEqual(audit[0]["action"], "session.created")
        self.assertEqual([row["action"] for row in audit[:2]], ["session.created", "identity.linked"])
        self.assertEqual(self.admin("GET", "/api/admin/audit?limit=many").status, 400)
        self.assertEqual([row["action"] for row in
                          self.admin("GET", "/api/admin/audit?workspace=" + other).json()["events"]],
                         ["workspace.created"])
        self.assertEqual(self.admin("GET", "/api/admin/workspaces/" + UNKNOWN).status, 404)

        # Metadata only: no address, no identity subject, no path, no token and
        # nothing from the archive — not a flight, not a note.
        for response in (overview, self.admin("GET", "/api/admin/workspaces"), detail,
                         self.admin("GET", "/api/admin/audit?limit=100")):
            blob = json.dumps(response.json(), ensure_ascii=False)
            for secret in (MARKER, "console-flight", "MU1", "B789", "PVG", "owner@example.com", "viewer@example.com",
                           "1234567", str(self.node.dir), "aer1", ADMIN):
                self.assertNotIn(secret, blob)
            self.assertNotIn("flights", blob)
            self.assertNotIn("note", blob)

    def test_the_metrics_window_is_operator_only_and_names_the_span_it_covers(self):
        owner, workspace_id = self.owner()
        self.seed(owner)
        path = "/api/admin/metrics/history"
        anonymous = self.request("GET", path)
        self.assertEqual(anonymous.status, 401)
        self.assertEqual(anonymous.json()["code"], "admin_unauthorized")
        self.assertEqual(self.request("GET", path, token=owner).status, 401)
        self.assertEqual(self.request("GET", path, headers={"Cookie": "aerion_session=" + owner}).status, 401)

        window = self.admin("GET", path)
        self.assertEqual(window.status, 200)
        self.assertEqual(window.header("cache-control"), "no-store")
        body = window.json()
        self.assertEqual(sorted(body), ["api", "generatedAt", "history", "targets", "total", "verdict", "window"])
        # This node has not harvested yet: an empty window says so instead of
        # answering a rate or a percentile nobody measured.
        self.assertEqual(body["window"]["intervals"], 0)
        self.assertIsNone(body["window"]["from"])
        self.assertIsNone(body["window"]["to"])
        self.assertIsNone(body["window"]["staleSeconds"])
        self.assertEqual(body["window"]["coveredSeconds"], 0.0)
        self.assertEqual(body["window"]["complete"], False)
        self.assertEqual(body["api"]["requests"], 0)
        self.assertIsNone(body["api"]["errorRate"])
        self.assertIsNone(body["api"]["p95Ms"])
        self.assertEqual(body["verdict"]["state"], "unknown")
        self.assertEqual(body["verdict"]["reason"], "no_requests")
        self.assertEqual(body["verdict"]["denominator"], 0)
        self.assertEqual(body["targets"], {"p95Ms": 300, "errorRate": 0.01, "minSamples": 100})
        self.assertEqual(body["history"]["persisted"], True)
        self.assertIsNone(body["history"]["reason"])
        self.assertEqual(body["history"]["intervalSeconds"], 300.0)
        # The answer is metadata: no flight, no note, no address, no path and
        # no token, and the file's own name is not in it either.
        blob = json.dumps(body, ensure_ascii=False)
        for secret in (MARKER, "console-flight", "MU1", "B789", "PVG", "owner@example.com", str(self.node.dir),
                       "metrics-history", ADMIN):
            self.assertNotIn(secret, blob)

        # A window this node cannot answer is refused, not approximated: a
        # window below the interval it harvests, and anything that is not a
        # whole number of seconds.
        for raw in ("many", "1.5", "0", "1", "-60"):
            refused = self.admin("GET", path + "?window=" + raw)
            self.assertEqual(refused.status, 400, raw)
        self.assertEqual(self.admin("GET", path + "?window=3600").status, 200)
        self.assertEqual(self.admin("GET", path + "?window=300").status, 200)
        logged = [record for record in self.node.records if record["event"] == "admin.request"]
        self.assertIn("history", [record["route"] for record in logged])
        self.assertEqual(self.request("GET", "/api/state", token=owner).status, 200,
                         "none of the refusals touched the owner's session")

    def test_suspension_stops_every_path_and_resume_restores_it(self):
        owner, workspace_id = self.owner()
        self.seed(owner)
        # A second tenant the owner reaches by email only: the identity below is
        # bound to the first workspace alone, so a suspension must refuse sign-in.
        other = self.request("POST", "/api/workspaces", body={"name": "第二个"}, token=owner).json()["workspace"]["id"]
        invite = self.request("POST", "/api/workspaces/%s/invites" % workspace_id,
                              body={"email": "viewer@example.com", "name": "审阅者", "role": "viewer"}, token=owner)
        viewer = self.request("POST", "/api/session/accept", body={"token": invite.json()["token"]}).json()["token"]
        pending = self.request("POST", "/api/workspaces/%s/invites" % workspace_id,
                               body={"email": "late@example.com", "name": "后来者", "role": "viewer"}, token=owner)
        elsewhere = self.request("POST", "/api/session/switch", body={"workspaceId": other},
                                 token=owner).json()["token"]
        state, nonce, _ = self.pending(self.start("link", token=self.reenter(workspace_id)))
        identity = self.callback(code=CODE, state=state, nonce=nonce).cookies["aerion_session"]
        identity_session = self.request("GET", "/api/session", token=identity).json()["session"]["id"]
        pairing = self.request("POST", "/api/sync/peers", body={"label": "笔记本"}, token=identity).json()["token"]
        self.assertEqual(self.request("GET", "/api/sync/changes", token=pairing).status, 200)
        # The tenant published a public profile and a passport before the suspension.
        published = self.request("POST", "/api/profile/publish", body={"snapshot": public_snapshot()}, token=identity)
        self.assertEqual(published.status, 200, published.raw)
        self.request("POST", "/api/circle/identity",
                     body={"handle": "northwind", "displayName": "North Wind", "avatarTone": "signal"}, token=identity)
        passport = self.request("POST", "/api/circle/passport/publish", body={"snapshot": public_snapshot()},
                                token=identity)
        self.assertEqual(passport.status, 200, passport.raw)
        self.assertEqual(self.request("GET", "/profile.json?workspace=" + workspace_id).status, 200)
        self.assertEqual(self.request("GET", "/passport.json?workspace=" + workspace_id).status, 200)
        # The other tenant published its own profile: the node's default answer
        # must be that one, never the suspended workspace's.
        elsewhere_published = self.request("POST", "/api/profile/publish",
                                           body={"snapshot": public_snapshot(OTHER_GENERATED_AT)}, token=elsewhere)
        self.assertEqual(elsewhere_published.status, 200, elsewhere_published.raw)

        suspended = self.admin("POST", "/api/admin/workspaces/%s/suspend" % workspace_id, body={"reason": "abuse"})
        self.assertEqual(suspended.status, 200)
        body = suspended.json()
        self.assertTrue(body["changed"])
        self.assertEqual(body["revokedSessions"], 2)
        self.assertEqual(body["workspace"]["state"], "suspended")
        self.assertEqual(body["workspace"]["suspendedReason"], "abuse")
        self.assertEqual(body["workspace"]["sessions"], 0)
        repeat = self.admin("POST", "/api/admin/workspaces/%s/suspend" % workspace_id, body={"reason": "again"})
        self.assertFalse(repeat.json()["changed"])
        self.assertEqual(repeat.json()["revokedSessions"], 0)

        # No session of the workspace reads or writes anything.
        for token in (viewer, identity):
            self.assertEqual(self.request("GET", "/api/session", token=token).status, 401)
            self.assertEqual(self.request("GET", "/api/state", token=token).status, 401)
            self.assertEqual(self.request("POST", "/api/state", body={"revision": 1, "state": STATE},
                                          token=token).status, 401)
        # Nothing was deleted: the roster stands, the sessions are gone, the
        # tenant's database is still on disk.
        detail = self.admin("GET", "/api/admin/workspaces/" + workspace_id).json()
        self.assertEqual(sorted((row["name"], row["role"], row["status"]) for row in detail["members"]),
                         [("Hugo", "owner", "active"), ("审阅者", "viewer", "active")])
        self.assertEqual(detail["sessions"], [])
        self.assertTrue((self.node.dir / "workspace.db").is_file())
        # A session that outlived the revocation is told what happened.
        self.unrevoke(identity_session)
        stale = self.request("GET", "/api/session", token=identity)
        self.assertEqual(stale.status, 403)
        self.assertEqual(stale.json()["code"], "workspace_suspended")
        self.assertEqual(self.request("GET", "/api/state", token=identity).json()["code"], "workspace_suspended")
        # No pairing token, no published profile, no passport.
        self.assertEqual(self.request("GET", "/api/sync/changes", token=pairing).status, 401)
        self.assertEqual(self.request("GET", "/api/sync/changes?since=0", token=pairing).status, 401)
        self.assertEqual(self.request("GET", "/profile.json?workspace=" + workspace_id).status, 404)
        self.assertEqual(self.request("GET", "/passport.json?workspace=" + workspace_id).status, 404)
        self.assertEqual(self.request("GET", "/profile.json?workspace=" + other).status, 200)
        fallback = self.request("GET", "/profile.json")
        self.assertEqual(fallback.status, 200)
        self.assertEqual(fallback.json()["generatedAt"], OTHER_GENERATED_AT)
        # No sign-in, no invite, no switching into it, no re-entry, no operator route.
        state, nonce, _ = self.pending(self.start("signin"))
        refused = self.callback(code=CODE, state=state, nonce=nonce)
        self.assertEqual(refused.header("location"), "/?github_error=workspace_suspended")
        self.assertNotIn("aerion_session", refused.cookies)
        accepted = self.request("POST", "/api/session/accept", body={"token": pending.json()["token"]})
        self.assertEqual(accepted.status, 403)
        self.assertEqual(accepted.json()["code"], "workspace_suspended")
        switched = self.request("POST", "/api/session/switch", body={"workspaceId": workspace_id}, token=elsewhere)
        self.assertEqual(switched.status, 403)
        self.assertEqual(switched.json()["code"], "workspace_suspended")
        reentered = self.request("POST", "/api/session/reenter",
                                 body={"email": "owner@example.com", "workspaceId": workspace_id})
        self.assertEqual(reentered.status, 403)
        self.assertEqual(reentered.json()["code"], "workspace_suspended")
        self.assertEqual(self.request("GET", "/api/admin/overview", token=elsewhere).status, 401,
                         "a member of another tenant is not the operator")
        listed = self.request("GET", "/api/workspaces", token=elsewhere).json()["workspaces"]
        self.assertEqual([(row["id"], row["name"], row["role"]) for row in listed], [(other, "第二个", "owner")])
        self.assertEqual(self.admin("GET", "/api/admin/overview").json()["counts"]["suspended"], 1)
        self.assertEqual(self.request("GET", "/api/state", token=elsewhere).status, 200,
                         "another tenant is not affected")

        resumed = self.admin("POST", "/api/admin/workspaces/%s/resume" % workspace_id)
        self.assertEqual(resumed.status, 200)
        self.assertTrue(resumed.json()["changed"])
        self.assertEqual(resumed.json()["workspace"]["state"], "active")
        self.assertFalse(self.admin("POST", "/api/admin/workspaces/%s/resume" % workspace_id).json()["changed"])
        # The sessions the suspension ended stay ended; the ways in work again.
        self.assertEqual(self.request("GET", "/api/session", token=viewer).status, 401)
        state, nonce, _ = self.pending(self.start("signin"))
        again = self.callback(code=CODE, state=state, nonce=nonce)
        self.assertEqual(again.header("location"), "/?github=signed_in")
        survived = self.request("GET", "/api/state", token=again.cookies["aerion_session"])
        self.assertEqual(survived.status, 200)
        self.assertEqual(survived.json()["state"]["flights"][0]["note"], MARKER)
        self.assertEqual(self.request("POST", "/api/session/accept", body={"token": pending.json()["token"]}).status, 200,
                         "the invite a suspended workspace refused was not consumed")
        self.assertEqual(self.request("GET", "/api/sync/changes", token=pairing).status, 200)
        self.assertEqual(self.request("GET", "/profile.json?workspace=" + workspace_id).status, 200)
        self.assertEqual(self.request("GET", "/passport.json?workspace=" + workspace_id).status, 200)
        actions = [row["action"] for row in
                   self.admin("GET", "/api/admin/audit?workspace=%s&limit=200" % workspace_id).json()["events"]]
        self.assertIn("workspace.suspended", actions)
        self.assertIn("workspace.resumed", actions)

    def test_operator_deletion_exports_first_and_refuses_the_last_workspace(self):
        owner, workspace_id = self.owner()
        other = self.request("POST", "/api/workspaces", body={"name": "第二个"}, token=owner).json()["workspace"]["id"]
        switched = self.request("POST", "/api/session/switch", body={"workspaceId": other}, token=owner).json()["token"]
        self.seed(switched)
        main = self.reenter(workspace_id)
        path = self.node.dir / "workspaces" / (other + ".db")
        self.assertTrue(path.is_file())
        exports = self.node.dir / "exports"

        wrong = self.admin("POST", "/api/admin/workspaces/%s/delete" % other, body={"confirm": "错误的名字"})
        self.assertEqual(wrong.status, 400)
        self.assertEqual(wrong.json()["code"], "confirm_mismatch")
        self.assertEqual(list(exports.iterdir()), [], "a wrong name exports nothing")
        self.assertTrue(path.is_file())
        self.assertEqual(self.admin("POST", "/api/admin/workspaces/%s/delete" % other).status, 400)

        deleted = self.admin("POST", "/api/admin/workspaces/%s/delete" % other, body={"confirm": "第二个"})
        self.assertEqual(deleted.status, 200)
        self.assertEqual(deleted.json()["deleted"], other)
        name = deleted.json()["export"]
        self.assertRegex(name, r"^workspace-ws_[0-9a-f]{32}-\d{8}T\d{12}Z\.private\.json$")
        archive = json.loads((exports / name).read_text(encoding="utf-8"))
        self.assertEqual(archive["format"], "aerion-workspace-v1")
        self.assertEqual(archive["state"]["flights"][0]["note"], MARKER, "the export carries the tenant's archive")
        self.assertEqual(oct((exports / name).stat().st_mode & 0o777), "0o600")
        self.assertFalse(path.is_file())
        self.assertFalse((self.node.dir / "workspaces" / (other + ".db-wal")).exists())
        self.assertEqual(self.request("GET", "/api/session", token=switched).status, 401)
        self.assertEqual(self.request("GET", "/api/state", token=switched).status, 401)
        self.assertEqual(self.request("GET", "/api/session", token=main).status, 200, "the other workspace is untouched")
        listed = {row["id"]: row for row in self.admin("GET", "/api/admin/workspaces").json()["workspaces"]}
        self.assertEqual(listed[other]["state"], "deleted")
        self.assertEqual(listed[other]["export"], name)
        self.assertEqual(listed[workspace_id]["state"], "active")
        for route in ("suspend", "resume", "delete"):
            self.assertEqual(self.admin("POST", "/api/admin/workspaces/%s/%s" % (other, route),
                                        body={"confirm": "第二个"}).status, 404)
        self.assertEqual(self.admin("GET", "/api/admin/workspaces/" + other).json()["workspace"]["state"], "deleted")
        last = self.admin("POST", "/api/admin/workspaces/%s/delete" % workspace_id, body={"confirm": "主档案"})
        self.assertEqual(last.status, 409)
        self.assertEqual(last.json()["code"], "last_workspace")
        self.assertEqual(len(list(exports.iterdir())), 1, "the last workspace is refused before any export")
        self.assertEqual(self.admin("POST", "/api/admin/workspaces/%s/delete" % UNKNOWN,
                                    body={"confirm": "x"}).status, 404)
        events = self.admin("GET", "/api/admin/audit?workspace=" + other).json()["events"]
        self.assertEqual(events[0]["action"], "workspace.deleted")
        self.assertEqual(events[0]["detail"], {"export": name, "via": "operator", "operator": "operator"})
        self.assertEqual(events[0]["operator"], "operator")

    def test_nothing_secret_reaches_a_response_the_log_or_the_database(self):
        owner, workspace_id = self.owner()
        other = self.request("POST", "/api/workspaces", body={"name": "第二个"}, token=owner).json()["workspace"]["id"]
        responses = [
            self.request("GET", "/api/admin/overview"),
            self.request("GET", "/api/admin/overview", token=owner),
            self.request("GET", "/api/admin/overview", token="wrong-" + "0" * 40),
            self.admin("GET", "/api/admin/overview"),
            self.admin("GET", "/api/admin/workspaces"),
            self.admin("GET", "/api/admin/workspaces/" + workspace_id),
            self.admin("POST", "/api/admin/workspaces/%s/suspend" % other, body={"reason": "abuse"}),
            self.admin("POST", "/api/admin/workspaces/%s/resume" % other),
            self.admin("GET", "/api/admin/audit?limit=100"),
        ]
        for response in responses:
            blob = json.dumps(response.headers, ensure_ascii=False) + response.raw.decode("utf-8", "replace")
            self.assertNotIn(ADMIN, blob)
            self.assertNotIn("aer1s_", blob)
            self.assertEqual(response.header("cache-control"), "no-store")
        logged = json.dumps(self.node.records, ensure_ascii=False)
        self.assertNotIn(ADMIN, logged)
        self.assertNotIn("aer1s_", logged)
        self.assertIn('"event": "boot.admin"', logged)
        events = [record for record in self.node.records if record["event"] == "admin.request"]
        self.assertTrue(events)
        self.assertLessEqual({record["route"] for record in events},
                             {"overview", "workspaces", "audit", "metrics", "reports", "other"})
        self.assertIn("unauthorized", {record["status"] for record in events})
        self.assertIn("suspend", {record["status"] for record in events})
        for record in self.node.records:
            self.assertNotIn("authorization", json.dumps(record).lower())
        stored = self.node.control_bytes()
        self.assertNotIn(ADMIN.encode("ascii"), stored)
        self.assertNotIn(owner.rsplit(".", 1)[1].encode("ascii"), stored)

    def test_surrounding_whitespace_in_the_configured_token_is_ignored(self):
        node = Node(self, environment={"AERION_ADMIN_TOKEN": "  " + ADMIN + "  "})
        self.assertEqual(node.call("GET", "/api/admin/overview", token=ADMIN).status, 200)
        self.assertEqual(node.call("GET", "/api/admin/overview", token=" " + ADMIN).status, 401)


class HostedAdminTests(Flow, unittest.TestCase):
    """A hosted node: the same routes behind the public name, limited per client."""

    hosted = True
    environment = {"AERION_ADMIN_TOKEN": ADMIN, "AERION_SIGNUP": "open"}

    def test_the_token_works_on_a_hosted_node_and_the_budget_is_per_client(self):
        self.claim(bootstrapToken=BOOTSTRAP)
        response = self.request("GET", "/api/admin/overview", token=ADMIN)
        self.assertEqual(response.status, 200)
        self.assertEqual(response.header("strict-transport-security"), "max-age=31536000")
        self.assertEqual(response.header("cache-control"), "no-store")
        self.assertEqual(response.json()["node"]["hosted"], True)
        self.assertEqual(response.json()["node"]["signup"], "open")
        for _ in range(59):
            self.assertEqual(self.request("GET", "/api/admin/overview", token=ADMIN).status, 200)
        limited = self.request("GET", "/api/admin/overview", token=ADMIN)
        self.assertEqual(limited.status, 429)
        self.assertEqual(self.request("GET", "/api/admin/overview", token=ADMIN, forwarded="198.51.100.9").status, 200)
        self.assertEqual(self.request("GET", "/api/admin/overview", token=ADMIN,
                                      forwarded="198.51.100.9, " + "203.0.113.7").status, 429)
        # The refusal never leaks the token, and the node's own routes still answer.
        self.assertNotIn(ADMIN, limited.raw.decode("utf-8"))
        self.assertEqual(self.request("GET", "/api/session").status, 401)
        self.assertEqual(self.node.call("GET", "/api/admin/overview", host=PUBLIC_HOST, token=ADMIN).status, 200)


class ConfigurationTests(unittest.TestCase):
    def test_a_short_token_or_one_without_the_identity_layer_refuses_to_start(self):
        with tempfile.TemporaryDirectory() as temp:
            database = os.path.join(temp, "workspace.db")
            for environment, tenancy in (({"AERION_ADMIN_TOKEN": "too-short"}, True),
                                         ({"AERION_ADMIN_TOKEN": ADMIN}, False)):
                with mock.patch.dict(os.environ, environment):
                    with self.assertRaises(SystemExit, msg=environment):
                        serve(database, 1, tenancy=tenancy)
            self.assertFalse(os.path.exists(database), "a refused start must not touch the database")


def install_token_file(path, text, mode=0o600):
    """Write a token file atomically so a live rotation never exposes a partial file."""
    staging = str(path) + ".new"
    with open(staging, "w", encoding="utf-8") as handle:
        handle.write(text)
    os.chmod(staging, mode)
    os.replace(staging, path)


class TokenFileTests(unittest.TestCase):
    """#100: mode-checked 0600 file, instant rotation, labels and failure counter."""

    ALPHA = "alpha-" + "0123456789abcdef" * 2
    BRAVO = "bravo-" + "fedcba9876543210" * 2

    def token_file(self, text, mode=0o600):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        path = os.path.join(temp.name, "admin.tokens")
        install_token_file(path, text, mode)
        return path

    def test_file_rotation_is_instant_and_never_drops_sessions(self):
        path = self.token_file("alpha:" + self.ALPHA + "\n")
        env_token = "env-" + "0" * 40
        node = Node(self, environment={"AERION_ADMIN_TOKEN_FILE": path, "AERION_ADMIN_TOKEN": env_token})
        # The file is the configured source; the environment token is not a fallback while it is set.
        self.assertEqual(node.call("GET", "/api/admin/overview", token=env_token).status, 401)
        claimed = node.call("POST", "/api/session/claim",
                            body=dict(name="Hugo", email="owner@example.com", workspaceName="主档案"))
        self.assertEqual(claimed.status, 200)
        owner = claimed.json()["token"]
        self.assertEqual(node.call("GET", "/api/state", token=owner).status, 200)
        overview = node.call("GET", "/api/admin/overview", token=self.ALPHA)
        self.assertEqual(overview.status, 200)
        self.assertEqual(overview.json()["admin"]["source"], "file")
        # Two-token changeover: add beta, then retire alpha.
        install_token_file(path, "alpha:" + self.ALPHA + "\nbeta:" + self.BRAVO + "\n")
        self.assertEqual(node.call("GET", "/api/admin/overview", token=self.ALPHA).status, 200)
        self.assertEqual(node.call("GET", "/api/admin/overview", token=self.BRAVO).status, 200)
        install_token_file(path, "beta:" + self.BRAVO + "\n")
        self.assertEqual(node.call("GET", "/api/admin/overview", token=self.ALPHA).status, 401)
        self.assertEqual(node.call("GET", "/api/admin/overview", token=self.BRAVO).status, 200)
        self.assertEqual(node.call("GET", "/api/state", token=owner).status, 200,
                         "token rotation never drops a tenant session")
        # Every request log line carries a label (or unidentified) and never a token.
        events = [record for record in node.records if record["event"] == "admin.request"]
        self.assertTrue(events)
        self.assertTrue(all("operator" in record for record in events))
        self.assertIn("alpha", {record["operator"] for record in events})
        self.assertIn("beta", {record["operator"] for record in events})
        self.assertIn("unidentified", {record["operator"] for record in events})
        logged = json.dumps(node.records, ensure_ascii=False)
        for secret in (self.ALPHA, self.BRAVO, env_token):
            self.assertNotIn(secret, logged)
        self.assertNotIn(self.ALPHA.encode("ascii"), node.control_bytes())
        self.assertNotIn(self.BRAVO.encode("ascii"), node.control_bytes())

    def test_a_bare_file_token_uses_the_operator_label_in_audit_entries(self):
        path = self.token_file(self.ALPHA + "\n")
        node = Node(self, environment={"AERION_ADMIN_TOKEN_FILE": path})
        claimed = node.call("POST", "/api/session/claim",
                            body=dict(name="Hugo", email="owner@example.com", workspaceName="主档案"))
        owner = claimed.json()["token"]
        workspace_id = claimed.json()["workspace"]["id"]
        other = node.call("POST", "/api/workspaces", body={"name": "第二个"}, token=owner).json()["workspace"]["id"]
        suspended = node.call("POST", "/api/admin/workspaces/%s/suspend" % other,
                              body={"reason": "check"}, token=self.ALPHA)
        self.assertEqual(suspended.status, 200)
        resumed = node.call("POST", "/api/admin/workspaces/%s/resume" % other, token=self.ALPHA)
        self.assertEqual(resumed.status, 200)
        deleted = node.call("POST", "/api/admin/workspaces/%s/delete" % other,
                            body={"confirm": "第二个"}, token=self.ALPHA)
        self.assertEqual(deleted.status, 200)
        events = node.call("GET", "/api/admin/audit?limit=100", token=self.ALPHA).json()["events"]
        operator_actions = {event["action"]: event for event in events
                            if event["action"] in ("workspace.suspended", "workspace.resumed", "workspace.deleted")}
        self.assertEqual(set(operator_actions), {"workspace.suspended", "workspace.resumed", "workspace.deleted"})
        for action, event in operator_actions.items():
            self.assertEqual(event["operator"], "operator", action)
            self.assertEqual(event["detail"]["operator"], "operator", action)
        blob = json.dumps(events)
        self.assertNotIn(self.ALPHA, blob)
        self.assertIn(workspace_id, [event.get("workspaceId") for event in events])

    def test_labelled_tokens_record_each_label_on_actions(self):
        path = self.token_file("alpha:" + self.ALPHA + "\nbeta:" + self.BRAVO + "\n")
        node = Node(self, environment={"AERION_ADMIN_TOKEN_FILE": path})
        claimed = node.call("POST", "/api/session/claim",
                            body=dict(name="Hugo", email="owner@example.com", workspaceName="主档案"))
        owner = claimed.json()["token"]
        workspace_id = claimed.json()["workspace"]["id"]
        other = node.call("POST", "/api/workspaces", body={"name": "第二个"}, token=owner).json()["workspace"]["id"]
        self.assertEqual(node.call("POST", "/api/admin/workspaces/%s/suspend" % workspace_id,
                                   body={"reason": "alpha did this"}, token=self.ALPHA).status, 200)
        self.assertEqual(node.call("POST", "/api/admin/workspaces/%s/resume" % workspace_id,
                                   token=self.BRAVO).status, 200)
        self.assertEqual(node.call("POST", "/api/admin/workspaces/%s/delete" % other,
                                   body={"confirm": "第二个"}, token=self.BRAVO).status, 200)
        events = node.call("GET", "/api/admin/audit?limit=100", token=self.ALPHA).json()["events"]
        by_action = {event["action"]: event for event in events}
        self.assertEqual(by_action["workspace.suspended"]["operator"], "alpha")
        self.assertEqual(by_action["workspace.suspended"]["detail"]["operator"], "alpha")
        self.assertEqual(by_action["workspace.resumed"]["operator"], "beta")
        self.assertEqual(by_action["workspace.deleted"]["operator"], "beta")
        logs = [record for record in node.records if record["event"] == "admin.request"]
        self.assertIn(("suspend", "alpha"), {(record["status"], record["operator"]) for record in logs})
        self.assertIn(("resume", "beta"), {(record["status"], record["operator"]) for record in logs})
        blob = json.dumps([events, node.records], ensure_ascii=False)
        self.assertNotIn(self.ALPHA, blob)
        self.assertNotIn(self.BRAVO, blob)

    def test_a_loosened_or_missing_file_fails_closed_at_runtime(self):
        path = self.token_file("alpha:" + self.ALPHA + "\n")
        node = Node(self, environment={"AERION_ADMIN_TOKEN_FILE": path})
        self.assertEqual(node.call("GET", "/api/admin/overview", token=self.ALPHA).status, 200)
        os.chmod(path, 0o644)
        loose = node.call("GET", "/api/admin/overview", token=self.ALPHA)
        self.assertEqual(loose.status, 503)
        self.assertEqual(loose.json()["code"], "admin_unavailable")
        self.assertNotIn(self.ALPHA, loose.raw.decode("utf-8"))
        os.chmod(path, 0o600)
        self.assertEqual(node.call("GET", "/api/admin/overview", token=self.ALPHA).status, 200)
        os.unlink(path)
        missing = node.call("GET", "/api/admin/overview", token=self.ALPHA)
        self.assertEqual(missing.status, 503)
        self.assertEqual(missing.json()["code"], "admin_unavailable")
        install_token_file(path, "too-short\n")
        short = node.call("GET", "/api/admin/overview", token=self.ALPHA)
        self.assertEqual(short.status, 503)
        self.assertEqual(short.json()["code"], "admin_unavailable")
        records = [record for record in node.records if record["event"] == "admin.request"]
        self.assertEqual([record["status"] for record in records].count("config_invalid"), 3)
        self.assertTrue(all(record["operator"] == "unidentified" for record in records
                            if record["status"] == "config_invalid"))

    def test_failed_attempts_are_counted_and_the_threshold_fires_once_per_run(self):
        node = Node(self, environment={"AERION_ADMIN_TOKEN": ADMIN, "AERION_ADMIN_FAILURE_THRESHOLD": "3"})
        for _ in range(4):
            self.assertEqual(node.call("GET", "/api/admin/overview", token="wrong-" + "0" * 40).status, 401)
        alerts = [record for record in node.records if record["event"] == "admin.failure.threshold"]
        self.assertEqual(len(alerts), 1)
        self.assertEqual((alerts[0]["failedAttempts"], alerts[0]["threshold"], alerts[0]["operator"]),
                         (3, 3, "unidentified"))
        overview = node.call("GET", "/api/admin/overview", token=ADMIN)
        self.assertEqual(overview.status, 200)
        admin = overview.json()["admin"]
        self.assertEqual((admin["failedAttempts"], admin["threshold"], admin["source"]), (4, 3, "env"))
        self.assertIs(admin["thresholdReached"], True)
        self.assertNotIn("wrong-", json.dumps(overview.json()))
        # A new consecutive run after a successful request can alert again, once.
        for _ in range(3):
            node.call("GET", "/api/admin/overview", token="wrong-" + "1" * 40)
        alerts = [record for record in node.records if record["event"] == "admin.failure.threshold"]
        self.assertEqual(len(alerts), 2)

    def test_unset_threshold_keeps_the_counter_but_disables_the_threshold_log(self):
        node = Node(self, environment={"AERION_ADMIN_TOKEN": ADMIN})
        for _ in range(12):
            self.assertEqual(node.call("GET", "/api/admin/overview", token="wrong-" + "0" * 40).status, 401)
        alerts = [record for record in node.records if record["event"] == "admin.failure.threshold"]
        self.assertEqual(alerts, [])
        overview = node.call("GET", "/api/admin/overview", token=ADMIN)
        self.assertEqual(overview.status, 200)
        admin = overview.json()["admin"]
        self.assertEqual((admin["failedAttempts"], admin["consecutiveFailures"], admin["threshold"], admin["source"]),
                         (12, 0, None, "env"))
        self.assertIs(admin["thresholdReached"], False)

    def test_failed_attempts_stay_rate_limited(self):
        node = Node(self, environment={"AERION_ADMIN_TOKEN": ADMIN, "AERION_ADMIN_FAILURE_THRESHOLD": "2"})
        statuses = [node.call("GET", "/api/admin/overview", token="wrong-" + "0" * 40).status for _ in range(61)]
        self.assertEqual(statuses[:60], [401] * 60)
        self.assertEqual(statuses[60], 429)
        alerts = [record for record in node.records if record["event"] == "admin.failure.threshold"]
        self.assertEqual(len(alerts), 1)

    def test_unusable_token_configuration_refuses_to_start(self):
        long_token = "x" * 40
        with tempfile.TemporaryDirectory() as temp:
            tokens = Path(temp) / "admin.tokens"
            cases = []
            cases.append({"AERION_ADMIN_TOKEN_FILE": os.path.join(temp, "missing.tokens")})
            install_token_file(tokens, "too-short\n")
            cases.append({"AERION_ADMIN_TOKEN_FILE": str(tokens)})
            install_token_file(tokens, long_token + "\n", mode=0o644)
            cases.append({"AERION_ADMIN_TOKEN_FILE": str(tokens)})
            install_token_file(tokens, "alpha:" + long_token + "\nalpha:" + "y" * 40 + "\n")
            cases.append({"AERION_ADMIN_TOKEN_FILE": str(tokens)})
            install_token_file(tokens, "# only a comment\n")
            cases.append({"AERION_ADMIN_TOKEN_FILE": str(tokens)})
            cases.append({"AERION_ADMIN_TOKEN": ADMIN, "AERION_ADMIN_FAILURE_THRESHOLD": "0"})
            cases.append({"AERION_ADMIN_TOKEN_FILE": temp})
            for index, environment in enumerate(cases):
                database = os.path.join(temp, "workspace-%d.db" % index)
                with mock.patch.dict(os.environ, {**environment, "AERION_ADMIN_TOKEN": environment.get("AERION_ADMIN_TOKEN", "")}):
                    with self.assertRaises(SystemExit, msg=environment):
                        serve(database, 1, tenancy=True)
                self.assertFalse(os.path.exists(database), "a refused start must not touch the database")


class MetricsHistoryTests(Flow, unittest.TestCase):
    """A request the node answered reaches the history file and a window."""

    hosted = False
    environment = {"AERION_ADMIN_TOKEN": ADMIN, "AERION_METRICS_INTERVAL": "1",
                   "AERION_SLO_MIN_SAMPLES": "1"}

    def window(self, seconds=3600):
        response = self.request("GET", "/api/admin/metrics/history?window=%d" % seconds, token=ADMIN)
        self.assertEqual(response.status, 200, response.raw)
        return response.json()

    def test_an_answered_request_is_in_a_window_after_the_next_harvest(self):
        deadline = time.monotonic() + 30
        report = self.window()
        while time.monotonic() < deadline and not (report["window"]["intervals"] and report["api"]["requests"]):
            time.sleep(0.2)
            report = self.window()
        self.assertGreaterEqual(report["window"]["intervals"], 1)
        self.assertGreaterEqual(report["api"]["requests"], 1)
        self.assertIsNotNone(report["window"]["from"])
        self.assertIsNotNone(report["window"]["to"])
        self.assertEqual(report["window"]["resolutionSeconds"], 1.0)
        self.assertGreaterEqual(report["window"]["coveredSeconds"], 1.0)
        self.assertEqual(report["history"]["persisted"], True)
        self.assertEqual(report["targets"]["minSamples"], 1)
        # The verdict follows the measurement it reports and names the
        # denominator it was measured over.
        self.assertIn(report["verdict"]["state"], ("met", "unmet"))
        self.assertEqual(report["verdict"]["denominator"], report["api"]["requests"])
        if report["api"]["p95Ms"] <= 300 and report["api"]["errorRate"] < 0.01:
            self.assertEqual(report["verdict"]["state"], "met")
            self.assertEqual(report["verdict"]["failed"], [])
        else:
            self.assertEqual(report["verdict"]["state"], "unmet")
            self.assertGreater(len(report["verdict"]["failed"]), 0)
        # The interval is on disk, in the node's own arithmetic, and private.
        path = self.node.dir / "metrics-history.jsonl"
        self.assertTrue(path.is_file())
        lines = path.read_text(encoding="utf-8").splitlines()
        self.assertGreaterEqual(len(lines), 1)
        stored = json.loads(lines[-1])
        self.assertEqual(sorted(stored), ["api", "t", "total", "v"])
        self.assertEqual(oct(path.stat().st_mode & 0o777), "0o600")

    def test_a_refused_history_configuration_does_not_touch_the_database(self):
        for name, value in (("AERION_METRICS_INTERVAL", "0"), ("AERION_METRICS_HISTORY_BYTES", "1024"),
                            ("AERION_SLO_MIN_SAMPLES", "0")):
            with tempfile.TemporaryDirectory() as temp:
                database = os.path.join(temp, "workspace.db")
                with mock.patch.dict(os.environ, {name: value}):
                    with self.assertRaises(SystemExit, msg=name):
                        serve(database, 1, tenancy=True)
                self.assertFalse(os.path.exists(database), name)


if __name__ == "__main__":
    unittest.main()
