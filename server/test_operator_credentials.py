"""Tests for the operator credential record: a digest, a scope set, an expiry.

The promise of this change is narrow and testable. What the node writes about
a credential is a digest and never the secret; a credential may be limited to a
scope set, and every route the node serves needs a scope the node names;
creation, rotation, revocation and expiry each leave a record, once; a revoked
secret stays revoked; and a run of failures that reaches the threshold the
operator configured closes the console for the cooldown and opens it again
afterwards. Nothing here starts a node and nothing here leaves the machine.

Author: HugoXK. Python standard library only.
"""
import datetime as dt
import os
import re
import sqlite3
import tempfile
import threading
import unittest
from pathlib import Path

import operator_credentials as credentials
from admin_auth import AdminAuth, AdminAuthError

ALPHA = "alpha-" + "0123456789abcdef" * 2
BRAVO = "bravo-" + "fedcba9876543210" * 2

# Every operator route the node serves, and the scope one request needs.
SERVED = (
    ("GET", "/api/admin/overview", "overview"),
    ("GET", "/api/admin/metrics", "metrics"),
    ("GET", "/api/admin/metrics/history", "metrics"),
    ("GET", "/api/admin/metrics/acceptance", "metrics"),
    ("GET", "/api/admin/provider-cost", "metrics"),
    ("GET", "/api/admin/workspaces", "workspaces.read"),
    ("GET", "/api/admin/workspaces/ws_0", "workspaces.read"),
    ("POST", "/api/admin/workspaces/ws_0/suspend", "workspaces.write"),
    ("POST", "/api/admin/workspaces/ws_0/resume", "workspaces.write"),
    ("POST", "/api/admin/workspaces/ws_0/delete", "workspaces.write"),
    ("GET", "/api/admin/audit", "audit"),
    ("GET", "/api/admin/reports", "reports.read"),
    ("GET", "/api/admin/reports/rp_0", "reports.read"),
    ("POST", "/api/admin/reports/rp_0/resolve", "reports.write"),
)

# Paths the node does not serve. They need no scope, because they are answered
# 404 whatever the credential holds: a limited credential learns nothing.
UNSERVED = (
    ("GET", "/api/admin"),
    ("POST", "/api/admin"),
    ("GET", "/api/admin/overview/extra"),
    ("GET", "/api/admin/metrics/history/extra"),
    ("GET", "/api/admin/workspaces/ws_0/suspend"),
    ("POST", "/api/admin/workspaces/ws_0/rename"),
    ("POST", "/api/admin/reports"),
    ("GET", "/api/admin/reports/rp_0/resolve"),
    ("GET", "/api/session"),
)


def token_file(test, text):
    """A 0600 token file the node is willing to read, in a directory of its own."""
    temp = tempfile.TemporaryDirectory()
    test.addCleanup(temp.cleanup)
    path = os.path.join(temp.name, "admin.tokens")
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(text)
    os.chmod(path, 0o600)
    return path


class Clock:
    """A clock the test moves: the record's own notion of now."""

    def __init__(self, start=dt.datetime(2026, 1, 1, tzinfo=dt.timezone.utc)):
        self.now = start

    def __call__(self):
        return self.now

    def advance(self, **parts):
        self.now += dt.timedelta(**parts)


class StoreCase(unittest.TestCase):
    """A control database of one table, and the rows the node would record."""

    def setUp(self):
        self.db = sqlite3.connect(":memory:", check_same_thread=False, isolation_level=None)
        self.db.row_factory = sqlite3.Row
        self.addCleanup(self.db.close)
        self.clock = Clock()
        self.events = []
        self.store = self.open_store()

    def open_store(self, ttl_days=None):
        return credentials.CredentialStore(
            self.db, threading.RLock(), ttl_days=ttl_days, clock=self.clock,
            record=lambda action, detail, label: self.events.append((action, detail, label)))

    def entries(self, *pairs):
        return tuple((label, credentials.digest(secret), scopes) for label, secret, scopes in pairs)

    def rows(self):
        return [dict(row) for row in
                self.db.execute("SELECT * FROM operator_credentials ORDER BY created,digest")]

    def actions(self):
        return [action for action, _, _ in self.events]


