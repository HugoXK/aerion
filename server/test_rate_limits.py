"""Tests for the node's rate limits: a window that survives a restart (#383).

The budgets are counted in the control database, so the tests here open real
SQLite connections — including a second one in a second process — and never
mock the store. The HTTP classes run a real service on loopback and read the
refusal a caller would read.

Author: HugoXK. Python standard library only.
"""
import http.client
import json
import os
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

import rate_limits
from rate_limits import (DEFAULT_LIMITS, RateLimitConfigError, RateLimitError, RateLimits,
                         address_key, classify, env_name, limits_from_env, parse_limit)
from service import serve
from test_github_routes import BOOTSTRAP, Flow

SERVER = str(Path(__file__).resolve().parent)

# A second process, so "two processes cannot both spend one budget" is measured
# and not asserted about an in-process object.
CHILD = """
import json, sqlite3, sys
sys.path.insert(0, sys.argv[1])
from rate_limits import RateLimitError, RateLimits
db = sqlite3.connect(sys.argv[2], isolation_level=None, timeout=15)
limits = RateLimits(db, environ={}, limits={("workspace", "read"): (4, 60.0)})
allowed = 0
for _ in range(4):
    try:
        limits.spend("workspace", "read", "ws_shared")
        allowed += 1
    except RateLimitError:
        pass
db.close()
print(json.dumps({"allowed": allowed}))
"""


class Clock:
    """A wall clock a test moves by hand: the store counts real epoch seconds."""

    def __init__(self, now=1000.0):
        self.now = now

    def __call__(self):
        return self.now

    def advance(self, seconds):
        self.now += seconds


def connect(path):
    """A control-database connection the way the registry's own is: autocommit."""
    connection = sqlite3.connect(str(path), isolation_level=None, timeout=15)
    connection.row_factory = sqlite3.Row
    return connection


