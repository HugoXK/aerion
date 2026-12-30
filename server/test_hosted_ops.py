"""HTTP tests for operating a hosted node: metrics, request ids, support links.

A real service runs on loopback with an operator token, so the status codes,
the headers and the refusals are the ones an operator's browser would meet.
Every assertion here is about metadata: what the node counted, which id it
gave a request, and what a traveller is shown when something failed.

Author: HugoXK. Python standard library only.
"""
import json
import os
import re
import socket
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from service import _backup_state, _operator_link, serve
from test_admin_routes import MARKER, STATE
from test_github_routes import BOOTSTRAP, Node

ADMIN = "admin-" + "0123456789abcdef" * 2
SUPPORT = "https://support.example/aerion"
STATUS_PAGE = "https://status.example/aerion"
ID = re.compile(r"^[0-9a-f]{16}$")
SECRETS = (MARKER, "console-flight", "MU1", "B789", "PVG", "owner@example.com", "viewer@example.com",
           "1234567", "aer1", ADMIN, BOOTSTRAP)


class OperatorNode(unittest.TestCase):
    """A node with an operator token, a support link and a status page."""

    environment = {"AERION_ADMIN_TOKEN": ADMIN, "AERION_SUPPORT_URL": SUPPORT, "AERION_STATUS_URL": STATUS_PAGE}

    def setUp(self):
        self.node = Node(self, environment=dict(self.environment))

    def admin(self, method, path, body=None, **kwargs):
        kwargs.setdefault("token", ADMIN)
        return self.node.call(method, path, body=body, **kwargs)

    def owner(self):
        claimed = self.node.call("POST", "/api/session/claim",
                                 body=dict(name="Hugo", email="owner@example.com", workspaceName="主档案"))
        self.assertEqual(claimed.status, 200, claimed.raw)
        return claimed.json()["token"], claimed.json()["workspace"]["id"]

    def seed(self, token):
        saved = self.node.call("POST", "/api/state", body={"revision": 0, "state": STATE}, token=token)
        self.assertEqual(saved.status, 200, saved.raw)

    def wait_logged(self, request_ids, timeout=5.0):
        """Wait until the node has recorded the `request` line of every id.

        The node flushes a response and records it right after, so a caller
        that has just read a response waits for the line instead of assuming
        it was already written.
        """
        pending = set(request_ids)
        deadline = time.monotonic() + timeout
        while pending:
            pending -= {record.get("requestId") for record in self.node.records if record["event"] == "request"}
            if not pending:
                return
            if time.monotonic() >= deadline:
                self.fail("no log line carries %s" % ", ".join(sorted(pending)))
            time.sleep(0.01)