class CreationTests(StoreCase):
    def test_creation_is_recorded_once_and_the_table_holds_no_secret(self):
        self.store.sync("file", self.entries(("alpha", ALPHA, credentials.ALL)))
        self.assertEqual(self.actions(), ["operator.credential.created"])
        action, detail, label = self.events[0]
        self.assertEqual((action, label), ("operator.credential.created", "alpha"))
        self.assertEqual(detail, {"operator": "alpha", "source": "file",
                                  "scopes": ",".join(sorted(credentials.SCOPES))})
        rows = self.rows()
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["digest"], credentials.digest(ALPHA))
        self.assertEqual((rows[0]["label"], rows[0]["source"]), ("alpha", "file"))
        self.assertEqual((rows[0]["created"], rows[0]["expires"], rows[0]["expired_at"], rows[0]["revoked"]),
                         ("2026-01-01T00:00:00+00:00", None, None, None))
        # No column of any row is the secret, and the digest is not reversible
        # into it: what the node wrote is a one-way function of the secret.
        for row in rows:
            for column, value in row.items():
                self.assertNotIn(ALPHA, str(value), column)
        self.assertRegex(rows[0]["digest"], r"^[0-9a-f]{64}$")
        # A second pass over the same source changes nothing and records nothing.
        self.assertEqual(self.store.sync("file", self.entries(("alpha", ALPHA, credentials.ALL))), ())
        self.assertEqual(self.actions(), ["operator.credential.created"])
        self.assertEqual(len(self.rows()), 1)

    def test_a_digest_the_record_has_never_seen_is_not_a_refusal(self):
        # An existing deployment upgrades into an empty record: the credential
        # it already has must not be refused because the node never saw it.
        self.assertIsNone(self.store.lookup(credentials.digest(ALPHA)))
        auth = AdminAuth({"AERION_ADMIN_TOKEN": ALPHA})
        self.assertEqual(auth.authenticate(ALPHA.encode("utf-8")).state, "ok")
        auth.bind(self.store)
        self.assertEqual(auth.authenticate(ALPHA.encode("utf-8")).state, "ok")


class RevocationTests(StoreCase):
    def test_a_credential_that_leaves_the_source_is_revoked_and_the_other_stays(self):
        self.store.sync("file", self.entries(("alpha", ALPHA, credentials.ALL),
                                             ("beta", BRAVO, credentials.ALL)))
        self.events.clear()
        self.store.sync("file", self.entries(("beta", BRAVO, credentials.ALL)))
        self.assertEqual(self.actions(), ["operator.credential.revoked"])
        action, detail, label = self.events[0]
        self.assertEqual((action, label), ("operator.credential.revoked", "alpha"))
        self.assertEqual(detail, {"operator": "alpha", "source": "file", "reason": "removed"})
        self.assertEqual(self.store.lookup(credentials.digest(ALPHA)),
                         {"label": "alpha", "state": "revoked"})
        self.assertEqual(self.store.lookup(credentials.digest(BRAVO)),
                         {"label": "beta", "state": "ok"})
        row = [row for row in self.rows() if row["label"] == "alpha"][0]
        self.assertEqual((row["revoked"], row["revoked_reason"]), ("2026-01-01T00:00:00+00:00", "removed"))

    def test_adding_a_revoked_secret_again_does_not_bring_it_back(self):
        self.store.sync("file", self.entries(("alpha", ALPHA, credentials.ALL)))
        self.store.sync("file", ())
        self.events.clear()
        self.store.sync("file", self.entries(("alpha", ALPHA, credentials.ALL)))
        self.assertEqual(self.actions(), [])
        self.assertEqual(self.store.lookup(credentials.digest(ALPHA))["state"], "revoked")
        auth = AdminAuth({"AERION_ADMIN_TOKEN_FILE": token_file(self, "alpha:%s\n" % ALPHA)})
        auth.bind(self.store)
        refused = auth.authenticate(ALPHA.encode("utf-8"))
        self.assertEqual((refused.label, refused.state), ("alpha", "revoked"))