class StoreCase(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / "control.db"
        self.db = connect(self.path)
        self.addCleanup(self.db.close)
        self.clock = Clock()
        self.rows = lambda: [dict(row) for row in
                             self.db.execute("SELECT dimension,budget,subject,at FROM rate_limit_hits ORDER BY at")]


class BoundaryTests(StoreCase):
    def test_exactly_at_the_limit_is_allowed_and_one_over_is_refused(self):
        limits = RateLimits(self.db, clock=self.clock, environ={}, limits={("ip", "write"): (3, 60.0)})
        for _ in range(3):
            self.assertIsNone(limits.spend("ip", "write", "203.0.113.7"))
        with self.assertRaises(RateLimitError) as caught:
            limits.spend("ip", "write", "203.0.113.7")
        self.assertEqual((caught.exception.dimension, caught.exception.budget), ("ip", "write"))
        self.assertEqual(caught.exception.status, 429)
        self.assertEqual(len(self.rows()), 3, "a refusal spends nothing")

    def test_the_window_slides_out_one_hit_at_a_time(self):
        limits = RateLimits(self.db, clock=self.clock, environ={}, limits={("ip", "write"): (3, 60.0)})
        # Three hits, one second apart: 1000, 1001 and 1002.
        for step in range(3):
            self.clock.now = 1000.0 + step
            limits.spend("ip", "write", "203.0.113.7")
        # The window is full, so a hit a second later is refused.
        self.clock.now = 1003.0
        with self.assertRaises(RateLimitError):
            limits.spend("ip", "write", "203.0.113.7")
        # 59.999 s after the first hit the oldest hit has not slid out yet.
        self.clock.now = 1059.999
        with self.assertRaises(RateLimitError) as caught:
            limits.spend("ip", "write", "203.0.113.7")
        self.assertEqual(caught.exception.retry_after, 1)
        # At exactly one window the oldest hit has slid out, so one request fits.
        self.clock.now = 1060.0
        limits.spend("ip", "write", "203.0.113.7")
        with self.assertRaises(RateLimitError):
            limits.spend("ip", "write", "203.0.113.7")
        # And once every hit has slid out, the whole budget is back.
        self.clock.now = 1120.0
        for _ in range(3):
            limits.spend("ip", "write", "203.0.113.7")

    def test_retry_after_counts_down_to_the_oldest_hit(self):
        limits = RateLimits(self.db, clock=self.clock, environ={}, limits={("ip", "read"): (1, 60.0)})
        limits.spend("ip", "read", "203.0.113.7")
        for waited, expected in ((0.0, 60), (10.0, 50), (59.5, 1)):
            self.clock.now = 1000.0 + waited
            with self.assertRaises(RateLimitError) as caught:
                limits.spend("ip", "read", "203.0.113.7")
            self.assertEqual(caught.exception.retry_after, expected)
        self.clock.now = 1060.0
        self.assertIsNone(limits.spend("ip", "read", "203.0.113.7"))

    def test_a_permissive_budget_counts_nothing_and_writes_nothing(self):
        limits = RateLimits(self.db, clock=self.clock, environ={})
        for _ in range(1000):
            limits.spend("workspace", "write", "ws_one")
            limits.spend("ip", "read", "203.0.113.7")
        self.assertEqual(self.rows(), [])

    def test_two_workspaces_and_two_addresses_do_not_share_one_budget(self):
        limits = RateLimits(self.db, clock=self.clock, environ={},
                            limits={("workspace", "read"): (1, 60.0), ("ip", "read"): (1, 60.0)})
        limits.spend("workspace", "read", "ws_one")
        with self.assertRaises(RateLimitError):
            limits.spend("workspace", "read", "ws_one")
        limits.spend("workspace", "read", "ws_two")
        limits.spend("ip", "read", "203.0.113.7")
        with self.assertRaises(RateLimitError):
            limits.spend("ip", "read", "203.0.113.7")
        limits.spend("ip", "read", "198.51.100.1")

    def test_expired_rows_of_a_key_nobody_touches_are_swept(self):
        limits = RateLimits(self.db, clock=self.clock, environ={}, limits={("ip", "read"): (5, 60.0)})
        limits.spend("ip", "read", "198.51.100.1")
        self.assertEqual(len(self.rows()), 1)
        self.clock.advance(120.0)
        limits.spend("ip", "read", "198.51.100.2")
        self.assertEqual([row["subject"] for row in self.rows()], [address_key("198.51.100.2")])

    def test_the_table_is_additive_and_may_be_created_again(self):
        RateLimits(self.db, environ={})
        RateLimits(self.db, environ={})
        tables = {row[0] for row in self.db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        self.assertIn("rate_limit_hits", tables)
        for statement in rate_limits.SCHEMA_SQL.split(";"):
            if statement.strip():
                self.assertIn("IF NOT EXISTS", statement)


class RestartTests(StoreCase):
    def test_a_second_store_on_the_same_database_sees_the_spent_window(self):
        first = RateLimits(self.db, clock=self.clock, environ={}, limits={("ip", "write"): (2, 60.0)})
        first.spend("ip", "write", "203.0.113.7")
        first.spend("ip", "write", "203.0.113.7")
        self.db.close()
        # A restart: a new connection, a new store, the same control database.
        self.db = connect(self.path)
        second = RateLimits(self.db, clock=self.clock, environ={}, limits={("ip", "write"): (2, 60.0)})
        with self.assertRaises(RateLimitError) as caught:
            second.spend("ip", "write", "203.0.113.7")
        self.assertEqual(caught.exception.retry_after, 60)
        # And the window still ends when it would have ended.
        self.clock.advance(60.0)
        self.assertIsNone(second.spend("ip", "write", "203.0.113.7"))

    def test_two_connections_cannot_both_spend_one_budget(self):
        budget = {("workspace", "read"): (4, 60.0)}
        first = RateLimits(self.db, clock=self.clock, environ={}, limits=budget)
        other = connect(self.path)
        self.addCleanup(other.close)
        second = RateLimits(other, clock=self.clock, environ={}, limits=budget)
        first.spend("workspace", "read", "ws_shared")
        first.spend("workspace", "read", "ws_shared")
        second.spend("workspace", "read", "ws_shared")
        second.spend("workspace", "read", "ws_shared")
        for store in (first, second):
            with self.assertRaises(RateLimitError):
                store.spend("workspace", "read", "ws_shared")
        self.assertEqual(len(self.rows()), 4)

    def test_a_second_process_cannot_spend_what_the_first_already_spent(self):
        # Both sides use the real clock: the child is a separate interpreter.
        limits = RateLimits(self.db, environ={}, limits={("workspace", "read"): (4, 60.0)})
        for _ in range(3):
            limits.spend("workspace", "read", "ws_shared")
        self.db.close()
        result = subprocess.run([sys.executable, "-c", CHILD, SERVER, str(self.path)],
                                capture_output=True, text=True, timeout=120)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout.strip().splitlines()[-1]), {"allowed": 1})
        self.db = connect(self.path)
        self.assertEqual(len(self.rows()), 4)