class MetricsRouteTests(OperatorNode):
    def test_the_metrics_route_answers_the_operator_token_and_nothing_else(self):
        owner, workspace_id = self.owner()
        # Every workspace role, by both ways a browser session is carried: an
        # editor and a viewer are members like the owner, and none of them is
        # the operator.
        members = {}
        for role in ("editor", "viewer"):
            invite = self.node.call("POST", "/api/workspaces/%s/invites" % workspace_id, token=owner,
                                    body={"email": "%s@example.com" % role, "name": role, "role": role}).json()["token"]
            accepted = self.node.call("POST", "/api/session/accept", body={"token": invite})
            self.assertEqual(accepted.status, 200, accepted.raw)
            members[role] = accepted.json()["token"]
        self.assertEqual(len(set(members.values()) | {owner}), 3)
        for headers in ({}, {"Authorization": "Bearer " + owner}, {"Cookie": "aerion_session=" + owner},
                        *[{"Authorization": "Bearer " + token} for token in members.values()],
                        *[{"Cookie": "aerion_session=" + token} for token in members.values()],
                        {"Authorization": "Bearer " + BOOTSTRAP},
                        {"Authorization": ADMIN}, {"Authorization": "Bearer " + ADMIN + "x"},
                        {"Authorization": "bearer " + ADMIN}):
            refused = self.node.call("GET", "/api/admin/metrics", headers=headers)
            self.assertEqual(refused.status, 401, headers)
            self.assertEqual(refused.json()["code"], "admin_unauthorized")
            self.assertEqual(refused.header("cache-control"), "no-store")
        self.assertEqual(self.node.call("GET", "/api/admin/metrics",
                                        headers={"Authorization": "Bearer " + ADMIN,
                                                 "Sec-Fetch-Site": "cross-site"}).status, 403)
        self.assertEqual(self.admin("POST", "/api/admin/metrics", body={}).status, 404)
        self.assertEqual(self.admin("GET", "/api/admin/metric").status, 404)
        answered = self.admin("GET", "/api/admin/metrics")
        self.assertEqual(answered.status, 200)
        self.assertEqual(answered.header("cache-control"), "no-store")
        self.assertEqual(answered.header("content-type"), "application/json")

    def test_a_node_without_the_token_has_no_metrics_route(self):
        for node in (Node(self), Node(self, tenancy=False)):
            refused = node.call("GET", "/api/admin/metrics", headers={"Authorization": "Bearer " + ADMIN})
            self.assertEqual(refused.status, 404)
            self.assertEqual(refused.json()["error"], "Not found")

    def test_the_metrics_carry_counts_and_never_a_ledger_value(self):
        owner, workspace_id = self.owner()
        self.seed(owner)
        club = self.node.call("POST", "/api/workspaces", body={"name": "俱乐部"}, token=owner).json()["workspace"]["id"]
        suspended = self.node.call("POST", "/api/admin/workspaces/%s/suspend" % club,
                                   body={"reason": "abuse report"}, token=ADMIN)
        self.assertEqual(suspended.status, 200, suspended.raw)
        response = self.admin("GET", "/api/admin/metrics")
        self.assertEqual(response.status, 200)
        body = response.json()
        self.assertEqual(sorted(body), ["api", "backup", "bucketsMs", "generatedAt", "labels", "node", "overflow",
                                        "readiness", "requests", "routes", "static", "storage", "uptimeSeconds",
                                        "workspaces"])
        # The same counts the overview answers, by the same names.
        overview = self.admin("GET", "/api/admin/overview").json()
        self.assertEqual(sorted(body["workspaces"]), ["active", "deleted", "identities", "members", "pendingInvites",
                                                      "sessions", "suspended"])
        for name, value in body["workspaces"].items():
            self.assertEqual(value, overview["counts"][name], name)
        self.assertEqual((body["workspaces"]["active"], body["workspaces"]["suspended"],
                          body["workspaces"]["deleted"]), (1, 1, 0))
        self.assertEqual(body["readiness"]["stage"], "ready")
        self.assertEqual(body["readiness"]["ready"], True)
        self.assertGreaterEqual(body["readiness"]["uptimeSeconds"], 0)
        self.assertIsNotNone(body["readiness"]["readySeconds"])
        self.assertEqual(body["node"], {"schema": body["node"]["schema"], "hosted": False, "cloud": False})
        self.assertGreater(body["storage"]["controlBytes"], 0)
        self.assertGreater(body["storage"]["workspaceBytes"], 0)
        self.assertEqual(body["storage"]["totalBytes"],
                         body["storage"]["controlBytes"] + body["storage"]["workspaceBytes"])
        # #383: an API request spends a rate-limit budget, so the control
        # database gains the pages that write touched between these two
        # answers, and the overview can no longer repeat the metrics figure
        # exactly. What must still hold is that a request writes nothing to a
        # workspace database, so the whole difference is the control
        # database's own bookkeeping and stays tiny beside the total. Measured
        # here: two budgets, two pages and two frame headers each, 16480 bytes.
        # The sign is not asserted: a checkpoint between the two answers can
        # also give pages back.
        growth = abs(overview["bytes"] - body["storage"]["totalBytes"])
        self.assertLess(growth, 65536, "one request writes a bounded number of control pages")
        self.assertGreaterEqual(body["uptimeSeconds"], 0)
        # A percentage names its denominator: a node that answered nothing has none.
        self.assertIsInstance(body["requests"]["requests"], int)
        blob = json.dumps(body, ensure_ascii=False)
        for secret in SECRETS + (str(self.node.dir), "abuse report", "俱乐部", workspace_id, club):
            self.assertNotIn(secret, blob)
        for word in ("flights", "note", "registration", "seat", "email", "path", "token", "workspaces/"):
            self.assertNotIn(word, blob, word)

    def test_the_metrics_count_the_requests_the_node_answered(self):
        owner, _ = self.owner()
        seen = []
        before = self.admin("GET", "/api/admin/metrics")
        seen.append(before.header("x-request-id"))
        before = before.json()
        for _ in range(3):
            response = self.node.call("GET", "/api/state", token=owner)
            seen.append(response.header("x-request-id"))
            self.assertEqual(response.status, 200)
        for path, token, status in (("/api/state", None, 401), ("/api/nowhere", owner, 404), ("/readyz", None, 200)):
            response = self.node.call("GET", path, token=token)
            seen.append(response.header("x-request-id"))
            self.assertEqual(response.status, status)
        # `before` and the six requests that followed it are all recorded.
        self.wait_logged(seen)
        after = self.admin("GET", "/api/admin/metrics").json()
        routes = {row["route"]: row for row in after["routes"]}
        self.assertEqual(routes["/api/state"]["requests"] - {row["route"]: row for row in before["routes"]}
                         .get("/api/state", {"requests": 0})["requests"], 4)
        self.assertEqual(routes["/api/state"]["byStatusClass"]["2xx"] >= 3, True)
        self.assertEqual(routes["/api/state"]["byStatusClass"]["4xx"] >= 1, True)
        # A path the node does not serve is counted under the route it starts
        # with, so the label stays one of the node's own routes.
        self.assertEqual(routes["/api"]["byStatusClass"]["4xx"] >= 1, True)
        self.assertNotIn("/api/nowhere", routes)
        self.assertEqual(routes["/readyz"]["byStatusClass"]["2xx"] >= 1, True)
        # A latency is never invented: a route that was answered has one, and a
        # route that was not has no row at all.
        self.assertIsNotNone(routes["/api/state"]["p50Ms"])
        self.assertIsNotNone(routes["/api/state"]["p95Ms"])
        # A percentile is the upper bound of its bucket, so it is never below
        # the largest duration the node actually measured.
        self.assertLessEqual(routes["/api/state"]["p50Ms"], routes["/api/state"]["p95Ms"])
        self.assertLessEqual(routes["/api/state"]["maxMs"], routes["/api/state"]["p95Ms"])
        self.assertLessEqual(routes["/api/state"]["meanMs"], routes["/api/state"]["p95Ms"])
        self.assertNotIn("/api/admin/metric", routes)
        # A snapshot is taken before its own answer is recorded, so `after`
        # counts the six requests that followed `before` plus `before` itself,
        # and not itself: seven answers, six of them API answers.
        self.assertEqual(after["requests"]["requests"] - before["requests"]["requests"], 7)
        self.assertEqual(after["api"]["requests"] - before["api"]["requests"], 6)
        self.assertEqual(after["labels"], len(after["routes"]))
        self.assertEqual(after["overflow"], 0)
        self.assertEqual(after["bucketsMs"][0], 5)

    def test_the_backup_result_is_what_the_scheduler_wrote(self):
        with tempfile.TemporaryDirectory() as root:
            empty = _backup_state(root)
            self.assertEqual(empty, {"known": False, "reason": "no_result", "archives": 0})
            # A directory that does not exist yet is not a fault: the scheduler
            # has not run.
            self.assertEqual(_backup_state(str(Path(root) / "missing")),
                             {"known": False, "reason": "no_result", "archives": 0})
            # A path that exists and cannot be listed is a fault.
            (Path(root) / "file").write_text("x", encoding="utf-8")
            self.assertEqual(_backup_state(str(Path(root) / "file")),
                             {"known": False, "reason": "directory_not_readable"})
            archive = Path(root) / "aerion-backup-20261218T101500Z.tar.gz"
            archive.write_bytes(b"not really an archive")
            self.assertEqual(_backup_state(root)["archives"], 1)
            self.assertIn("newestArchiveAt", _backup_state(root))
            result = Path(root) / "last-backup.json"
            result.write_text(json.dumps({"result": "ok", "verified": True, "at": "2026-12-18T10:15:00Z",
                                          "archive": archive.name, "bytes": 21}), encoding="utf-8")
            state = _backup_state(root)
            self.assertEqual(state["known"], True)
            self.assertIsNone(state["reason"])
            self.assertEqual(state["result"], "ok")
            self.assertEqual(state["verified"], True)
            self.assertEqual(state["archive"], archive.name)
            self.assertEqual(state["bytes"], 21)
            self.assertEqual(state["at"], "2026-12-18T10:15:00.000Z")
            self.assertGreaterEqual(state["ageSeconds"], 0)
            # A file the scheduler did not write is unknown, never a success.
            for text in ("", "{", "[]", json.dumps({"result": "fine", "at": "2026-12-18T10:15:00Z"}),
                         json.dumps({"result": "ok", "at": "yesterday"}), json.dumps({"result": "ok"})):
                result.write_text(text, encoding="utf-8")
                unreadable = _backup_state(root)
                self.assertEqual(unreadable["known"], False, text)
                self.assertEqual(unreadable["reason"], "result_unreadable", text)
            # A result the scheduler could have written, with fields that are
            # not its vocabulary: the result stands, the fields are dropped.
            result.write_text(json.dumps({"result": "failed", "at": "2026-12-18T10:15:00Z", "error": "/etc/passwd",
                                          "archive": "../../etc/passwd", "bytes": -1, "verified": "yes"}),
                              encoding="utf-8")
            dropped = _backup_state(root)
            self.assertEqual((dropped["known"], dropped["reason"], dropped["result"], dropped["error"],
                              dropped["archive"], dropped["bytes"], dropped["verified"]),
                             (True, None, "failed", None, None, None, None))
            result.write_text(json.dumps({"result": "failed", "at": "2026-12-18T10:15:00Z", "error": "verify_failed",
                                          "archive": archive.name, "bytes": 21, "verified": False}), encoding="utf-8")
            failed = _backup_state(root)
            self.assertEqual((failed["known"], failed["result"], failed["verified"], failed["error"]),
                             (True, "failed", False, "verify_failed"))

    def test_the_node_reports_the_backup_directory_it_was_given(self):
        owner, _ = self.owner()
        with tempfile.TemporaryDirectory() as root:
            (Path(root) / "last-backup.json").write_text(
                json.dumps({"result": "ok", "verified": True, "at": "2026-12-18T10:15:00Z"}), encoding="utf-8")
            node = Node(self, environment=dict(self.environment, AERION_BACKUP_DIR=root))
            try:
                backup = node.call("GET", "/api/admin/metrics", headers={"Authorization": "Bearer " + ADMIN}).json()["backup"]
            finally:
                node.stop()
            self.assertEqual(backup["known"], True)
            self.assertEqual(backup["result"], "ok")
        default = self.admin("GET", "/api/admin/metrics").json()["backup"]
        self.assertEqual(default, {"known": False, "reason": "no_result", "archives": 0})