class RotationTests(StoreCase):
    def test_a_label_with_a_new_secret_is_a_rotation_and_the_old_secret_is_revoked(self):
        self.store.sync("file", self.entries(("alpha", ALPHA, credentials.ALL)))
        self.events.clear()
        self.store.sync("file", self.entries(("alpha", BRAVO, credentials.ALL)))
        self.assertEqual(self.actions(), ["operator.credential.revoked", "operator.credential.rotated",
                                          "operator.credential.created"])
        self.assertEqual(self.events[0][1]["reason"], "rotated")
        self.assertEqual(self.events[1][2], "alpha")
        self.assertEqual(self.store.lookup(credentials.digest(ALPHA))["state"], "revoked")
        self.assertEqual(self.store.lookup(credentials.digest(BRAVO)),
                         {"label": "alpha", "state": "ok"})
        # Both secrets of one label are in the record, and only one is live.
        self.assertEqual(sorted((row["label"], row["revoked"] is None) for row in self.rows()),
                         [("alpha", False), ("alpha", True)])

    def test_a_rotation_overlap_keeps_both_secrets_alive_until_the_first_leaves(self):
        self.store.sync("file", self.entries(("alpha", ALPHA, credentials.ALL)))
        self.store.sync("file", self.entries(("alpha", ALPHA, credentials.ALL),
                                             ("beta", BRAVO, credentials.ALL)))
        self.assertEqual(self.store.lookup(credentials.digest(ALPHA))["state"], "ok")
        self.assertEqual(self.store.lookup(credentials.digest(BRAVO))["state"], "ok")
        self.store.sync("file", self.entries(("beta", BRAVO, credentials.ALL)))
        self.assertEqual(self.store.lookup(credentials.digest(ALPHA))["state"], "revoked")
        self.assertEqual(self.store.lookup(credentials.digest(BRAVO))["state"], "ok")


class ExpiryTests(StoreCase):
    def test_an_expiry_is_fixed_at_creation_recorded_once_and_then_refused(self):
        self.store = self.open_store(ttl_days=1)
        self.store.sync("env", self.entries(("operator", ALPHA, credentials.ALL)))
        self.assertEqual(self.rows()[0]["expires"], "2026-01-02T00:00:00+00:00")
        self.assertEqual(self.events[0][1]["expires"], "2026-01-02T00:00:00+00:00")
        # An hour before the deadline nothing has happened.
        self.clock.advance(hours=23)
        self.store.sync("env", self.entries(("operator", ALPHA, credentials.ALL)))
        self.assertEqual(self.actions(), ["operator.credential.created"])
        self.assertEqual(self.store.lookup(credentials.digest(ALPHA))["state"], "ok")
        # An hour after it the credential is expired, and it is recorded once.
        self.clock.advance(hours=1)
        self.store.sync("env", self.entries(("operator", ALPHA, credentials.ALL)))
        self.assertEqual(self.actions(), ["operator.credential.created", "operator.credential.expired"])
        self.assertEqual(self.events[1][1], {"operator": "operator", "source": "env",
                                             "expires": "2026-01-02T00:00:00+00:00"})
        self.assertEqual(self.store.lookup(credentials.digest(ALPHA)),
                         {"label": "operator", "state": "expired"})
        self.assertEqual(self.rows()[0]["expired_at"], "2026-01-02T00:00:00+00:00")
        self.store.sync("env", self.entries(("operator", ALPHA, credentials.ALL)))
        self.assertEqual(self.actions(), ["operator.credential.created", "operator.credential.expired"])

    def test_an_expired_credential_is_refused_and_never_counts_as_a_failure(self):
        self.store = self.open_store(ttl_days=1)
        auth = AdminAuth({"AERION_ADMIN_TOKEN": ALPHA, "AERION_ADMIN_FAILURE_THRESHOLD": "1"})
        auth.bind(self.store)
        self.clock.advance(days=2)
        refused = auth.authenticate(ALPHA.encode("utf-8"))
        self.assertEqual((refused.label, refused.state), ("operator", "expired"))
        self.assertEqual(auth.failed_attempts, 0)
        self.assertEqual(auth.failure_run, 0)

    def test_a_revocation_outranks_an_expiry(self):
        self.store = self.open_store(ttl_days=1)
        self.store.sync("env", self.entries(("operator", ALPHA, credentials.ALL)))
        self.clock.advance(days=2)
        self.store.sync("env", ())
        self.assertEqual(self.store.lookup(credentials.digest(ALPHA))["state"], "revoked")