class RefusalShapeTests(StoreCase):
    def test_a_refusal_says_what_was_limited_and_when_to_retry(self):
        cases = (("ip", "read", "203.0.113.7"), ("workspace", "write", "ws_one"),
                 ("ip", "sync_merge", "203.0.113.7"), ("ip", "sync_peer", "203.0.113.7"),
                 ("ip", "report", "203.0.113.7"), ("ip", "auth", "203.0.113.7"),
                 ("ip", "operator", "203.0.113.7"))
        for dimension, budget, subject in cases:
            limits = RateLimits(self.db, clock=self.clock, environ={}, limits={(dimension, budget): (1, 60.0)})
            limits.spend(dimension, budget, subject)
            with self.assertRaises(RateLimitError) as caught:
                limits.spend(dimension, budget, subject)
            error = caught.exception
            self.assertEqual(error.status, 429)
            self.assertEqual(error.code, "rate_limited")
            self.assertEqual(error.body(), {"error": "Too many requests", "code": "rate_limited",
                                            "dimension": dimension, "budget": budget,
                                            "retryAfter": error.retry_after})
            self.assertEqual(error.headers(), {"Retry-After": str(error.retry_after)})
            self.assertGreaterEqual(error.retry_after, 1)
            blob = json.dumps(error.body(), ensure_ascii=False)
            self.assertNotIn(subject, blob, "a refusal never names the subject it counted")
            self.assertNotIn("/api/", blob, "a refusal never names a path")

    def test_an_address_is_counted_as_a_digest_and_never_stored_as_itself(self):
        limits = RateLimits(self.db, clock=self.clock, environ={}, limits={("ip", "read"): (5, 60.0)})
        limits.spend("ip", "read", "203.0.113.7")
        limits.spend("ip", "read", "2001:db8::1")
        subjects = {row["subject"] for row in self.rows()}
        self.assertEqual(subjects, {address_key("203.0.113.7"), address_key("2001:db8::1")})
        for address in ("203.0.113.7", "2001:db8::1"):
            self.assertNotIn(address, json.dumps(self.rows()))
        self.assertRegex(address_key("203.0.113.7"), r"^[0-9a-f]{64}$")

    def test_a_workspace_is_counted_by_the_id_the_node_made(self):
        limits = RateLimits(self.db, clock=self.clock, environ={}, limits={("workspace", "read"): (5, 60.0)})
        limits.spend("workspace", "read", "ws_" + "a" * 32)
        self.assertEqual([row["subject"] for row in self.rows()], ["ws_" + "a" * 32])