class RequestIdTests(OperatorNode):
    def log_line(self, request_id):
        self.wait_logged([request_id])
        return [record for record in self.node.records if record.get("requestId") == request_id]

    def test_every_response_carries_an_id_that_is_in_that_request_s_log_line(self):
        owner, workspace_id = self.owner()
        self.seed(owner)
        answers = [
            ("GET", self.node.call("GET", "/healthz")),
            ("GET", self.node.call("GET", "/readyz")),
            ("GET", self.node.call("GET", "/api/session")),
            ("GET", self.node.call("GET", "/api/session", token=owner)),
            ("GET", self.node.call("GET", "/api/state", token=owner)),
            ("GET", self.node.call("GET", "/api/state")),
            ("GET", self.node.call("GET", "/api/nowhere")),
            ("GET", self.node.call("GET", "/nowhere.html")),
            ("GET", self.node.call("GET", "/api/admin/overview")),
            ("GET", self.admin("GET", "/api/admin/overview")),
            ("GET", self.admin("GET", "/api/admin/metrics")),
            ("GET", self.admin("GET", "/api/admin/workspaces/" + workspace_id)),
            ("POST", self.node.call("POST", "/api/session/claim", body={})),
            ("GET", self.node.call("GET", "/api/auth/github/start?intent=signin")),
        ]
        for method, response in answers:
            request_id = response.header("x-request-id")
            self.assertRegex(request_id, ID, response.status)
            lines = self.log_line(request_id)
            self.assertTrue(lines, "no log line carries %s" % request_id)
            answered = [record for record in lines if record["event"] == "request"]
            self.assertEqual(len(answered), 1, lines)
            self.assertEqual(answered[0]["status"], response.status)
            self.assertEqual(answered[0]["method"], method)
            self.assertIsInstance(answered[0]["durationMs"], (int, float))
            self.assertGreaterEqual(answered[0]["durationMs"], 0)
        self.assertEqual(len({response.header("x-request-id") for _, response in answers}), len(answers))

    def test_the_id_is_the_node_s_own_whatever_the_caller_sent(self):
        for header in ("X-Request-Id", "x-request-id", "X-Correlation-Id"):
            response = self.node.call("GET", "/healthz", headers={header: "PRIVATE-CALLER-STRING"})
            self.assertRegex(response.header("x-request-id"), ID)
            self.assertNotIn("PRIVATE-CALLER-STRING", response.raw.decode("utf-8", "replace"))
        self.assertEqual(self.node.call("GET", "/healthz").header("x-request-id") !=
                         self.node.call("GET", "/healthz").header("x-request-id"), True)

    def test_a_method_the_node_does_not_serve_is_refused_with_an_id(self):
        for method in ("PUT", "DELETE", "PATCH", "OPTIONS", "HEAD"):
            response = self.node.call(method, "/api/state")
            self.assertEqual(response.status, 405, method)
            self.assertRegex(response.header("x-request-id"), ID)
            self.assertEqual(response.header("allow"), "GET, POST")
            self.assertEqual(self.log_line(response.header("x-request-id"))[-1]["status"], 405)

    def test_a_malformed_request_line_is_answered_with_an_id(self):
        for raw in (b"GARBAGE\r\n\r\n", b"GET /healthz HTTP/9.9\r\n\r\n", b"GET\r\n\r\n"):
            connection = socket.create_connection(("127.0.0.1", self.node.port), timeout=15)
            try:
                connection.sendall(raw)
                answer = b""
                while b"\r\n\r\n" not in answer and len(answer) < 4096:
                    chunk = connection.recv(4096)
                    if not chunk:
                        break
                    answer += chunk
            finally:
                connection.close()
            head = answer.split(b"\r\n\r\n", 1)[0].decode("iso-8859-1")
            status = int(head.split(" ", 2)[1])
            self.assertIn(status, (400, 505), head)
            found = re.search(r"(?im)^X-Request-Id: ([0-9a-f]{16})$", head)
            self.assertIsNotNone(found, head)
            self.assertEqual(self.log_line(found.group(1))[-1]["status"], status)

    def test_the_admin_log_lines_carry_the_id_too(self):
        response = self.admin("GET", "/api/admin/metrics")
        lines = self.log_line(response.header("x-request-id"))
        self.assertEqual([record["event"] for record in lines], ["admin.request", "request"])
        self.assertEqual(lines[0]["route"], "metrics")
        refused = self.node.call("GET", "/api/admin/metrics")
        self.assertEqual(self.log_line(refused.header("x-request-id"))[0]["status"], "unauthorized")