class ScopeTests(unittest.TestCase):
    def test_a_scope_set_is_a_closed_vocabulary(self):
        self.assertEqual(credentials.parse_scopes("audit"), frozenset({"audit"}))
        self.assertEqual(credentials.parse_scopes(" reports.read , audit "),
                         frozenset({"audit", "reports.read"}))
        self.assertEqual(credentials.parse_scopes("audit,"), frozenset({"audit"}))
        for value in ("", "   ", "audit,nope", "AUDIT", "audit audit", "audit;nope", "*"):
            with self.assertRaises(ValueError, msg=value):
                credentials.parse_scopes(value)

    def test_every_route_the_node_serves_needs_a_scope_it_names(self):
        for method, path, scope in SERVED:
            self.assertEqual(credentials.scope_for(path, method), scope, (method, path))
        for method, path in UNSERVED:
            self.assertIsNone(credentials.scope_for(path, method), (method, path))

    def test_a_route_the_service_adds_later_cannot_escape_the_mapping(self):
        # The rule the metrics gate applies to route names, applied to scopes:
        # every operator path the service compares by name needs one.
        source = Path(__file__).with_name("service.py").read_text(encoding="utf-8")
        named = sorted(set(re.findall(r'path=="(/api/admin/[^"]*)"', source)))
        self.assertTrue(named, "the service names its operator routes by path")
        for path in named:
            method = "POST" if path.endswith("/resolve") else "GET"
            self.assertIsNotNone(credentials.scope_for(path, method), path)

    def test_a_credential_holds_every_scope_when_its_line_names_none(self):
        auth = AdminAuth({"AERION_ADMIN_TOKEN": ALPHA})
        credential = auth.authenticate(ALPHA.encode("utf-8"))
        self.assertEqual(credential.scopes, credentials.ALL)
        for _, _, scope in SERVED:
            self.assertTrue(credential.allows(scope), scope)
        self.assertTrue(credential.allows(None))


class TokenFileTests(unittest.TestCase):
    """The source itself: what a line may say, and what it may never hold."""

    def test_a_line_may_limit_a_credential_to_a_scope_set(self):
        auth = AdminAuth({"AERION_ADMIN_TOKEN_FILE":
                          token_file(self, "alpha:%s scopes=audit,reports.read\n" % ALPHA)})
        credential = auth.authenticate(ALPHA.encode("utf-8"))
        self.assertEqual((credential.label, credential.state), ("alpha", "ok"))
        self.assertEqual(credential.scopes, frozenset({"audit", "reports.read"}))
        self.assertTrue(credential.allows("audit"))
        self.assertFalse(credential.allows("reports.write"))
        self.assertFalse(credential.allows("workspaces.read"))
        self.assertTrue(credential.allows(None), "a route the node does not serve needs no scope")

    def test_an_unknown_or_repeated_field_fails_closed(self):
        for line in ("alpha:%s nope=1\n" % ALPHA,
                     "alpha:%s scopes=audit scopes=metrics\n" % ALPHA,
                     "alpha:%s scopes=nope\n" % ALPHA,
                     "alpha:%s scopes=\n" % ALPHA,
                     "alpha:%s scopes\n" % ALPHA,
                     "alpha:%s extra-token-value\n" % ALPHA):
            with self.assertRaises(AdminAuthError, msg=line):
                AdminAuth({"AERION_ADMIN_TOKEN_FILE": token_file(self, line)})

    def test_the_node_keeps_a_digest_and_never_the_secret(self):
        auth = AdminAuth({"AERION_ADMIN_TOKEN": ALPHA})
        credential = auth.authenticate(ALPHA.encode("utf-8"))
        self.assertEqual(credential.label, "operator")
        self.assertIsNone(auth.authenticate(BRAVO.encode("utf-8")))
        # Nothing the object holds — no attribute, no entry — is the secret,
        # and the digest of the secret is what it holds instead.
        held = " ".join(repr(value) for value in vars(auth).values())
        self.assertNotIn(ALPHA, held)
        self.assertIn(credentials.digest(ALPHA), held)