class DefaultTests(unittest.TestCase):
    def test_the_budgets_the_node_already_had_keep_their_numbers(self):
        self.assertEqual(DEFAULT_LIMITS[("ip", "all")], (240, 60.0))
        self.assertEqual(DEFAULT_LIMITS[("ip", "auth")], (20, 60.0))
        self.assertEqual(DEFAULT_LIMITS[("ip", "operator")], (60, 60.0))

    def test_every_budget_this_change_adds_is_permissive(self):
        for key, (requests, window) in DEFAULT_LIMITS.items():
            if key in (("ip", "all"), ("ip", "auth"), ("ip", "operator")):
                continue
            self.assertEqual(requests, 0, "%s must not be enforced until a number is decided" % (key,))
            self.assertEqual(window, 60.0, key)

    def test_the_node_has_no_workspace_budget_for_a_route_without_a_workspace(self):
        for budget in ("auth", "operator", "all"):
            self.assertNotIn(("workspace", budget), DEFAULT_LIMITS)

    def test_a_node_without_a_control_database_keeps_its_counters_in_the_process(self):
        clock = Clock()
        limits = RateLimits(None, clock=clock, environ={}, limits={("ip", "read"): (2, 60.0)})
        limits.spend("ip", "read", "203.0.113.7")
        limits.spend("ip", "read", "203.0.113.7")
        with self.assertRaises(RateLimitError):
            limits.spend("ip", "read", "203.0.113.7")
        clock.advance(60.0)
        limits.spend("ip", "read", "203.0.113.7")
        limits.spend("ip", "read", "203.0.113.7")
        with self.assertRaises(RateLimitError):
            limits.spend("ip", "read", "203.0.113.7")


class ClassifyTests(unittest.TestCase):
    def test_each_path_belongs_to_exactly_one_class(self):
        cases = (
            ("/api/auth/github/start", "GET", "", "auth"),
            ("/api/auth/github/callback", "GET", "", "auth"),
            ("/api/admin", "GET", "", "operator"),
            ("/api/admin/overview", "GET", "", "operator"),
            ("/api/admin/workspaces/ws_1/suspend", "POST", "", "operator"),
            ("/api/reports", "POST", "", "report"),
            ("/api/sync/merge", "POST", "", "sync_merge"),
            ("/api/sync/changes", "GET", "Bearer aer1p_token", "sync_peer"),
            ("/api/sync/peers", "GET", "", "sync_peer"),
            ("/api/sync/peers/ws_1/revoke", "POST", "", "sync_peer"),
            ("/api/sync/changes", "GET", "", "read"),
            ("/api/sync/status", "GET", "", "read"),
            ("/api/state", "GET", "", "read"),
            ("/api/state", "POST", "", "write"),
            ("/api/session/claim", "POST", "", "write"),
        )
        for path, method, authorization, expected in cases:
            self.assertEqual(classify(path, method, authorization), expected, (path, method))

    def test_a_caller_cannot_choose_a_cheaper_class(self):
        # The class follows the node's own route match, never the caller's intent.
        self.assertEqual(classify("/api/state?next=/api/admin/overview", "GET"), "read")
        self.assertEqual(classify("/api/reports", "GET"), "report")
        self.assertEqual(classify("/api/sync/merge", "GET"), "sync_merge")
        self.assertEqual(classify("/api/admin/../state", "GET"), "operator")
        # An offered pairing token cannot turn a merge into a peer read.
        self.assertEqual(classify("/api/sync/merge", "POST", "Bearer aer1p_token"), "sync_merge")


class ConfigurationTests(unittest.TestCase):
    def test_a_budget_is_configured_by_name(self):
        values = limits_from_env({"AERION_RATE_LIMIT_IP_WRITE": "30/60",
                                  "AERION_RATE_LIMIT_WORKSPACE_READ": " 5 / 30 ",
                                  "AERION_RATE_LIMIT_IP_SYNC_PEER": "2/15"})
        self.assertEqual(values, {("ip", "write"): (30, 60.0), ("workspace", "read"): (5, 30.0),
                                  ("ip", "sync_peer"): (2, 15.0)})
        self.assertEqual(env_name("workspace", "sync_merge"), "AERION_RATE_LIMIT_WORKSPACE_SYNC_MERGE")

    def test_an_empty_value_keeps_the_default(self):
        self.assertEqual(limits_from_env({"AERION_RATE_LIMIT_IP_WRITE": ""}), {})
        self.assertEqual(limits_from_env({"AERION_RATE_LIMIT_IP_WRITE": "   "}), {})

    def test_a_budget_the_node_cannot_use_is_refused(self):
        for raw in ("many/60", "30", "30/0", "30/-1", "-1/60", "a/b", "30/60/90", "3.5/60"):
            with self.assertRaises(RateLimitConfigError, msg=raw):
                parse_limit(raw)

    def test_a_name_the_node_does_not_have_is_not_read(self):
        self.assertEqual(limits_from_env({env_name("ip", "nowhere"): "1/60"}), {})


