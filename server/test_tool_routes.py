"""HTTP tests for the tool registry routes: a real service on loopback.

The node runs in a thread and answers over a real socket, so the status codes,
the role refusals and the audit rows are the ones a browser or an agent would
meet. The provider that two of these nodes carry is the fixture from the unit
tests; a node started the way the product starts it has none.

Author: HugoXK. Python standard library only.
"""
import http.client
import json
import socket
import tempfile
import threading
import time
import unittest
from pathlib import Path

from aviation_tools import AviationToolRegistry
from github_auth import GitHubAuth
from service import serve
from test_aviation_tools import FixtureProvider
from test_github_routes import CLIENT_ID, SECRET, FakeGitHub, Response, resolver_for

TOOLS = 12


class Node:
    """One service process: a temp database, a free port, a fake GitHub."""

    def __init__(self, test, tenancy=False, tools=None):
        self.temp = tempfile.TemporaryDirectory()
        test.addCleanup(self.temp.cleanup)
        self.dir = Path(self.temp.name)
        self.records = []
        self.server = None
        self.listening = threading.Event()
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            self.port = probe.getsockname()[1]
        self.origin = "http://127.0.0.1:%d" % self.port
        github = GitHubAuth(CLIENT_ID, SECRET, public_origin="", loopback_origin=self.origin,
                            opener=FakeGitHub(), resolver=resolver_for("140.82.121.6"))
        self.thread = threading.Thread(target=serve, kwargs=dict(
            database=str(self.dir / "workspace.db"), port=self.port, tenancy=tenancy, cloud=False,
            github=github, tools=tools,
            log=lambda event, **fields: self.records.append(dict(fields, event=event)),
            on_listening=self._listening), daemon=True)
        self.thread.start()
        if not self.listening.wait(15):
            raise AssertionError("the service did not bind its port")
        test.addCleanup(self.stop)
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            try:
                if self.call("GET", "/readyz").status == 200:
                    return
            except OSError:
                pass
            time.sleep(0.05)
        raise AssertionError("the service never became ready")

    def _listening(self, server):
        self.server = server
        self.listening.set()

    def stop(self):
        if self.server is not None:
            self.server.shutdown()
            self.server = None
        self.thread.join(timeout=15)

    def call(self, method, path, body=None, token=None):
        head = {"Accept": "application/json"}
        if token:
            head["Authorization"] = "Bearer " + token
        if body is None and method == "POST":
            body = {}
        if body is not None:
            head["Content-Type"] = "application/json"
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=15)
        try:
            connection.request(method, path, body=None if body is None else json.dumps(body).encode("utf-8"),
                               headers=head)
            response = connection.getresponse()
            return Response(response.status, response.getheaders(), response.read())
        finally:
            connection.close()

    def local_token(self):
        return self.call("GET", "/api/session").json()["token"]


def registry_with_fixture():
    registry = AviationToolRegistry()
    registry.register(FixtureProvider())
    return registry


class LocalNodeTests(unittest.TestCase):
    """A node started the way the product starts it: no provider at all."""

    def setUp(self):
        self.node = Node(self)
        self.token = self.node.local_token()

    def test_discovery_needs_the_local_token(self):
        self.assertEqual(self.node.call("GET", "/api/tools").status, 401)
        self.assertEqual(self.node.call("GET", "/api/tools", token=self.token).status, 200)

    def test_discovery_reports_the_contract_and_no_provider(self):
        response = self.node.call("GET", "/api/tools", token=self.token)
        self.assertEqual(response.header("Cache-Control"), "no-store")
        payload = response.json()
        self.assertEqual(payload["version"], 1)
        self.assertFalse(payload["configured"])
        self.assertEqual(payload["providers"], [])
        self.assertEqual(len(payload["tools"]), TOOLS)
        self.assertEqual({tool["state"] for tool in payload["tools"]}, {"not_configured"})
        for tool in payload["tools"]:
            self.assertTrue(tool["sentFields"])
            self.assertTrue(tool["errors"])

    def test_consent_is_refused_because_no_provider_is_configured(self):
        for path in ("/api/tools/enable", "/api/tools/revoke"):
            response = self.node.call("POST", path, body={"provider": "fixture"}, token=self.token)
            self.assertEqual(response.status, 409, path)
            self.assertEqual(response.json()["code"], "not_configured")
        self.assertEqual(self.node.call("POST", "/api/tools/enable", body={}, token=self.token).status, 400)

    def test_there_is_no_route_that_calls_a_tool(self):
        for path in ("/api/tools/call", "/api/tools/search_flight_candidates"):
            self.assertEqual(self.node.call("POST", path, body={"tool": "search_flight_candidates"},
                                            token=self.token).status, 404, path)
        self.assertEqual(self.node.call("POST", "/api/tools", body={}, token=self.token).status, 404)


