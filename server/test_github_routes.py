"""HTTP tests for GitHub sign-in: a real service on loopback, a fake GitHub.

The service runs in a thread and answers over a real socket, so the cookies,
the redirects and the status codes are the ones a browser would see. GitHub
itself is a fake opener: it answers the two allow-listed endpoints and raises
on anything else, so a test fails if the flow ever reaches a third host.

Author: HugoXK. Python standard library only.
"""
import http.client
import json
import os
import socket
import sqlite3
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock
from urllib.parse import parse_qs, urlencode, urlsplit

from github_auth import (AUTHORIZE_URL, CALLBACK_PATH, START_PATH, TOKEN_URL, USER_URL,
                         GitHubAuth, GitHubError, challenge_for, nonce_cookie_name)
from service import serve

CLIENT_ID = "Iv1.0000000000000000"
SECRET = "placeholder-client-secret-0123456789"
CODE = "abcdef0123456789abcd"
TOKEN = "gho_" + "a" * 36
PUBLIC_ORIGIN = "https://aerion.example"
PUBLIC_HOST = "aerion.example"
BOOTSTRAP = "bootstrap-" + "0123456789abcdef" * 2
CLIENT_IP = "203.0.113.7"


def resolver_for(*addresses):
    def resolve(host, port, type=None):
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (address, port)) for address in addresses]
    return resolve


class FakeResponse:
    def __init__(self, body):
        self.body = json.dumps(body).encode("utf-8")
        self.status = 200

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def read(self, size=-1):
        return self.body if size < 0 else self.body[:size]


class FakeGitHub:
    """Answers the two endpoints the flow is allowed to call, and nothing else."""

    def __init__(self):
        self.requests = []
        self.profile = {"id": 1234567, "login": "Hugo-XK", "name": "Hugo", "email": "owner@example.com"}

    def open(self, request, timeout=None):
        self.requests.append(request)
        if request.full_url == TOKEN_URL:
            return FakeResponse({"access_token": TOKEN, "token_type": "bearer", "scope": "read:user",
                                 "refresh_token": "ignored"})
        if request.full_url == USER_URL:
            return FakeResponse(self.profile)
        raise AssertionError("egress to an unexpected endpoint: %s" % request.full_url)


class Response:
    def __init__(self, status, headers, raw):
        self.status, self.headers, self.raw = status, headers, raw

    def header(self, name):
        return next((value for key, value in self.headers if key.lower() == name.lower()), None)

    def all(self, name):
        return [value for key, value in self.headers if key.lower() == name.lower()]

    def json(self):
        return json.loads(self.raw.decode("utf-8"))

    @property
    def cookies(self):
        found = {}
        for value in self.all("set-cookie"):
            key, _, item = value.split(";", 1)[0].partition("=")
            found[key] = item
        return found


def control_values(path):
    """Every value of every table of a control database, read back as stored.

    Yields (table, column, rowid, value). A value keeps its SQLite type, so a
    text column reads as str and a binary one as bytes; a table without a
    rowid yields None for it. A gate that asks whether a value is stored asks
    this, not the file's bytes: a page holds digits and floats beside the text
    it stores, and three bytes of a short value can appear between them.
    """
    connection = sqlite3.connect(str(path), timeout=15)
    try:
        tables = [row[0] for row in connection.execute(
            "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")]
        for table in tables:
            quoted = '"%s"' % table.replace('"', '""')
            columns = [row[1] for row in connection.execute("PRAGMA table_info(%s)" % quoted)]
            try:
                rows = connection.execute("SELECT rowid, * FROM %s" % quoted).fetchall()
                offset = 1
            except sqlite3.OperationalError:
                rows = connection.execute("SELECT * FROM %s" % quoted).fetchall()
                offset = 0
            for row in rows:
                rowid = row[0] if offset else None
                for column, value in zip(columns, row[offset:]):
                    yield table, column, rowid, value
    finally:
        connection.close()