class StartupRefusalTests(unittest.TestCase):
    def test_a_budget_the_node_cannot_use_stops_it_before_the_database_is_opened(self):
        with tempfile.TemporaryDirectory() as temp:
            database = str(Path(temp) / "workspace.db")
            with mock.patch.dict(os.environ, {"AERION_RATE_LIMIT_IP_READ": "many/60"}, clear=True):
                with self.assertRaises(SystemExit) as caught:
                    serve(database=database, port=0, tenancy=True, log=lambda event, **fields: None)
            self.assertIn("AERION_RATE_LIMIT_IP_READ", str(caught.exception))
            self.assertEqual(sorted(Path(temp).iterdir()), [], "the node opened nothing")


class AddressDimensionTests(Flow, unittest.TestCase):
    """A loopback node whose per-address read budget is one request a minute."""

    hosted = False
    environment = {"AERION_RATE_LIMIT_IP_READ": "1/60"}

    def test_a_spent_address_budget_answers_429_with_a_body_and_a_retry_after(self):
        claimed = self.claim()
        self.assertEqual(claimed.status, 200, claimed.raw)
        token = claimed.json()["token"]
        first = self.request("GET", "/api/state", token=token)
        self.assertEqual(first.status, 200, first.raw)
        limited = self.request("GET", "/api/state", token=token)
        self.assertEqual(limited.status, 429, limited.raw)
        self.assertEqual(limited.header("cache-control"), "no-store")
        retry = limited.header("retry-after")
        self.assertRegex(retry, r"^[1-9][0-9]*$")
        body = limited.json()
        self.assertEqual(body, {"error": "Too many requests", "code": "rate_limited", "dimension": "ip",
                                "budget": "read", "retryAfter": int(retry)})
        blob = limited.raw.decode("utf-8")
        self.assertNotIn("/api/state", blob, "a refusal never names a path")
        self.assertNotIn(token, blob, "a refusal never names a token")
        # The refusal wrote nothing: three rows for the node-wide per-address
        # budget (the claim and both reads) and one for the read class.
        connection = sqlite3.connect(str(self.node.dir / "workspace.db.control.db"), timeout=15)
        try:
            spent = dict(connection.execute(
                "SELECT budget, COUNT(*) FROM rate_limit_hits GROUP BY budget").fetchall())
        finally:
            connection.close()
        self.assertEqual(spent, {"all": 3, "read": 1})


class WorkspaceDimensionTests(Flow, unittest.TestCase):
    """The same node shape, with the workspace dimension enforced instead."""

    hosted = False
    environment = {"AERION_RATE_LIMIT_WORKSPACE_READ": "1/60"}

    def test_a_spent_workspace_budget_answers_429_and_names_no_workspace(self):
        claimed = self.claim()
        self.assertEqual(claimed.status, 200, claimed.raw)
        token = claimed.json()["token"]
        workspace = claimed.json()["workspace"]["id"]
        first = self.request("GET", "/api/state", token=token)
        self.assertEqual(first.status, 200, first.raw)
        limited = self.request("GET", "/api/state", token=token)
        self.assertEqual(limited.status, 429, limited.raw)
        self.assertRegex(limited.header("retry-after"), r"^[1-9][0-9]*$")
        body = limited.json()
        self.assertEqual(body["dimension"], "workspace")
        self.assertEqual(body["budget"], "read")
        blob = limited.raw.decode("utf-8")
        self.assertNotIn(workspace, blob)
        self.assertNotIn("/api/state", blob)


