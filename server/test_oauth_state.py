"""The pending sign-in state in the control database: what a row may hold, and what it may not.

The store is exercised the way a node uses it: one control database file, and
more than one connection to it. A second connection is what a second process
looks like to SQLite — its own page cache, its own locks — so a state that one
connection issues and another consumes is the multi-process property, and a
state that survives closing the first connection is the restart property.

Author: HugoXK. Python standard library only.
"""
import hashlib
import sqlite3
import tempfile
import threading
import unittest
from pathlib import Path

from github_auth import (MAX_PENDING_PER_CLIENT, STATE, STATE_TTL, GitHubError, challenge_for,
                         nonce_cookie_name)
from oauth_state import TABLE, DurableStateStore
from tenancy import Registry


def connection(path):
    db = sqlite3.connect(str(path), check_same_thread=False, isolation_level=None)
    db.row_factory = sqlite3.Row
    return db


def digest(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


class StoreCase(unittest.TestCase):
    """One control database file and a store whose clock the test moves."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / "workspace.db.control.db"
        self.db = connection(self.path)
        self.addCleanup(self.db.close)
        self.now = [1_700_000_000.0]
        self.store = self.open_store(self.db)

    def open_store(self, db, **kwargs):
        kwargs.setdefault("clock", lambda: self.now[0])
        return DurableStateStore(db, **kwargs)

    def bytes_on_disk(self):
        blob = b""
        for suffix in ("", "-wal"):
            candidate = Path(str(self.path) + suffix)
            if candidate.is_file():
                blob += candidate.read_bytes()
        return blob

    def rows(self, db=None):
        return (db or self.db).execute("SELECT * FROM %s" % TABLE).fetchall()


class SingleUseTests(StoreCase):
    def test_a_state_is_single_use_and_bound_to_its_nonce(self):
        state, record = self.store.issue(owner="203.0.113.7", intent="signin")
        self.assertTrue(STATE.match(state))
        self.assertIsNone(self.store.consume(state, "wrong-nonce-wrong-nonce"),
                          "another browser cannot finish the flow")
        self.assertEqual(self.store.pending(), 0, "a rejected attempt is destroyed, not left pending")
        state, record = self.store.issue(owner="203.0.113.7", intent="signin")
        consumed = self.store.consume(state, record["nonce"])
        self.assertEqual(consumed["intent"], "signin")
        self.assertEqual(consumed["verifier"], record["verifier"])
        self.assertEqual(consumed["owner"], "203.0.113.7")
        self.assertIsNone(self.store.consume(state, record["nonce"]), "a state is consumed exactly once")
        self.assertEqual(self.store.pending(), 0)

    def test_the_challenge_is_the_s256_of_the_verifier(self):
        _, record = self.store.issue(intent="signin")
        self.assertEqual(record["challenge"], challenge_for(record["verifier"]))
        self.assertRegex(record["verifier"], r"^[A-Za-z0-9_-]{43,128}$")
        self.assertRegex(record["challenge"], r"^[A-Za-z0-9_-]{43}$")
        self.assertNotEqual(record["nonce"], record["verifier"])

    def test_a_record_carries_the_fields_of_the_flow_and_no_nonce(self):
        state, record = self.store.issue(owner="203.0.113.7", intent="link", workspaceId="ws_1",
                                         memberId="mem_1", sessionId="ses_1")
        consumed = self.store.consume(state, record["nonce"])
        self.assertEqual({key: consumed[key] for key in ("intent", "workspaceId", "memberId", "sessionId")},
                         {"intent": "link", "workspaceId": "ws_1", "memberId": "mem_1", "sessionId": "ses_1"})
        self.assertNotIn("nonce", consumed, "the row never held the nonce")
        self.assertNotIn("challenge", consumed, "nothing needs the challenge after the authorize request")

    def test_an_unknown_or_malformed_state_changes_nothing(self):
        state, record = self.store.issue(owner="203.0.113.7", intent="signin")
        for unknown in ("unknown-state-value-000000", "", None, 7, {"state": state}):
            self.assertIsNone(self.store.consume(unknown, record["nonce"]), unknown)
            self.assertFalse(self.store.discard(unknown), unknown)
        self.assertEqual(self.store.pending(), 1, "a forged state leaves the real one pending")
        self.assertIsNotNone(self.store.consume(state, record["nonce"]))

    def test_discard_drops_a_pending_request_without_the_nonce(self):
        state, _ = self.store.issue(owner="203.0.113.7", intent="signin")
        self.assertTrue(self.store.discard(state))
        self.assertEqual(self.store.pending(), 0)
        self.assertFalse(self.store.discard(state), "a discarded state is gone")


class ProcessTests(StoreCase):
    def test_a_second_process_consumes_what_the_first_issued(self):
        state, record = self.store.issue(owner="203.0.113.7", intent="signin")
        other_db = connection(self.path)
        self.addCleanup(other_db.close)
        other = self.open_store(other_db)
        self.assertEqual(other.pending(), 1, "the row is in the database, not in one process")
        consumed = other.consume(state, record["nonce"])
        self.assertEqual(consumed["verifier"], record["verifier"])
        self.assertEqual(self.store.pending(), 0, "the first process sees the state was consumed")
        self.assertIsNone(self.store.consume(state, record["nonce"]), "a state is consumed exactly once")

    def test_a_state_still_completes_after_a_restart(self):
        state, record = self.store.issue(owner="203.0.113.7", intent="link", workspaceId="ws_1",
                                         memberId="mem_1", sessionId="ses_1")
        self.db.close()                      # the process that issued it stops
        self.db = connection(self.path)      # the next one starts on the same database
        self.addCleanup(self.db.close)
        restarted = self.open_store(self.db)
        consumed = restarted.consume(state, record["nonce"])
        self.assertEqual(consumed["intent"], "link")
        self.assertEqual(consumed["verifier"], record["verifier"],
                         "the verifier a second process needs is in the row")
        self.assertEqual(consumed["sessionId"], "ses_1")

    def test_two_processes_racing_for_one_state_cannot_both_win_it(self):
        state, record = self.store.issue(owner="203.0.113.7", intent="signin")
        stores = []
        for _ in range(2):
            db = connection(self.path)
            self.addCleanup(db.close)
            stores.append(self.open_store(db))
        gate = threading.Barrier(2)
        results = []

        def consume(store):
            gate.wait(15)
            results.append(store.consume(state, record["nonce"]))

        threads = [threading.Thread(target=consume, args=(store,)) for store in stores]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(15)
        self.assertEqual(len(results), 2)
        self.assertEqual(sum(1 for item in results if item is not None), 1,
                         "exactly one process consumed the state")
        self.assertEqual(self.store.pending(), 0)


class ExpiryTests(StoreCase):
    def test_an_expired_state_is_refused(self):
        state, record = self.store.issue(owner="203.0.113.7", intent="signin")
        self.now[0] += STATE_TTL - 1
        self.assertIsNotNone(self.store.consume(state, record["nonce"]), "still inside the TTL")
        state, record = self.store.issue(owner="203.0.113.7", intent="signin")
        self.now[0] += 2 * STATE_TTL + 1
        self.assertIsNone(self.store.consume(state, record["nonce"]))
        self.assertEqual(self.store.pending(), 0, "the refused row is gone")

    def test_expired_rows_are_cleaned_by_the_next_issue(self):
        for _ in range(3):
            self.store.issue(owner="203.0.113.7", intent="signin")
        self.assertEqual(self.store.pending(), 3)
        self.now[0] += STATE_TTL + 1
        self.assertEqual(self.store.sweep(), 3)
        self.assertEqual(self.store.pending(), 0)
        self.store.issue(owner="203.0.113.7", intent="signin")
        self.assertEqual(len(self.rows()), 1)

    def test_a_row_carries_its_own_deadline(self):
        state, record = self.store.issue(owner="203.0.113.7", intent="signin")
        row = self.rows()[0]
        self.assertEqual(row["expires"], row["issued"] + STATE_TTL)
        # A process configured with a longer TTL still refuses the row the
        # issuing process said had expired.
        self.now[0] += STATE_TTL + 1
        other_db = connection(self.path)
        self.addCleanup(other_db.close)
        other = self.open_store(other_db, ttl=STATE_TTL * 10)
        self.assertIsNone(other.consume(state, record["nonce"]))


class BoundTests(StoreCase):
    def test_a_client_can_hold_only_a_few_pending_states(self):
        store = self.open_store(self.db, capacity=8, owner_capacity=2)
        store.issue(owner="203.0.113.7", intent="signin")
        store.issue(owner="203.0.113.7", intent="signin")
        with self.assertRaises(GitHubError) as error:
            store.issue(owner="203.0.113.7", intent="signin")
        self.assertEqual(error.exception.code, "too_many_pending")
        self.assertEqual(error.exception.status, 429)
        self.assertEqual(store.pending(), 2, "a refused attempt stores nothing")
        store.issue(owner="198.51.100.4", intent="signin")
        self.assertEqual(store.pending(), 3, "another client has its own allowance")
        self.assertEqual(MAX_PENDING_PER_CLIENT, 8, "the default allowance is the one the node uses")

    def test_the_oldest_state_loses_its_place_at_capacity(self):
        store = self.open_store(self.db, capacity=2)
        first, first_record = store.issue(owner="a", intent="signin")
        second, second_record = store.issue(owner="b", intent="signin")
        third, third_record = store.issue(owner="c", intent="signin")
        self.assertEqual(store.pending(), 2)
        self.assertIsNone(store.consume(first, first_record["nonce"]))
        self.assertIsNotNone(store.consume(second, second_record["nonce"]))
        self.assertIsNotNone(store.consume(third, third_record["nonce"]))
        self.assertEqual(store.pending(), 0)

    def test_a_refused_attempt_does_not_undo_the_sweep(self):
        store = self.open_store(self.db, capacity=8, owner_capacity=1)
        store.issue(owner="203.0.113.7", intent="signin")
        self.now[0] += 100
        live, live_record = store.issue(owner="198.51.100.4", intent="signin")
        self.now[0] += STATE_TTL - 100 + 1        # the first row has expired and the second has not
        with self.assertRaises(GitHubError):
            store.issue(owner="198.51.100.4", intent="signin")
        self.assertEqual(store.pending(), 1, "the expired row went and the refusal stored nothing")
        self.assertIsNotNone(store.consume(live, live_record["nonce"]))


class StorageTests(StoreCase):
    def test_the_database_holds_the_two_digests_and_the_verifier_only(self):
        state, record = self.store.issue(owner="203.0.113.7", intent="link", workspaceId="ws_1",
                                         memberId="mem_1", sessionId="ses_1")
        stored = self.bytes_on_disk()
        for value in (state, record["nonce"], nonce_cookie_name(state)):
            self.assertNotIn(value.encode("ascii"), stored, value)
        self.assertIn(digest(state).encode("ascii"), stored, "the row is keyed by the digest of the state")
        self.assertIn(digest(record["nonce"]).encode("ascii"), stored, "the nonce is stored as a digest")
        self.assertIn(record["verifier"].encode("ascii"), stored,
                      "the verifier is what the code exchange needs, and it is in the row")
        row = self.rows()[0]
        self.assertEqual(set(row.keys()),
                         {"state_hash", "owner", "nonce_hash", "verifier", "issued", "expires", "fields"})
        self.assertEqual(row["fields"], '{"intent": "link", "memberId": "mem_1", "sessionId": "ses_1", '
                                        '"workspaceId": "ws_1"}')

    def test_the_table_is_added_to_a_control_database_that_predates_it(self):
        self.db.close()
        self.path.unlink()
        registry = Registry(self.path)
        self.addCleanup(registry.close_all)
        before = {row["name"] for row in registry.db.execute(
            "SELECT name FROM sqlite_master WHERE type='table'")}
        self.assertNotIn(TABLE, before)
        audit_rows = registry.db.execute("SELECT COUNT(*) FROM audit").fetchone()[0]
        store = DurableStateStore(registry.db, registry.lock)
        after = {row["name"] for row in registry.db.execute(
            "SELECT name FROM sqlite_master WHERE type='table'")}
        self.assertEqual(after - before, {TABLE}, "one table is added and nothing else changes")
        self.assertEqual(registry.db.execute("SELECT COUNT(*) FROM audit").fetchone()[0], audit_rows,
                         "a pending sign-in writes no audit row")
        state, record = store.issue(owner="203.0.113.7", intent="signin")
        self.assertEqual(store.consume(state, record["nonce"])["intent"], "signin")
        # A second process opens the same control database and finds the table.
        other = Registry(self.path)
        self.addCleanup(other.close_all)
        self.assertEqual(DurableStateStore(other.db, other.lock).pending(), 0)


if __name__ == "__main__":
    unittest.main()