class Node:
    """One service process: a temp database, a free port, a fake GitHub."""

    def __init__(self, test, hosted=False, configured=True, tenancy=True, environment=None, directory=None):
        if directory is None:
            self.temp = tempfile.TemporaryDirectory()
            test.addCleanup(self.temp.cleanup)
            self.dir = Path(self.temp.name)
        else:
            # A second process of the same node: the directory, and with it the
            # control database, is the one the first process opened.
            self.temp = None
            self.dir = Path(directory)
        self.opener = FakeGitHub()
        self.records = []
        self.server = None
        self.listening = threading.Event()
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            self.port = probe.getsockname()[1]
        self.origin = "http://127.0.0.1:%d" % self.port
        self.github = GitHubAuth(CLIENT_ID, SECRET if configured else "",
                                 public_origin=PUBLIC_ORIGIN if hosted else "",
                                 loopback_origin=self.origin, opener=self.opener,
                                 resolver=resolver_for("140.82.121.6"))
        values = {"AERION_BOOTSTRAP_TOKEN": BOOTSTRAP} if hosted else {}
        values.update(environment or {})
        environment_patch = mock.patch.dict(os.environ, values)
        environment_patch.start()
        self.thread = threading.Thread(target=serve, kwargs=dict(
            database=str(self.dir / "workspace.db"), port=self.port, tenancy=tenancy, cloud=False,
            github=self.github, log=lambda event, **fields: self.records.append(dict(fields, event=event)),
            on_listening=self._listening), daemon=True)
        self.thread.start()
        if not self.listening.wait(15):
            environment_patch.stop()
            raise AssertionError("the service did not bind its port")
        environment_patch.stop()
        test.addCleanup(self.stop)
        self.wait_ready()

    def _listening(self, server):
        self.server = server
        self.listening.set()

    def stop(self):
        if self.server is not None:
            self.server.shutdown()
            self.server = None
        self.thread.join(timeout=15)

    def wait_ready(self):
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            try:
                if self.call("GET", "/readyz").status == 200:
                    return
            except OSError:
                pass
            time.sleep(0.05)
        raise AssertionError("the service never became ready")

    def call(self, method, path, body=None, token=None, cookie=None, host=None, forwarded=None, headers=None):
        head = {"Accept": "application/json"}
        if token:
            head["Authorization"] = "Bearer " + token
        if cookie:
            head["Cookie"] = cookie
        if host:
            head["Host"] = host
        if forwarded:
            head["X-Forwarded-For"] = forwarded
        if body is None and method == "POST":
            body = {}
        if body is not None:
            head["Content-Type"] = "application/json"
        head.update(headers or {})
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=15)
        try:
            connection.request(method, path, body=None if body is None else json.dumps(body).encode("utf-8"),
                               headers=head)
            response = connection.getresponse()
            return Response(response.status, response.getheaders(), response.read())
        finally:
            connection.close()

    def control_bytes(self):
        blob = b""
        for suffix in ("", "-wal"):
            path = self.dir / ("workspace.db.control.db" + suffix)
            if path.is_file():
                blob += path.read_bytes()
        return blob

    def control_values(self):
        """Every value of every control table: (table, column, rowid, value)."""
        return list(control_values(self.dir / "workspace.db.control.db"))

    def count(self, table):
        """Rows in one control table, read from the database the service wrote."""
        connection = sqlite3.connect(str(self.dir / "workspace.db.control.db"), timeout=15)
        try:
            return int(connection.execute("SELECT COUNT(*) FROM %s" % table).fetchone()[0])
        finally:
            connection.close()


class Flow:
    """Claim, start and callback helpers shared by the test classes."""

    environment = None

    def setUp(self):
        self.node = Node(self, hosted=self.hosted, environment=self.environment)

    def request(self, method, path, **kwargs):
        if self.hosted:
            kwargs.setdefault("host", PUBLIC_HOST)
            kwargs.setdefault("forwarded", CLIENT_IP)
        return self.node.call(method, path, **kwargs)

    def claim(self, **extra):
        return self.request("POST", "/api/session/claim",
                            body=dict(name="Hugo", email="owner@example.com", workspaceName="主档案", **extra))

    def start(self, intent, **kwargs):
        return self.request("GET", START_PATH + "?intent=" + intent, **kwargs)

    def pending(self, response):
        """The state and the browser nonce a start response left behind."""
        query = parse_qs(urlsplit(response.header("location")).query)
        state = query["state"][0]
        return state, response.cookies[nonce_cookie_name(state)], query

    def callback(self, **query):
        nonce = query.pop("nonce", None)
        forwarded = query.pop("forwarded", None)
        # The browser holds one nonce cookie per state, and sends the one that
        # belongs to the state of this callback.
        cookie = "%s=%s" % (nonce_cookie_name(query.get("state", "")), nonce) if nonce else None
        return self.request("GET", CALLBACK_PATH + "?" + urlencode(query), forwarded=forwarded,
                            cookie=cookie)