class LockoutTests(unittest.TestCase):
    def auth(self, **environment):
        self.ticks = [0.0]
        return AdminAuth(dict({"AERION_ADMIN_TOKEN": ALPHA}, **environment), clock=lambda: self.ticks[0])

    def test_a_run_that_reaches_the_threshold_closes_the_console_for_the_cooldown(self):
        auth = self.auth(AERION_ADMIN_FAILURE_THRESHOLD="2", AERION_ADMIN_LOCKOUT_SECONDS="30")
        self.assertEqual(auth.locked_for(), 0)
        self.assertEqual(auth.record_failure(), (False, 1))
        self.assertEqual(auth.locked_for(), 0, "one failure short of the threshold changes nothing")
        self.assertEqual(auth.record_failure(), (True, 2))
        self.assertEqual(auth.locked_for(), 30)
        self.ticks[0] = 29.5
        self.assertEqual(auth.locked_for(), 1)
        self.ticks[0] = 30.0
        self.assertEqual(auth.locked_for(), 0)
        # The run is over: a new one can alert again, once.
        self.assertEqual(auth.record_failure(), (False, 1))
        self.assertEqual(auth.record_failure(), (True, 2))

    def test_without_a_cooldown_the_threshold_only_counts(self):
        auth = self.auth(AERION_ADMIN_FAILURE_THRESHOLD="2")
        self.assertEqual(auth.record_failure(), (False, 1))
        self.assertEqual(auth.record_failure(), (True, 2))
        self.assertEqual(auth.locked_for(), 0)
        self.assertIs(auth.snapshot()["thresholdReached"], True)
        self.assertEqual(auth.snapshot()["lockedSeconds"], 0)
        # The credential still works, exactly as it did before lockout existed.
        self.assertEqual(auth.authenticate(ALPHA.encode("utf-8")).state, "ok")
        self.assertEqual(auth.failure_run, 0)

    def test_a_successful_request_ends_the_run(self):
        auth = self.auth(AERION_ADMIN_FAILURE_THRESHOLD="3")
        auth.record_failure()
        auth.record_failure()
        self.assertEqual(auth.authenticate(ALPHA.encode("utf-8")).state, "ok")
        self.assertEqual((auth.failed_attempts, auth.failure_run), (2, 0))
        self.assertEqual(auth.record_failure(), (False, 1))

    def test_a_value_the_node_cannot_use_is_a_refusal(self):
        fields = (("AERION_ADMIN_LOCKOUT_SECONDS", "lockout_seconds"),
                  ("AERION_ADMIN_CREDENTIAL_TTL_DAYS", "credential_ttl_days"),
                  ("AERION_ADMIN_FAILURE_THRESHOLD", "failure_threshold"))
        for name, field in fields:
            for value in ("0", "-1", "1.5", "many"):
                with self.assertRaises(AdminAuthError, msg=(name, value)):
                    AdminAuth({"AERION_ADMIN_TOKEN": ALPHA, name: value})
            # A whole number is the number, and an unset variable is today's
            # behaviour: no lockout, no expiry, no threshold.
            self.assertEqual(getattr(AdminAuth({"AERION_ADMIN_TOKEN": ALPHA, name: " 2 "}), field), 2)
            self.assertIsNone(getattr(AdminAuth({"AERION_ADMIN_TOKEN": ALPHA}), field))


if __name__ == "__main__":
    unittest.main()
