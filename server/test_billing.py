import json
import stat
import tempfile
import unittest
from pathlib import Path

from billing import BillingError, BillingProvider, INVOICE_FORMAT
from service import Workspace

PAST = "2026-01-15T08:00:00+00:00"
CLOSED_CLOCK = lambda: "2026-02-10T09:00:00+00:00"


def insert_research(ws, ident, created, title="Past brief"):
    ws.db.execute(
        "INSERT INTO research(id,title,status,request,created,updated) VALUES(?,?,?,?,?,?)",
        (ident, title, "ready", "{}", created, created))


class FakeProvider(BillingProvider):
    """A provider adapter used only to exercise the neutral subscription path."""

    id = "fake"

    def status(self):
        return {"id": self.id, "status": "connected", "checkout": True,
                "webhook": True, "note": "test adapter"}

    def change_plan(self, subscription, plan):
        return {"plan": plan, "status": "active", "seats": 1,
                "periodEnd": "2027-01-01T00:00:00+00:00",
                "customer": "cus_test", "subscription": "sub_test"}


class BillingPlanTests(unittest.TestCase):
    def test_cloud_catalogue_starts_on_free_and_has_no_price(self):
        with tempfile.TemporaryDirectory() as directory:
            ws = Workspace(str(Path(directory) / "billing.db"), cloud=True)
            try:
                status = ws.billing.status()
                self.assertEqual(status["deployment"], "cloud")
                self.assertEqual(status["plan"], "free")
                self.assertEqual(status["subscription"]["plan"], "free")
                self.assertEqual(status["subscription"]["status"], "active")
                self.assertEqual(status["subscription"]["seats"], 1)
                self.assertEqual(status["provider"]["status"], "not_connected")
                plans = {plan["id"]: plan for plan in status["plans"]}
                self.assertEqual(set(plans), {"free", "pro", "crew", "supporter"})
                self.assertTrue(plans["free"]["current"])
                self.assertTrue(plans["free"]["available"])
                self.assertFalse(plans["pro"]["available"])
                self.assertEqual(plans["pro"]["unavailableReason"], "payment_provider_unavailable")
                self.assertEqual(plans["free"]["researchBriefsPerMonth"], 10)
                self.assertIsNone(plans["pro"]["researchBriefsPerMonth"])
                for plan in plans.values():
                    self.assertIsNone(plan["price"]["amount"])
                    self.assertNotIn("priceMinor", plan)
                self.assertEqual(status["usage"]["planLimit"], 10)
                self.assertEqual(status["usage"]["limitSource"], "plan")
                self.assertFalse(status["charged"])
            finally:
                ws.close()

    def test_self_hosted_node_is_not_a_cloud_tenant(self):
        with tempfile.TemporaryDirectory() as directory:
            ws = Workspace(str(Path(directory) / "local.db"))
            try:
                status = ws.billing.status()
                self.assertEqual(status["deployment"], "self-hosted")
                self.assertEqual(status["plan"], "self_hosted")
                self.assertEqual([plan["id"] for plan in status["plans"]], ["self_hosted"])
                self.assertIsNone(status["usage"]["planLimit"])
                self.assertIsNone(status["usage"]["limit"])
                self.assertEqual(status["usage"]["limitSource"], "none")
                with self.assertRaises(BillingError) as error:
                    ws.billing.change_plan("pro")
                self.assertEqual(error.exception.code, "cloud_billing_unavailable")
            finally:
                ws.close()

    def test_paid_plan_requires_a_provider_and_free_is_a_downgrade(self):
        with tempfile.TemporaryDirectory() as directory:
            ws = Workspace(str(Path(directory) / "cloud.db"), cloud=True)
            try:
                with self.assertRaises(BillingError) as error:
                    ws.billing.change_plan("pro")
                self.assertEqual(error.exception.status, 409)
                self.assertEqual(error.exception.code, "payment_provider_unavailable")
                self.assertEqual(ws.billing.subscription()["plan"], "free")
                with self.assertRaises(BillingError):
                    ws.billing.change_plan("enterprise")
            finally:
                ws.close()

    def test_provider_neutral_adapter_can_activate_and_cancel(self):
        with tempfile.TemporaryDirectory() as directory:
            ws = Workspace(str(Path(directory) / "cloud.db"), cloud=True)
            try:
                ws.billing.provider = FakeProvider()
                activated = ws.billing.change_plan("pro")
                self.assertEqual(activated["plan"], "pro")
                self.assertEqual(activated["provider"], "fake")
                self.assertTrue(activated["linked"])
                self.assertIsNone(ws.billing.usage()["planLimit"])
                plans = {plan["id"]: plan for plan in ws.billing.status()["plans"]}
                self.assertTrue(plans["pro"]["available"])
                self.assertTrue(plans["pro"]["current"])
                self.assertTrue(plans["free"]["available"])
                cancelled = ws.billing.cancel()
                self.assertEqual(cancelled["plan"], "free")
                self.assertEqual(ws.billing.usage()["planLimit"], 10)
            finally:
                ws.close()


class BillingUsageTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.ws = Workspace(str(Path(self.temp.name) / "usage.db"), cloud=True)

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

    def test_free_plan_quota_blocks_only_new_briefs(self):
        for index in range(10):
            job = self.ws.enqueue({"title": "Brief %d" % index, "origins": ["PVG"],
                                   "maxKm": 2000})
            self.assertEqual(job["status"], "queued")
        self.assertTrue(self.ws.billing.usage()["exhausted"])
        with self.assertRaises(BillingError) as error:
            self.ws.enqueue({"title": "Blocked", "origins": ["PVG"], "maxKm": 2000})
        self.assertEqual(error.exception.status, 409)
        self.assertEqual(error.exception.code, "plan_quota_exhausted")
        self.assertEqual(self.ws.billing.usage()["remaining"], 0)

    def test_replaying_the_last_allowed_confirmation_costs_no_second_brief(self):
        import uuid
        self.ws.billing.set_budget(1)
        brief = {"title": "First", "origins": ["PVG"], "submissionId": str(uuid.uuid4())}
        first = self.ws.enqueue(brief)
        self.assertEqual(self.ws.enqueue(brief), first)
        self.assertEqual(self.ws.billing.usage()["researchBriefs"], 1)
        with self.assertRaises(BillingError):
            self.ws.enqueue({**brief, "submissionId": str(uuid.uuid4())})
        self.assertFalse(self.ws.db.in_transaction)

    def test_owner_budget_can_be_narrower_than_the_plan_quota(self):
        self.ws.billing.set_budget(2)
        self.ws.enqueue({"title": "First", "origins": ["PVG"], "maxKm": 2000})
        self.ws.enqueue({"title": "Second", "origins": ["PVG"], "maxKm": 2000})
        with self.assertRaises(BillingError) as error:
            self.ws.enqueue({"title": "Third", "origins": ["PVG"], "maxKm": 2000})
        self.assertEqual(error.exception.code, "research_budget_exhausted")
        self.assertEqual(self.ws.billing.usage()["limitSource"], "budget")
        self.ws.billing.set_budget(None)
        self.ws.enqueue({"title": "Fourth", "origins": ["PVG"], "maxKm": 2000})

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


class BillingInvoiceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.ws = Workspace(str(Path(self.temp.name) / "invoice.db"), cloud=True)
        insert_research(self.ws, "r1", PAST)
        insert_research(self.ws, "r2", PAST)
        self.ws.db.execute("INSERT INTO billing_usage(kind,at,meta) VALUES('model.draft',?, '{}')", (PAST,))
        self.ws.billing.clock = CLOSED_CLOCK

    def tearDown(self):
        self.ws.close()
        self.temp.cleanup()

    def test_a_closed_invoice_is_immutable_and_unpriced(self):
        body = self.ws.billing.issue("2026-01")
        self.assertEqual(body["format"], INVOICE_FORMAT)
        self.assertEqual(body["state"], "closed")
        self.assertEqual(body["plan"], "free")
        self.assertEqual(body["subscription"]["plan"], "free")
        self.assertEqual(body["subscription"]["periodStart"], "2026-01-01T00:00:00+00:00")
        self.assertEqual(body["subscription"]["periodEnd"], "2026-02-01T00:00:00+00:00")
        self.assertEqual(body["charge"], "none")
        self.assertEqual(body["pricing"], "unpublished")
        self.assertEqual(body["collection"], "not_collected")
        self.assertIsNone(body["amountMinor"])
        self.assertEqual(body["usage"]["researchBriefs"], 2)
        self.assertEqual(body["usage"]["modelDrafts"], 1)
        lines = {line["kind"]: line for line in body["lineItems"]}
        self.assertEqual(lines["plan.base"]["quantity"], 1)
        self.assertEqual(lines["research.briefs"]["quantity"], 2)
        self.assertEqual(lines["model.drafts"]["quantity"], 1)
        self.assertIsNone(lines["research.briefs"]["amountMinor"])
        self.assertEqual(body["totals"]["researchBriefs"], 2)
        self.assertEqual(len(body["contentHash"]), 64)
        self.assertEqual(self.ws.billing.issue("2026-01"), body)
        self.assertEqual(len(self.ws.billing.statements()), 1)

    def test_current_month_is_marked_open(self):
        body = self.ws.billing.issue("2026-02")
        self.assertEqual(body["state"], "open")
        self.assertIn("临时", body["note"])

    def test_open_invoice_reports_later_usage_without_rewriting(self):
        self.ws.billing.issue("2026-02")
        insert_research(self.ws, "late-open", "2026-02-20T00:00:00+00:00")
        result = self.ws.billing.reconcile("2026-02")
        self.assertTrue(result["ok"])
        self.assertEqual(result["pending"]["researchBriefs"], 1)
        self.assertEqual(self.ws.billing.statement("2026-02")["usage"]["researchBriefs"], 0)

    def test_closed_invoice_fails_reconciliation_when_usage_arrives_late(self):
        self.ws.billing.issue("2026-01")
        insert_research(self.ws, "late-closed", "2026-01-30T00:00:00+00:00")
        result = self.ws.billing.reconcile("2026-01")
        self.assertFalse(result["ok"])
        self.assertTrue(any("changed" in issue for issue in result["issues"]))

    def test_reconciliation_passes_and_detects_a_tampered_invoice(self):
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
        line = next(item for item in body["lineItems"] if item["kind"] == "research.briefs")
        line["quantity"] = 9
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
        self.ws = Workspace(str(self.path), cloud=True)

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
        other = Workspace(str(Path(self.temp.name) / "other.db"), cloud=True)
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
        ws = Workspace(":memory:", cloud=True)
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