class LoopbackFlowTests(Flow, unittest.TestCase):
    hosted = False

    def test_linking_binds_the_account_and_replaces_the_session(self):
        claimed = self.claim()
        self.assertEqual(claimed.status, 200)
        old_token = claimed.json()["token"]
        started = self.start("link", token=old_token)
        self.assertEqual(started.status, 302)
        self.assertEqual(started.raw, b"")
        state, nonce, query = self.pending(started)
        target = urlsplit(started.header("location"))
        self.assertEqual("%s://%s%s" % (target.scheme, target.netloc, target.path), AUTHORIZE_URL)
        self.assertEqual(query["client_id"], [CLIENT_ID])
        self.assertEqual(query["redirect_uri"], [self.node.origin + CALLBACK_PATH])
        self.assertEqual(query["scope"], ["read:user"])
        self.assertEqual(query["code_challenge_method"], ["S256"])
        self.assertNotIn(SECRET, started.header("location"))
        self.assertEqual(self.node.github.states.pending(), 1)

        done = self.callback(code=CODE, state=state, nonce=nonce)
        self.assertEqual(done.status, 302)
        self.assertEqual(done.header("location"), "/?github=linked")
        self.assertEqual(done.raw, b"")
        cookies = done.all("set-cookie")
        self.assertEqual(len(cookies), 2)
        self.assertTrue(any(item.startswith(nonce_cookie_name(state) + "=;") and "Max-Age=0" in item
                            for item in cookies), "the nonce cookie of this state is cleared")
        session_cookie = next(item for item in cookies if item.startswith("aerion_session="))
        self.assertIn("HttpOnly", session_cookie)
        self.assertIn("SameSite=Strict", session_cookie)
        self.assertNotIn("Secure", session_cookie, "a loopback node serves plain HTTP")
        new_token = done.cookies["aerion_session"]

        session = self.request("GET", "/api/session", token=new_token)
        self.assertEqual(session.status, 200)
        payload = session.json()
        self.assertEqual(payload["session"]["auth"], "github")
        self.assertEqual(payload["member"]["email"], "owner@example.com")
        self.assertEqual(payload["hosted"], False)
        self.assertEqual(payload["github"]["configured"], True)
        self.assertEqual(self.request("GET", "/api/session", token=old_token).status, 401,
                         "the session that started the link is replaced")

        # GitHub saw exactly two calls: the code exchange with the verifier, then the profile.
        self.assertEqual([item.full_url for item in self.node.opener.requests], [TOKEN_URL, USER_URL])
        sent = parse_qs(self.node.opener.requests[0].data.decode("ascii"))
        self.assertEqual(sent["code"], [CODE])
        self.assertEqual(sent["redirect_uri"], [self.node.origin + CALLBACK_PATH])
        self.assertEqual(challenge_for(sent["code_verifier"][0]), query["code_challenge"][0])
        self.assertEqual(self.node.opener.requests[1].get_header("Authorization"), "Bearer " + TOKEN)

        identity = self.request("GET", "/api/session/identity", token=new_token).json()
        self.assertEqual(identity["auth"], "github")
        self.assertEqual([(row["provider"], row["subject"], row["login"]) for row in identity["identities"]],
                         [("github", "1234567", "Hugo-XK")])
        unlinked = self.request("POST", "/api/session/identity/github/unlink", token=new_token)
        self.assertEqual(unlinked.status, 200)
        self.assertEqual(unlinked.json()["unlinked"], "github")
        after = self.request("GET", "/api/session/identity", token=new_token).json()
        self.assertEqual(after["identities"], [])
        self.assertEqual(after["auth"], "local", "the current session stays, downgraded to local")
        self.assertEqual(self.request("POST", "/api/session/identity/github/unlink", token=new_token).status, 404)

    def test_sign_in_only_resolves_a_binding_and_never_creates_a_member(self):
        claimed = self.claim()
        token, workspace_id = claimed.json()["token"], claimed.json()["workspace"]["id"]
        state, nonce, _ = self.pending(self.start("signin"))
        self.assertEqual(self.callback(code=CODE, state=state, nonce=nonce).header("location"),
                         "/?github_error=identity_unbound")
        members = self.request("GET", "/api/workspaces/%s/members" % workspace_id, token=token).json()["members"]
        self.assertEqual(len(members), 1, "an unbound account must not create a member")
        self.assertEqual(self.request("GET", "/api/session").status, 401)

        state, nonce, _ = self.pending(self.start("link", token=token))
        self.assertEqual(self.callback(code=CODE, state=state, nonce=nonce).header("location"), "/?github=linked")
        state, nonce, _ = self.pending(self.start("signin"))
        done = self.callback(code=CODE, state=state, nonce=nonce)
        self.assertEqual(done.header("location"), "/?github=signed_in")
        signed_in = self.request("GET", "/api/session", token=done.cookies["aerion_session"]).json()
        self.assertEqual(signed_in["member"]["id"], members[0]["id"])
        self.assertEqual(signed_in["session"]["auth"], "github")

    def test_state_is_single_use_and_bound_to_the_browser(self):
        token = self.claim().json()["token"]
        state, nonce, _ = self.pending(self.start("link", token=token))
        self.assertEqual(self.callback(code=CODE, state=state).header("location"), "/?github_error=state")
        self.assertEqual(self.node.github.states.pending(), 0, "a rejected state is destroyed, not left pending")
        self.assertEqual(self.node.opener.requests, [], "a rejected state never reaches GitHub")

        state, nonce, _ = self.pending(self.start("link", token=token))
        self.assertEqual(self.callback(code=CODE, state=state, nonce="wrong-nonce-value-000000").header("location"),
                         "/?github_error=state")
        state, nonce, _ = self.pending(self.start("link", token=token))
        self.assertEqual(self.callback(code=CODE, state="forged-state-value-000000", nonce=nonce).header("location"),
                         "/?github_error=state")
        self.assertEqual(self.node.github.states.pending(), 1, "a forged state leaves the real one pending")

        linked = self.callback(code=CODE, state=state, nonce=nonce)
        self.assertEqual(linked.header("location"), "/?github=linked")
        token = linked.cookies["aerion_session"]
        self.assertEqual(self.callback(code=CODE, state=state, nonce=nonce).header("location"),
                         "/?github_error=state", "a state is consumed exactly once")
        self.assertEqual(len(self.node.opener.requests), 2, "only the accepted attempt reached GitHub")

        before = len(self.node.opener.requests)
        for query in ({"code": CODE, "state": "short"}, {"code": "bad code!", "state": state},
                      {"code": CODE}, {"state": state}, {"code": CODE, "state": state + "x" * 200}):
            fresh_state, fresh_nonce, _ = self.pending(self.start("link", token=token))
            self.assertEqual(self.callback(nonce=fresh_nonce, **query).header("location"),
                             "/?github_error=invalid_request", query)
        self.assertEqual(len(self.node.opener.requests), before)

    def test_a_provider_error_is_reduced_to_a_fixed_code(self):
        token = self.claim().json()["token"]
        state, nonce, _ = self.pending(self.start("link", token=token))
        done = self.callback(error="access_denied", error_description="<script>alert(1)</script>",
                             state=state, nonce=nonce)
        self.assertEqual(done.header("location"), "/?github_error=denied")
        self.assertEqual(done.raw, b"")
        self.assertNotIn("<script>", json.dumps(done.headers))
        self.assertNotIn("access_denied", json.dumps(done.headers))
        self.assertEqual(self.node.github.states.pending(), 0, "an aborted flow leaves nothing pending")
        self.assertEqual(self.node.opener.requests, [])

    def test_linking_needs_the_session_that_started_it(self):
        self.assertEqual(self.start("link").header("location"), "/?github_error=auth_required")
        self.assertEqual(self.node.github.states.pending(), 0, "no state is issued without a session")
        token = self.claim().json()["token"]
        state, nonce, _ = self.pending(self.start("link", token=token))
        self.assertEqual(self.request("POST", "/api/session/logout", token=token).status, 200)
        done = self.callback(code=CODE, state=state, nonce=nonce)
        self.assertEqual(done.header("location"), "/?github_error=link_session_expired")
        self.assertNotIn("aerion_session", done.cookies)
        self.assertEqual(self.request("GET", "/api/session").status, 401)

    def test_nothing_secret_reaches_the_browser_the_log_or_the_database(self):
        token = self.claim().json()["token"]
        started = self.start("link", token=token)
        state, nonce, _ = self.pending(started)
        done = self.callback(code=CODE, state=state, nonce=nonce)
        session = self.request("GET", "/api/session", token=done.cookies["aerion_session"])
        identity = self.request("GET", "/api/session/identity", token=done.cookies["aerion_session"])
        responses = {"start": started, "callback": done, "session": session, "identity": identity}
        for name, response in responses.items():
            blob = json.dumps(response.headers, ensure_ascii=False) + response.raw.decode("utf-8", "replace")
            self.assertNotIn(TOKEN, blob, name)
            self.assertNotIn(SECRET, blob, name)
            if name != "start":
                self.assertNotIn(CODE, blob, name)
                self.assertNotIn(state, blob, name)
        self.assertNotIn("refresh_token", identity.raw.decode("utf-8"))
        logged = json.dumps(self.node.records, ensure_ascii=False)
        for secret in (TOKEN, SECRET, CODE, state, nonce):
            self.assertNotIn(secret, logged)
        self.assertIn("auth.github", logged)
        stored = self.node.control_bytes()
        for secret in (TOKEN, SECRET, CODE, state, nonce):
            self.assertNotIn(secret.encode("ascii"), stored)
        self.assertNotIn(done.cookies["aerion_session"].split(".", 1)[1].encode("ascii"), stored,
                         "only a digest of the session secret is stored")

    def test_a_failed_exchange_or_profile_is_typed_and_issues_nothing(self):
        token = self.claim().json()["token"]
        for failure, expected in ((mock.patch.object(self.node.github, "exchange", side_effect=self._failed("token_exchange")), "failed"),
                                  (mock.patch.object(self.node.github, "profile", side_effect=self._failed("profile")), "failed"),
                                  (mock.patch.object(self.node.github, "exchange", side_effect=self._failed("unreachable")), "failed")):
            state, nonce, _ = self.pending(self.start("link", token=token))
            with failure:
                done = self.callback(code=CODE, state=state, nonce=nonce)
            self.assertEqual(done.header("location"), "/?github_error=" + expected)
            self.assertNotIn("aerion_session", done.cookies)
        self.assertEqual(self.request("GET", "/api/session/identity", token=token).json()["identities"], [])

    @staticmethod
    def _failed(code):
        return GitHubError(code, "GitHub is not available")

    def test_two_tabs_signing_in_at_once_both_complete(self):
        token = self.claim().json()["token"]
        state, nonce, _ = self.pending(self.start("link", token=token))
        self.assertEqual(self.callback(code=CODE, state=state, nonce=nonce).header("location"), "/?github=linked")

        first, second = self.start("signin"), self.start("signin")
        first_state, first_nonce, _ = self.pending(first)
        second_state, second_nonce, _ = self.pending(second)
        self.assertNotEqual(first_state, second_state)
        self.assertNotEqual(first_nonce, second_nonce)
        self.assertEqual(self.node.github.states.pending(), 2, "both attempts are pending at the same time")
        # One browser holds both cookies: the second tab did not overwrite the first.
        jar = {}
        for response in (first, second):
            for value in response.all("set-cookie"):
                name, _, item = value.split(";", 1)[0].partition("=")
                jar[name] = item
        self.assertEqual(set(jar), {nonce_cookie_name(first_state), nonce_cookie_name(second_state)})
        self.assertEqual(jar[nonce_cookie_name(first_state)], first_nonce)
        self.assertEqual(jar[nonce_cookie_name(second_state)], second_nonce)

        done_first = self.callback(code=CODE, state=first_state, nonce=first_nonce)
        done_second = self.callback(code=CODE, state=second_state, nonce=second_nonce)
        self.assertEqual(done_first.header("location"), "/?github=signed_in")
        self.assertEqual(done_second.header("location"), "/?github=signed_in")
        self.assertEqual(self.node.github.states.pending(), 0)

        # A tab cannot finish with the nonce of another tab.
        third_state, third_nonce, _ = self.pending(self.start("signin"))
        self.assertEqual(self.callback(code=CODE, state=third_state, nonce=first_nonce).header("location"),
                         "/?github_error=state")
        self.assertEqual(len(self.node.opener.requests), 6, "the two accepted attempts are the only ones that reached GitHub")
        self.assertNotEqual(third_nonce, first_nonce)