class SupportLinkTests(OperatorNode):
    def test_a_traveller_is_shown_the_operator_s_links(self):
        anonymous = self.node.call("GET", "/api/session")
        self.assertEqual(anonymous.status, 401)
        self.assertEqual(anonymous.json()["support"], SUPPORT)
        self.assertEqual(anonymous.json()["statusPage"], STATUS_PAGE)
        claimed = self.node.call("POST", "/api/session/claim",
                                 body=dict(name="Hugo", email="owner@example.com", workspaceName="主档案"))
        self.assertEqual(claimed.json()["support"], SUPPORT)
        self.assertEqual(claimed.json()["statusPage"], STATUS_PAGE)
        node = self.admin("GET", "/api/admin/overview").json()["node"]
        self.assertEqual(node["support"], {"configured": True, "url": SUPPORT})
        self.assertEqual(node["statusPage"], {"configured": True, "url": STATUS_PAGE})

    def test_a_node_without_the_settings_invents_nothing(self):
        node = Node(self, environment={"AERION_ADMIN_TOKEN": ADMIN})
        try:
            anonymous = node.call("GET", "/api/session").json()
            self.assertIsNone(anonymous["support"])
            self.assertIsNone(anonymous["statusPage"])
            overview = node.call("GET", "/api/admin/overview", headers={"Authorization": "Bearer " + ADMIN}).json()
            self.assertEqual(overview["node"]["support"], {"configured": False, "url": ""})
            self.assertEqual(overview["node"]["statusPage"], {"configured": False, "url": ""})
        finally:
            node.stop()

    def test_only_an_https_or_mailto_link_is_accepted(self):
        # The two names the node itself reads: a test invents no variable.
        for value in (SUPPORT, "mailto:ops@example.com", "https://example.com/a?b=c"):
            with mock.patch.dict(os.environ, {"AERION_SUPPORT_URL": value}):
                self.assertEqual(_operator_link("AERION_SUPPORT_URL"), value)
        for value in ("javascript:alert(1)", "data:text/html,<script>", "http://example.com", "https://",
                      "https://user:pw@example.com", "https://example.com/#frag", " https://example.com/a b",
                      "https://example.com/a\nb", "x" * 201, "not a link"):
            with mock.patch.dict(os.environ, {"AERION_STATUS_URL": value}):
                with self.assertRaises(SystemExit, msg=value):
                    _operator_link("AERION_STATUS_URL")
        with mock.patch.dict(os.environ, {"AERION_SUPPORT_URL": "  "}):
            self.assertEqual(_operator_link("AERION_SUPPORT_URL"), "")
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertEqual(_operator_link("AERION_SUPPORT_URL"), "")

    def test_a_node_refuses_to_start_on_a_link_it_cannot_show(self):
        with tempfile.TemporaryDirectory() as root:
            for value in ("javascript:alert(1)", "http://example.com"):
                with mock.patch.dict(os.environ, {"AERION_SUPPORT_URL": value, "AERION_ADMIN_TOKEN": ADMIN}):
                    with self.assertRaises(SystemExit):
                        serve(str(Path(root) / "workspace.db"), 0, tenancy=True)


if __name__ == "__main__":
    unittest.main()