class LocalNodeWithProviderTests(unittest.TestCase):
    """The same node with an adapter registered, which the product does not ship."""

    def setUp(self):
        self.node = Node(self, tools=registry_with_fixture())
        self.token = self.node.local_token()

    def test_discovery_names_the_provider_and_its_coverage(self):
        payload = self.node.call("GET", "/api/tools", token=self.token).json()
        self.assertTrue(payload["configured"])
        provider = payload["providers"][0]
        self.assertEqual(provider["id"], "fixture")
        self.assertEqual(provider["allowedHosts"], ["api.fixture.example"])
        self.assertEqual(provider["health"]["status"], "ok")
        self.assertFalse(provider["enabled"])
        self.assertEqual({tool["state"] for tool in payload["tools"]}, {"not_enabled"})

    def test_a_traveller_enables_and_revokes_one_provider(self):
        enabled = self.node.call("POST", "/api/tools/enable",
                                 body={"provider": "fixture", "tools": ["search_flight_candidates"]},
                                 token=self.token)
        self.assertEqual(enabled.status, 200)
        self.assertEqual(enabled.json()["tools"], ["search_flight_candidates"])
        self.assertEqual(enabled.json()["provider"], "fixture")
        states = {tool["id"]: tool["state"] for tool in self.node.call("GET", "/api/tools", token=self.token).json()["tools"]}
        self.assertEqual(states["search_flight_candidates"], "ready")
        self.assertEqual(states["search_flight_offers"], "not_enabled")
        revoked = self.node.call("POST", "/api/tools/revoke", body={"provider": "fixture"}, token=self.token)
        self.assertEqual(revoked.status, 200)
        self.assertTrue(revoked.json()["revoked"])
        again = self.node.call("POST", "/api/tools/revoke", body={"provider": "fixture"}, token=self.token)
        self.assertFalse(again.json()["revoked"])
        self.assertEqual({tool["state"] for tool in self.node.call("GET", "/api/tools", token=self.token).json()["tools"]},
                         {"not_enabled"})

    def test_a_refused_consent_says_why(self):
        unknown = self.node.call("POST", "/api/tools/enable", body={"provider": "other"}, token=self.token)
        self.assertEqual(unknown.status, 409)
        self.assertEqual(unknown.json()["code"], "not_configured")
        outside = self.node.call("POST", "/api/tools/enable",
                                 body={"provider": "fixture", "tools": ["search_everything"]}, token=self.token)
        self.assertEqual(outside.status, 400)
        self.assertEqual(outside.json()["code"], "invalid_input")
        self.assertEqual(self.node.call("POST", "/api/tools/enable", body={"provider": 7}, token=self.token).status, 400)