class DurableStateRouteTests(unittest.TestCase):
    """A sign-in in flight is finished by another process of the same node."""

    def claim(self, node):
        response = node.call("POST", "/api/session/claim",
                             body=dict(name="Hugo", email="owner@example.com", workspaceName="主档案"))
        self.assertEqual(response.status, 200)
        return response.json()["token"]

    def start(self, node, token):
        started = node.call("GET", START_PATH + "?intent=link", token=token)
        self.assertEqual(started.status, 302)
        state = parse_qs(urlsplit(started.header("location")).query)["state"][0]
        return state, started.cookies[nonce_cookie_name(state)]

    def finish(self, node, state, nonce):
        return node.call("GET", CALLBACK_PATH + "?" + urlencode({"code": CODE, "state": state}),
                         cookie="%s=%s" % (nonce_cookie_name(state), nonce))

    def test_a_pending_state_is_completed_after_a_restart(self):
        first = Node(self)
        token = self.claim(first)
        state, nonce = self.start(first, token)
        self.assertEqual(first.github.states.pending(), 1)
        first.stop()
        second = Node(self, directory=first.dir)
        self.assertEqual(second.github.states.pending(), 1, "the pending state outlived the process")
        done = self.finish(second, state, nonce)
        self.assertEqual(done.header("location"), "/?github=linked")
        session = second.call("GET", "/api/session", token=done.cookies["aerion_session"])
        self.assertEqual(session.json()["session"]["auth"], "github")
        self.assertEqual([item.full_url for item in second.opener.requests], [TOKEN_URL, USER_URL],
                         "the process that consumed the state made the exchange")

    def test_a_second_process_consumes_what_the_first_issued(self):
        first = Node(self)
        token = self.claim(first)
        state, nonce = self.start(first, token)
        second = Node(self, directory=first.dir)
        self.assertEqual(second.github.states.pending(), 1, "the second process sees the pending state")
        done = self.finish(second, state, nonce)
        self.assertEqual(done.header("location"), "/?github=linked")
        self.assertEqual(first.github.states.pending(), 0, "the first process sees that it was consumed")
        replay = self.finish(second, state, nonce)
        self.assertEqual(replay.header("location"), "/?github_error=state", "a state is consumed exactly once")
        self.assertEqual(first.opener.requests, [], "the issuing process never called GitHub")
        self.assertEqual(len(second.opener.requests), 2, "only the accepted attempt reached GitHub")


