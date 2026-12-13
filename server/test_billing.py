import json
import stat
import tempfile
import unittest
from pathlib import Path

from billing import BillingError
from service import Workspace

PAST = "2026-01-15T08:00:00+00:00"
CLOSED_CLOCK = lambda: "2026-02-10T09:00:00+00:00"


def insert_research(ws, ident, created, title="Past brief"):
    ws.db.execute(
        "INSERT INTO research(id,title,status,request,created,updated) VALUES(?,?,?,?,?,?)",
        (ident, title, "ready", "{}", created, created))


class BillingPlanTests(unittest.TestCase):
    def test_catalogue_is_a_read_only_preview(self):
        with tempfile.TemporaryDirectory() as directory:
            ws = Workspace(str(Path(directory) / "billing.db"))
            try:
                status = ws.billing.status()
                self.assertEqual(status["plan"], "local")
                self.assertFalse(status["charged"])
                plans = {plan["id"]: plan for plan in status["plans"]}
                self.assertEqual(set(plans), {"local", "free", "pro", "crew", "supporter"})
                self.assertTrue(plans["local"]["available"])
                self.assertIsNone(plans["local"]["researchBriefsPerMonth"])
                self.assertTrue(all(not plan["available"] for key, plan in plans.items()
                                    if key != "local"))
                self.assertEqual(plans["free"]["researchBriefsPerMonth"], 10)
                self.assertIsNone(plans["pro"]["researchBriefsPerMonth"])
                for plan in plans.values():
                    self.assertIsNone(plan["price"]["amount"])
                    self.assertNotIn("priceMinor", plan)
            finally:
                ws.close()


class BillingUsageTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.ws = Workspace(str(Path(self.temp.name) / "usage.db"))

    def tearDown(self):
        self.ws.close()
        self.temp.cleanup()

    def test_usage_counts_briefs_and_model_drafts_by_month(self):
        insert_research(self.ws, "r1", PAST)
        insert_research(self.ws, "r2", "2026-01-20T00:00:00+00:00")
        insert_research(self.ws, "r3", "2026-02-01T00:00:00+00:00")
        self.ws.db.execute("INSERT INTO billing_usage(kind,at,meta) VALUES('model.draft',?, '{}')", (PAST,))
        self.ws.db.execute("INSERT INTO billing_usage(kind,at,meta) VALUES('model.draft',?, '{}')",
                           ("2026-02-02T00:00:00+00:00",))
        january = self.ws.billing.usage("2026-01")
        self.assertEqual(january["researchBriefs"], 2)
        self.assertEqual(january["modelDrafts"], 1)
        february = self.ws.billing.usage("2026-02")
        self.assertEqual(february["researchBriefs"], 1)
        self.assertEqual(february["modelDrafts"], 1)
        with self.assertRaises(BillingError):
            self.ws.billing.usage("2026-13")
        with self.assertRaises(BillingError):
            self.ws.billing.usage("January")

    def test_budget_is_off_by_default_and_blocks_only_new_briefs(self):
        self.assertIsNone(self.ws.billing.budget())
        self.assertFalse(self.ws.billing.usage()["exhausted"])
        self.ws.billing.set_budget(1)
        first = self.ws.enqueue({"title": "First", "origins": ["PVG"], "maxKm": 2000})
        self.assertEqual(first["status"], "queued")
        with self.assertRaises(BillingError) as error:
            self.ws.enqueue({"title": "Second", "origins": ["PVG"], "maxKm": 2000})
        self.assertEqual(error.exception.status, 409)
        self.assertEqual(error.exception.code, "research_budget_exhausted")
        self.assertTrue(self.ws.billing.usage()["exhausted"])
        self.assertEqual(self.ws.billing.usage()["remaining"], 0)
        self.ws.billing.set_budget(None)
        self.ws.enqueue({"title": "Third", "origins": ["PVG"], "maxKm": 2000})

    def test_zero_budget_blocks_immediately_and_invalid_values_are_refused(self):
        self.ws.billing.set_budget(0)
        with self.assertRaises(BillingError):
            self.ws.enqueue({"title": "Blocked", "origins": ["PVG"], "maxKm": 2000})
        for value in (-1, 10001, 1.5, True, "3"):
            with self.assertRaises(BillingError):
                self.ws.billing.set_budget(value)

    def test_model_drafts_are_metered_only_when_the_model_fills_the_draft(self):
        class Stub:
            enabled = True

            def __init__(self):
                self.keys = []

            def status(self):
                return {"enabled": True, "configured": True, "reason": None}

            def draft(self, body, key=None):
                self.keys.append(key)
                return {"fields": {"category": "route", "origins": ["PVG"],
                                   "maxKm": 2000, "text": "Stub draft",
                                   "unknowns": [], "confidence": 0.5},
                        "unknowns": [], "model": "stub", "endpoint": "127.0.0.1:1"}

        stub = Stub()
        result = self.ws.draft({"title": "Stub", "origins": ["PVG"], "maxKm": 2000}, stub)
        self.assertEqual(result["source"], "model")
        self.assertEqual(self.ws.billing.usage()["modelDrafts"], 1)
        self.ws.draft({"title": "Stub", "origins": ["PVG"], "maxKm": 2000}, stub)
        self.assertEqual(self.ws.billing.usage()["modelDrafts"], 2)

        self.ws.billing.set_model_key("local-key-0123456789")
        self.ws.draft({"title": "Stub", "origins": ["PVG"], "maxKm": 2000}, stub)
        self.assertEqual(stub.keys[-1], "local-key-0123456789")

    def test_a_rejected_model_draft_does_not_count_as_usage(self):
        class Broken:
            enabled = True

            def status(self):
                return {"enabled": True, "configured": True, "reason": None}

            def draft(self, body, key=None):
                return {"fields": {"cabin": "X", "unknowns": [], "confidence": 0.1},
                        "unknowns": [], "model": "broken", "endpoint": "127.0.0.1:1"}

        result = self.ws.draft({"title": "Broken", "origins": ["PVG"], "maxKm": 2000}, Broken())
        self.assertEqual(result["source"], "deterministic")
        self.assertEqual(self.ws.billing.usage()["modelDrafts"], 0)


class BillingStatementTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.ws = Workspace(str(Path(self.temp.name) / "statement.db"))
        insert_research(self.ws, "r1", PAST)
        insert_research(self.ws, "r2", PAST)
        self.ws.db.execute("INSERT INTO billing_usage(kind,at,meta) VALUES('model.draft',?, '{}')", (PAST,))
        self.ws.billing.clock = CLOSED_CLOCK

    def tearDown(self):
        self.ws.close()
        self.temp.cleanup()

    def test_a_closed_statement_is_immutable_and_uncharged(self):
        body = self.ws.billing.issue("2026-01")
        self.assertEqual(body["format"], "aerion-statement-v1")
        self.assertEqual(body["state"], "closed")
        self.assertEqual(body["charge"], "none")
        self.assertIsNone(body["amountMinor"])
        self.assertEqual(body["usage"], {"researchBriefs": 2, "modelDrafts": 1})
        lines = {line["kind"]: line for line in body["lineItems"]}
        self.assertEqual(lines["research.briefs"]["quantity"], 2)
        self.assertEqual(lines["model.drafts"]["quantity"], 1)
        self.assertIsNone(lines["research.briefs"]["amountMinor"])
        self.assertEqual(len(body["contentHash"]), 64)
        self.assertEqual(self.ws.billing.issue("2026-01"), body)
        self.assertEqual(len(self.ws.billing.statements()), 1)

    def test_current_month_is_marked_open(self):
        body = self.ws.billing.issue("2026-02")
        self.assertEqual(body["state"], "open")
        self.assertIn("临时", body["note"])

    def test_open_statement_reports_later_usage_without_rewriting(self):
        self.ws.billing.issue("2026-02")
        insert_research(self.ws, "late-open", "2026-02-20T00:00:00+00:00")
        result = self.ws.billing.reconcile("2026-02")
        self.assertTrue(result["ok"])
        self.assertEqual(result["pending"]["researchBriefs"], 1)
        self.assertEqual(self.ws.billing.statement("2026-02")["usage"]["researchBriefs"], 0)

    def test_closed_statement_fails_reconciliation_when_usage_arrives_late(self):
        self.ws.billing.issue("2026-01")
        insert_research(self.ws, "late-closed", "2026-01-30T00:00:00+00:00")
        result = self.ws.billing.reconcile("2026-01")
        self.assertFalse(result["ok"])
        self.assertTrue(any("changed" in issue for issue in result["issues"]))

    def test_reconciliation_passes_and_detects_a_tampered_statement(self):
        body = self.ws.billing.issue("2026-01")
        self.assertTrue(self.ws.billing.reconcile("2026-01")["ok"])
        tampered = dict(body, charge="usd")
        self.ws.db.execute("UPDATE billing_statements SET body=? WHERE month='2026-01'",
                           (json.dumps(tampered),))
        result = self.ws.billing.reconcile("2026-01")
        self.assertFalse(result["ok"])
        self.assertTrue(any("hash" in issue for issue in result["issues"]))

    def test_reconciliation_detects_a_quantity_edit_even_with_a_fresh_hash(self):
        from billing import _digest
        body = self.ws.billing.issue("2026-01")
        body["lineItems"][0]["quantity"] = 9
        body["totals"]["researchBriefs"] = 9
        body["contentHash"] = _digest(body)
        self.ws.db.execute("UPDATE billing_statements SET body=? WHERE month='2026-01'",
                           (json.dumps(body),))
        result = self.ws.billing.reconcile("2026-01")
        self.assertFalse(result["ok"])
        self.assertTrue(any("quantity" in issue for issue in result["issues"]))

    def test_missing_and_invalid_months_are_typed_errors(self):
        with self.assertRaises(BillingError) as missing:
            self.ws.billing.statement("2026-03")
        self.assertEqual(missing.exception.status, 404)
        with self.assertRaises(BillingError):
            self.ws.billing.issue("2026-3")
        with self.assertRaises(BillingError):
            self.ws.billing.issue(str(int(CLOSED_CLOCK()[:4]) + 1) + "-01")


class BillingKeyTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.path = Path(self.temp.name) / "key.db"
        self.ws = Workspace(str(self.path))

    def tearDown(self):
        self.ws.close()
        self.temp.cleanup()

    def test_key_is_stored_in_a_private_file_and_never_returned(self):
        self.assertFalse(self.ws.billing.key_status()["configured"])
        status = self.ws.billing.set_model_key("local-key-0123456789")
        self.assertTrue(status["configured"])
        self.assertEqual(status["storage"], "local-file")
        self.assertTrue(status["fingerprint"].startswith("sha256:"))
        self.assertNotIn("local-key", json.dumps(status))
        key_file = Path(self.temp.name) / "key.model.key"
        self.assertTrue(key_file.is_file())
        self.assertEqual(stat.S_IMODE(key_file.stat().st_mode), 0o600)
        self.assertEqual(self.ws.billing.model_key(), "local-key-0123456789")

    def test_two_workspaces_in_one_directory_do_not_share_a_key(self):
        other = Workspace(str(Path(self.temp.name) / "other.db"))
        try:
            self.ws.billing.set_model_key("local-key-0123456789")
            self.assertTrue(self.ws.billing.key_status()["configured"])
            self.assertFalse(other.billing.key_status()["configured"])
            self.assertIsNone(other.billing.model_key())
            other.billing.set_model_key("other-key-0123456789")
            self.assertNotEqual(self.ws.billing.key_status()["fingerprint"],
                                other.billing.key_status()["fingerprint"])
        finally:
            other.close()

    def test_rotation_changes_the_fingerprint_and_revocation_removes_the_key(self):
        first = self.ws.billing.set_model_key("first-key-0123456789")
        second = self.ws.billing.set_model_key("second-key-0123456789")
        self.assertNotEqual(first["fingerprint"], second["fingerprint"])
        self.assertEqual(self.ws.billing.model_key(), "second-key-0123456789")
        revoked = self.ws.billing.revoke_model_key()
        self.assertFalse(revoked["configured"])
        self.assertIsNone(self.ws.billing.model_key())

    def test_invalid_keys_are_refused(self):
        for value in ("", "short", "with space 0123456789", "line\nbreak-0123456789", "x" * 257, 42, None):
            with self.assertRaises(BillingError):
                self.ws.billing.set_model_key(value)

    def test_in_memory_workspace_cannot_store_a_key(self):
        ws = Workspace(":memory:")
        try:
            with self.assertRaises(BillingError) as error:
                ws.billing.set_model_key("local-key-0123456789")
            self.assertEqual(error.exception.code, "key_storage_unavailable")
        finally:
            ws.close()

    def test_backup_does_not_include_usage_or_the_model_key(self):
        self.ws.billing.set_model_key("local-key-0123456789")
        archive = self.ws.backup()
        serialized = json.dumps(archive)
        self.assertNotIn("local-key", serialized)
        self.assertNotIn("billing", serialized)


if __name__ == "__main__":
    unittest.main()