class AuthTierTests(Flow, unittest.TestCase):
    """The GitHub sign-in tier keeps its redirect and gains a Retry-After."""

    hosted = True
    environment = {"AERION_RATE_LIMIT_IP_AUTH": "1/60"}

    def test_a_spent_sign_in_budget_stays_a_redirect_and_says_when_to_retry(self):
        claimed = self.claim(bootstrapToken=BOOTSTRAP)
        self.assertEqual(claimed.status, 200, claimed.raw)
        token = claimed.json()["token"]
        first = self.start("signin", token=token)
        self.assertEqual(first.status, 302, first.raw)
        limited = self.start("signin", token=token)
        self.assertEqual(limited.status, 302, limited.raw)
        self.assertEqual(limited.header("location"), "/?github_error=rate_limited")
        self.assertRegex(limited.header("retry-after"), r"^[1-9][0-9]*$")


class RestartOverHttpTests(unittest.TestCase):
    """A window that survives a restart, measured on a real service."""

    environment = {"AERION_RATE_LIMIT_IP_READ": "1/60"}

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.database = str(Path(self.temp.name) / "workspace.db")
        self.ports = []
        self.servers = []
        self.threads = []
        self.addCleanup(self.stop_all)

    def free_port(self):
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            return probe.getsockname()[1]

    def start(self):
        port = self.free_port()
        listening = threading.Event()
        holder = {}
        patch = mock.patch.dict(os.environ, self.environment)
        patch.start()
        try:
            thread = threading.Thread(target=serve, kwargs=dict(
                database=self.database, port=port, tenancy=True, cloud=False,
                log=lambda event, **fields: None,
                on_listening=lambda server: (holder.update(server=server), listening.set())), daemon=True)
            thread.start()
            if not listening.wait(30):
                raise AssertionError("the service did not bind its port")
        finally:
            patch.stop()
        self.ports.append(port)
        self.servers.append(holder["server"])
        self.threads.append(thread)
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            try:
                if self.call(port, "GET", "/readyz")[0] == 200:
                    return port
            except OSError:
                pass
            time.sleep(0.05)
        raise AssertionError("the service never became ready")

    def stop(self):
        server = self.servers.pop()
        thread = self.threads.pop()
        server.shutdown()
        thread.join(timeout=30)

    def stop_all(self):
        while self.servers:
            try:
                self.stop()
            except Exception:
                break

    def call(self, port, method, path, body=None, token=None):
        head = {"Accept": "application/json"}
        if token:
            head["Authorization"] = "Bearer " + token
        payload = None
        if body is not None:
            head["Content-Type"] = "application/json"
            payload = json.dumps(body).encode("utf-8")
        connection = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
        try:
            connection.request(method, path, body=payload, headers=head)
            response = connection.getresponse()
            raw = response.read()
            headers = response.getheaders()
            status = response.status
        finally:
            connection.close()
        return status, dict((key.lower(), value) for key, value in headers), raw

    def test_a_window_spent_before_a_restart_is_still_spent_after_it(self):
        port = self.start()
        status, _, raw = self.call(port, "POST", "/api/session/claim",
                                   body={"name": "Hugo", "email": "owner@example.com", "workspaceName": "主档案"})
        self.assertEqual(status, 200, raw)
        token = json.loads(raw.decode("utf-8"))["token"]
        self.assertEqual(self.call(port, "GET", "/api/state", token=token)[0], 200)
        status, headers, raw = self.call(port, "GET", "/api/state", token=token)
        self.assertEqual(status, 429, raw)
        self.assertIn("retry-after", headers)
        self.stop()

        # The same database, a new process: the window is not forgotten.
        port = self.start()
        status, headers, raw = self.call(port, "GET", "/api/state", token=token)
        self.assertEqual(status, 429, raw)
        body = json.loads(raw.decode("utf-8"))
        self.assertEqual((body["dimension"], body["budget"], body["code"]), ("ip", "read", "rate_limited"))
        self.assertRegex(headers["retry-after"], r"^[1-9][0-9]*$")


if __name__ == "__main__":
    unittest.main()