class HostedFlowTests(Flow, unittest.TestCase):
    hosted = True

    def test_the_first_owner_needs_the_bootstrap_token_and_reentry_is_refused(self):
        anonymous = self.request("GET", "/api/session")
        self.assertEqual(anonymous.status, 401)
        self.assertIs(anonymous.json()["hosted"], True)
        self.assertEqual(anonymous.json()["claim"], True, "a node without an owner asks for the operator's claim")
        self.assertEqual(anonymous.json()["signup"], "invite", "a node never opens itself by accident")
        self.assertEqual(anonymous.json()["github"]["configured"], True)
        body = dict(name="Hugo", email="owner@example.com", workspaceName="主档案")
        self.assertEqual(self.request("POST", "/api/session/claim", body=body).status, 403)
        self.assertEqual(self.request("POST", "/api/session/claim",
                                      body=dict(body, bootstrapToken="wrong-" + "0" * 40)).status, 403)
        claimed = self.request("POST", "/api/session/claim", body=dict(body, bootstrapToken=BOOTSTRAP))
        self.assertEqual(claimed.status, 200)
        self.assertEqual(self.request("GET", "/api/session").json()["claim"], False)
        self.assertEqual(self.request("POST", "/api/session/claim",
                                      body=dict(body, bootstrapToken=BOOTSTRAP)).status, 409,
                         "the token only works while the node has no owner")
        self.assertEqual(self.request("POST", "/api/session/reenter", body={"email": "owner@example.com"}).status, 403)

    def test_a_hosted_node_secures_cookies_headers_hosts_and_origins(self):
        claimed = self.request("POST", "/api/session/claim",
                               body=dict(name="Hugo", email="owner@example.com", bootstrapToken=BOOTSTRAP),
                               headers={"Origin": PUBLIC_ORIGIN})
        self.assertEqual(claimed.status, 200)
        cookie = claimed.header("set-cookie")
        self.assertIn("; Secure", cookie)
        self.assertEqual(claimed.header("strict-transport-security"), "max-age=31536000")
        self.assertEqual(self.request("POST", "/api/session/claim",
                                      body=dict(name="Other", email="other@example.com", bootstrapToken=BOOTSTRAP),
                                      headers={"Origin": "https://evil.example"}).status, 403)
        self.assertEqual(self.node.call("GET", "/api/session", host="evil.example").status, 403)
        self.assertEqual(self.node.call("GET", "/api/session", host="evil.example", forwarded=CLIENT_IP).status, 403)
        started = self.start("link", cookie="aerion_session=" + claimed.cookies["aerion_session"])
        self.assertIn("; Secure", started.header("set-cookie"))
        self.assertEqual(started.header("strict-transport-security"), "max-age=31536000")
        self.assertEqual(parse_qs(urlsplit(started.header("location")).query)["redirect_uri"],
                         [PUBLIC_ORIGIN + CALLBACK_PATH])

    def test_a_local_session_cannot_switch_and_sees_only_its_own_workspace(self):
        token = self.request("POST", "/api/session/claim",
                             body=dict(name="Hugo", email="owner@example.com", bootstrapToken=BOOTSTRAP)).json()["token"]
        created = self.request("POST", "/api/workspaces", body={"name": "俱乐部"}, token=token)
        self.assertEqual(created.status, 200)
        other = created.json()["workspace"]["id"]
        listed = self.request("GET", "/api/workspaces", token=token).json()["workspaces"]
        self.assertEqual(len(listed), 1, "an email is not an identity on a hosted node")
        self.assertNotEqual(listed[0]["id"], other)
        denied = self.request("POST", "/api/session/switch", body={"workspaceId": other}, token=token)
        self.assertEqual(denied.status, 403)
        self.assertEqual(denied.json()["code"], "identity_required")
        deletion = self.request("POST", "/api/workspaces/%s/delete" % other, body={"confirm": "俱乐部"}, token=token)
        self.assertEqual(deletion.status, 403)

        state, nonce, _ = self.pending(self.start("link", token=token))
        linked = self.callback(code=CODE, state=state, nonce=nonce)
        self.assertEqual(linked.header("location"), "/?github=linked")
        identity_token = linked.cookies["aerion_session"]
        self.assertIn("; Secure", next(item for item in linked.all("set-cookie") if item.startswith("aerion_session=")))
        self.assertEqual(len(self.request("GET", "/api/workspaces", token=identity_token).json()["workspaces"]), 1)
        self.assertEqual(self.request("POST", "/api/session/switch", body={"workspaceId": other},
                                      token=identity_token).json()["code"], "identity_not_linked")
        # A workspace created by an identity session is bound to it at once.
        fresh = self.request("POST", "/api/workspaces", body={"name": "第二个"}, token=identity_token)
        self.assertEqual(fresh.status, 200)
        switched = self.request("POST", "/api/session/switch",
                                body={"workspaceId": fresh.json()["workspace"]["id"]}, token=identity_token)
        self.assertEqual(switched.status, 200)
        self.assertEqual(switched.json()["session"]["auth"], "github")

    def test_the_limits_count_the_forwarded_client(self):
        token = self.request("POST", "/api/session/claim",
                             body=dict(name="Hugo", email="owner@example.com", bootstrapToken=BOOTSTRAP)).json()["token"]
        # One client may hold eight pending sign-ins, and no more.
        for _ in range(8):
            self.assertEqual(self.start("signin", token=token).status, 302)
        self.assertEqual(self.start("signin", token=token).header("location"), "/?github_error=rate_limited")
        self.assertEqual(self.start("signin", token=token, forwarded="198.51.100.4").status, 302,
                         "another client has its own allowance")
        self.assertEqual(self.start("signin", token=token, forwarded="198.51.100.4, " + CLIENT_IP).header("location"),
                         "/?github_error=rate_limited", "the right-most forwarded hop is the client")
        # A start and a callback both count against a per-minute budget of twenty.
        client = "198.51.100.9"
        for index in range(10):
            state, nonce, _ = self.pending(self.start("signin", token=token, forwarded=client))
            self.assertEqual(self.callback(code=CODE, state=state, nonce=nonce, forwarded=client).header("location"),
                             "/?github_error=identity_unbound")
        self.assertEqual(self.start("signin", token=token, forwarded=client).header("location"),
                         "/?github_error=rate_limited")
        self.assertEqual(self.start("signin", token=token, forwarded="198.51.100.30").status, 302)
        self.assertEqual(self.request("POST", "/api/session/logout", token=token).status, 200,
                         "the rest of the API keeps its own budget")