class TenancyNodeTests(unittest.TestCase):
    """A hosted-shaped node: sessions, roles and an audit trail."""

    def setUp(self):
        self.node = Node(self, tenancy=True, tools=registry_with_fixture())
        claimed = self.node.call("POST", "/api/session/claim",
                                 body={"name": "Hugo", "email": "owner@example.com", "workspaceName": "主档案"})
        self.assertEqual(claimed.status, 200, claimed.raw[:200])
        self.owner = claimed.json()["token"]
        self.workspace = claimed.json()["workspace"]["id"]

    def member(self, email, role):
        invite = self.node.call("POST", "/api/workspaces/%s/invites" % self.workspace,
                                body={"email": email, "name": email.split("@")[0], "role": role}, token=self.owner)
        self.assertEqual(invite.status, 200, invite.raw[:200])
        accepted = self.node.call("POST", "/api/session/accept", body={"token": invite.json()["token"]})
        self.assertEqual(accepted.status, 200, accepted.raw[:200])
        return accepted.json()["token"]

    def test_discovery_needs_a_session(self):
        self.assertEqual(self.node.call("GET", "/api/tools").status, 401)

    def test_only_an_owner_can_manage_shared_alerts(self):
        watches = "/api/sentinel/watches"
        push = "/api/sentinel/push/subscriptions"
        self.assertEqual(self.node.call("GET", watches, token=self.owner).status, 200)
        for role in ("viewer", "editor"):
            token = self.member(role + "@example.com", role)
            for path in (watches, push):
                self.assertEqual(self.node.call("GET", path, token=token).status, 403)
                self.assertEqual(self.node.call("POST", path, body={}, token=token).status, 403)
        self.assertEqual(self.node.call("GET", push, token=self.owner).json()["subscriptions"], [])

    def test_a_viewer_reads_the_contract_and_cannot_consent(self):
        viewer = self.member("viewer@example.com", "viewer")
        response = self.node.call("GET", "/api/tools", token=viewer)
        self.assertEqual(response.status, 200)
        self.assertEqual(len(response.json()["tools"]), TOOLS)
        refused = self.node.call("POST", "/api/tools/enable", body={"provider": "fixture"}, token=viewer)
        self.assertEqual(refused.status, 403)

    def test_an_editor_cannot_consent_either(self):
        editor = self.member("editor@example.com", "editor")
        self.assertEqual(self.node.call("GET", "/api/tools", token=editor).status, 200)
        refused = self.node.call("POST", "/api/tools/enable", body={"provider": "fixture"}, token=editor)
        self.assertEqual(refused.status, 403)
        self.assertEqual(self.node.call("POST", "/api/tools/revoke", body={"provider": "fixture"},
                                        token=editor).status, 403)

    def test_an_owner_consents_and_the_decision_is_audited(self):
        enabled = self.node.call("POST", "/api/tools/enable", body={"provider": "fixture"}, token=self.owner)
        self.assertEqual(enabled.status, 200)
        self.assertEqual(self.node.call("POST", "/api/tools/revoke", body={"provider": "fixture"},
                                        token=self.owner).status, 200)
        events = self.node.call("GET", "/api/audit", token=self.owner).json()["events"]
        actions = [event["action"] for event in events]
        self.assertIn("tools.enable", actions)
        self.assertIn("tools.revoke", actions)
        enabled_event = next(event for event in events if event["action"] == "tools.enable")
        self.assertEqual(enabled_event["detail"]["provider"], "fixture")
        self.assertEqual(len(enabled_event["detail"]["tools"]), TOOLS)

    def test_one_travellers_consent_is_not_another_travellers(self):
        editor = self.member("editor@example.com", "editor")
        self.node.call("POST", "/api/tools/enable", body={"provider": "fixture"}, token=self.owner)
        owner_states = {tool["id"]: tool["state"] for tool in
                        self.node.call("GET", "/api/tools", token=self.owner).json()["tools"]}
        editor_states = {tool["id"]: tool["state"] for tool in
                         self.node.call("GET", "/api/tools", token=editor).json()["tools"]}
        self.assertEqual(set(owner_states.values()), {"ready"})
        self.assertEqual(set(editor_states.values()), {"not_enabled"})


if __name__ == "__main__":
    unittest.main()