class HostedSignUpBase(Flow):
    """Helpers for the self-service sign-up flows on a hosted node."""

    hosted = True

    def owner_token(self):
        return self.claim(bootstrapToken=BOOTSTRAP).json()["token"]

    def sign_up(self, client=CLIENT_IP):
        state, nonce, _ = self.pending(self.start("signin", forwarded=client))
        return self.callback(code=CODE, state=state, nonce=nonce, forwarded=client)

    @staticmethod
    def session_cookie(response):
        return "aerion_session=" + response.cookies["aerion_session"]

    def counts(self):
        return tuple(self.node.count(table) for table in ("workspaces", "members", "identities"))


class HostedSignUpTests(HostedSignUpBase, unittest.TestCase):
    environment = {"AERION_SIGNUP": "open"}

    def test_an_unclaimed_node_refuses_sign_up_and_creates_nothing(self):
        anonymous = self.request("GET", "/api/session").json()
        self.assertIs(anonymous["claim"], True)
        self.assertEqual(anonymous["signup"], "open")
        done = self.sign_up()
        self.assertEqual(done.status, 302)
        self.assertEqual(done.header("location"), "/?github_error=node_unclaimed")
        self.assertNotIn("aerion_session", done.cookies)
        self.assertEqual(self.counts(), (1, 0, 0))
        self.assertEqual(self.request("GET", "/api/session").status, 401)

    def test_a_github_account_opens_its_own_workspace_and_signs_in_again(self):
        operator = self.owner_token()
        operator_workspace = self.request("GET", "/api/workspaces", token=operator).json()["current"]["id"]
        done = self.sign_up()
        self.assertEqual(done.header("location"), "/?github=created")
        cookie = next(item for item in done.all("set-cookie") if item.startswith("aerion_session="))
        self.assertIn("; Secure", cookie)
        payload = self.request("GET", "/api/session", cookie=self.session_cookie(done)).json()
        self.assertEqual(payload["signup"], "open")
        self.assertEqual(payload["session"]["auth"], "github")
        self.assertEqual(payload["role"], "owner")
        self.assertEqual(payload["member"]["email"], "1234567+hugo-xk@users.noreply.github.com")
        self.assertEqual(payload["member"]["name"], "Hugo-XK")
        self.assertEqual(payload["workspace"]["name"], "Hugo-XK 的飞行档案")
        self.assertEqual(payload["workspace"]["kind"], "personal")
        self.assertEqual(len(payload["workspaces"]), 1)
        self.assertNotEqual(payload["workspace"]["id"], operator_workspace)
        self.assertEqual(self.counts(), (2, 2, 1))
        # The operator's session still sees only the operator's workspace.
        listed = self.request("GET", "/api/workspaces", token=operator).json()["workspaces"]
        self.assertEqual([row["id"] for row in listed], [operator_workspace])
        # The new tenant reads its own empty archive.
        state = self.request("GET", "/api/state", cookie=self.session_cookie(done))
        self.assertEqual(state.status, 200)
        self.assertEqual(state.json()["revision"], 0)
        # A second sign-in resolves the same workspace and creates nothing.
        again = self.sign_up()
        self.assertEqual(again.header("location"), "/?github=signed_in")
        second = self.request("GET", "/api/session", cookie=self.session_cookie(again)).json()
        self.assertEqual(second["workspace"]["id"], payload["workspace"]["id"])
        self.assertEqual(self.counts(), (2, 2, 1))
        # A different account gets a workspace of its own.
        self.node.opener.profile = {"id": 7654321, "login": "other-pilot"}
        other = self.sign_up(client="198.51.100.5")
        self.assertEqual(other.header("location"), "/?github=created")
        third = self.request("GET", "/api/session", cookie=self.session_cookie(other)).json()
        self.assertEqual(third["member"]["email"], "7654321+other-pilot@users.noreply.github.com")
        self.assertNotEqual(third["workspace"]["id"], payload["workspace"]["id"])
        self.assertEqual(self.counts(), (3, 3, 2))

    def test_nothing_secret_reaches_the_browser_the_log_or_the_database(self):
        self.owner_token()
        started = self.start("signin")
        state, nonce, _ = self.pending(started)
        done = self.callback(code=CODE, state=state, nonce=nonce)
        session = self.request("GET", "/api/session", cookie=self.session_cookie(done))
        responses = {"start": started, "callback": done, "session": session}
        for name, response in responses.items():
            blob = json.dumps(response.headers, ensure_ascii=False) + response.raw.decode("utf-8", "replace")
            for secret in (TOKEN, SECRET, BOOTSTRAP):
                self.assertNotIn(secret, blob, name)
            if name != "start":
                # The state and the browser nonce belong in the start navigation only.
                for secret in (CODE, state, nonce):
                    self.assertNotIn(secret, blob, name)
        logged = json.dumps(self.node.records, ensure_ascii=False)
        for secret in (TOKEN, SECRET, BOOTSTRAP, CODE, state, nonce):
            self.assertNotIn(secret, logged)
        self.assertIn('"status": "created"', logged)
        stored = self.node.control_bytes()
        for secret in (TOKEN, SECRET, BOOTSTRAP, CODE, state, nonce):
            self.assertNotIn(secret.encode("ascii"), stored)
        self.assertNotIn(done.cookies["aerion_session"].split(".", 1)[1].encode("ascii"), stored,
                         "only a digest of the session secret is stored")


class HostedInviteOnlyTests(HostedSignUpBase, unittest.TestCase):
    def test_a_closed_node_refuses_an_unbound_account_and_creates_nothing(self):
        operator = self.owner_token()
        self.assertEqual(self.request("GET", "/api/session").json()["signup"], "invite")
        done = self.sign_up()
        self.assertEqual(done.header("location"), "/?github_error=identity_unbound")
        self.assertNotIn("aerion_session", done.cookies)
        self.assertEqual(self.counts(), (1, 1, 0))
        # A bound account still signs in through the same entry point.
        state, nonce, _ = self.pending(self.start("link", token=operator))
        self.assertEqual(self.callback(code=CODE, state=state, nonce=nonce).header("location"), "/?github=linked")
        self.assertEqual(self.sign_up().header("location"), "/?github=signed_in")
        self.assertEqual(self.counts(), (1, 1, 1))


class HostedSignUpLimitTests(HostedSignUpBase, unittest.TestCase):
    environment = {"AERION_SIGNUP": "open", "AERION_MAX_WORKSPACES": "1"}

    def test_the_account_limit_refuses_the_next_workspace_and_creates_nothing(self):
        operator = self.owner_token()
        done = self.sign_up()
        self.assertEqual(done.header("location"), "/?github=created")
        refused = self.request("POST", "/api/workspaces", body={"name": "第二个"}, cookie=self.session_cookie(done))
        self.assertEqual(refused.status, 403)
        self.assertEqual(refused.json()["code"], "workspace_limit")
        # An unlinked session counts the workspace it is in.
        owner_refused = self.request("POST", "/api/workspaces", body={"name": "第三个"}, token=operator)
        self.assertEqual(owner_refused.status, 403)
        self.assertEqual(owner_refused.json()["code"], "workspace_limit")
        self.assertEqual(self.counts(), (2, 2, 1))
        # Another account is not affected by this one's usage.
        self.node.opener.profile = {"id": 7654321, "login": "other-pilot"}
        self.assertEqual(self.sign_up(client="198.51.100.5").header("location"), "/?github=created")
        self.assertEqual(self.counts(), (3, 3, 2))


class HostedNodeLimitTests(HostedSignUpBase, unittest.TestCase):
    environment = {"AERION_SIGNUP": "open", "AERION_MAX_TENANTS": "1"}

    def test_a_full_node_refuses_sign_up_and_workspace_creation(self):
        operator = self.owner_token()
        done = self.sign_up()
        self.assertEqual(done.header("location"), "/?github_error=node_full")
        self.assertNotIn("aerion_session", done.cookies)
        refused = self.request("POST", "/api/workspaces", body={"name": "第二个"}, token=operator)
        self.assertEqual(refused.status, 403)
        self.assertEqual(refused.json()["code"], "node_full")
        self.assertEqual(self.counts(), (1, 1, 0))


class ConfigurationTests(unittest.TestCase):
    def test_an_unconfigured_node_answers_with_a_fixed_error(self):
        node = Node(self, configured=False)
        started = node.call("GET", START_PATH + "?intent=signin")
        self.assertEqual(started.header("location"), "/?github_error=unconfigured")
        self.assertEqual(node.github.states.pending(), 0)
        self.assertEqual(node.call("GET", START_PATH + "?intent=link").header("location"), "/?github_error=unconfigured")
        status = node.call("GET", "/api/session").json()["github"]
        self.assertEqual(status["configured"], False)
        self.assertEqual(status["clientId"], CLIENT_ID, "the client id is public; the secret is what is missing")
        self.assertIn("together", status["reason"])
        self.assertNotIn(SECRET, json.dumps(status))

    def test_a_single_user_node_has_no_github_routes(self):
        node = Node(self, tenancy=False)
        for method in ("GET", "POST"):
            response = node.call(method, START_PATH)
            self.assertEqual(response.status, 404)
            self.assertEqual(response.json()["error"], "Not found")
        self.assertEqual(node.call("GET", CALLBACK_PATH + "?code=%s&state=%s" % (CODE, "x" * 32)).status, 404)

    def test_an_unknown_intent_or_method_is_refused(self):
        node = Node(self)
        self.assertEqual(node.call("GET", START_PATH + "?intent=delete").header("location"),
                         "/?github_error=invalid_request")
        self.assertEqual(node.call("POST", START_PATH).status, 404)
        self.assertEqual(node.call("GET", "/api/auth/github/other").status, 404)
        self.assertEqual(node.github.states.pending(), 0)

    def test_a_public_origin_needs_the_identity_layer(self):
        github = GitHubAuth(CLIENT_ID, SECRET, public_origin=PUBLIC_ORIGIN, loopback_origin="http://127.0.0.1:1")
        with tempfile.TemporaryDirectory() as temp:
            with self.assertRaises(SystemExit):
                serve(os.path.join(temp, "workspace.db"), 1, tenancy=False, github=github)

    def test_a_bad_public_origin_or_bootstrap_token_refuses_to_start(self):
        with tempfile.TemporaryDirectory() as temp:
            database = os.path.join(temp, "workspace.db")
            for environment in ({"AERION_PUBLIC_ORIGIN": "http://aerion.example"},
                                {"AERION_PUBLIC_ORIGIN": "https://127.0.0.1"},
                                {"AERION_PUBLIC_ORIGIN": PUBLIC_ORIGIN, "AERION_BOOTSTRAP_TOKEN": "too-short"}):
                with mock.patch.dict(os.environ, environment):
                    with self.assertRaises(SystemExit, msg=environment):
                        serve(database, 1, tenancy=True)
            self.assertFalse(os.path.exists(database), "a refused start must not touch the database")

    def test_a_bad_signup_switch_or_limit_refuses_to_start(self):
        with tempfile.TemporaryDirectory() as temp:
            database = os.path.join(temp, "workspace.db")
            for environment in ({"AERION_SIGNUP": "maybe"}, {"AERION_MAX_WORKSPACES": "-1"},
                                {"AERION_MAX_TENANTS": "many"}, {"AERION_MAX_TENANTS": "1.5"}):
                with mock.patch.dict(os.environ, environment):
                    with self.assertRaises(SystemExit, msg=environment):
                        serve(database, 1, tenancy=True)
            self.assertFalse(os.path.exists(database), "a refused start must not touch the database")


if __name__ == "__main__":
    unittest.main()
