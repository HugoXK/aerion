"""HTTP and unit tests for the operator-only acceptance report (#137).

A real node runs on loopback with an operator token, so the status codes and
headers are the ones an operator's client meets. Every assertion is about
metadata: who may read the report, and that the report carries aggregates
alone.

Author: HugoXK. Python standard library only.
"""
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import acceptance_report as report
import metrics as vocabulary
import service
from service import Workspace
from test_github_routes import Node
from test_hosted_ops import ADMIN, OperatorNode

ROUTE = "/api/admin/metrics/acceptance"
METRIC_KEYS = sorted(name for name, _ in report.METRIC_NAMES)


class AcceptanceAdapterTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.dir = Path(self.temp.name)

    def workspace(self, name="workspace.db", **kwargs):
        workspace = Workspace(str(self.dir / name), **kwargs)
        self.addCleanup(workspace.db.close)
        return workspace

    def test_a_new_local_node_reports_unmeasured_facts_and_never_zero(self):
        self.workspace(first_creation=True)
        body = report.build_report(str(self.dir / "workspace.db"), reports=self.dir)
        self.assertEqual(body["workspaces"], {"read": 1, "unreadable": 0})
        self.assertEqual(sorted(body["metrics"]), METRIC_KEYS)
        for name, figure in body["metrics"].items():
            node = figure["externalProviderCost"] if name == "externalProviderCost" else figure
            self.assertEqual(node["status"], "unmeasured", name)
            self.assertIsNone(node["value"], name)
            self.assertTrue(node["reason"], name)

    def test_a_database_that_cannot_be_read_is_reported_and_never_skipped(self):
        (self.dir / "broken.db").write_bytes(b"not a database")
        body = report.build_report(str(self.dir / "broken.db"), reports=self.dir)
        self.assertEqual(body["workspaces"], {"read": 0, "unreadable": 1})
        self.assertEqual(body["metrics"]["onboardingActivation"]["reason"], "a workspace database could not be read")
        cost = body["metrics"]["externalProviderCost"]["externalProviderCost"]
        self.assertEqual((cost["status"], cost["value"]), ("unknown", None))

    def test_the_reports_are_read_from_the_metrics_folder_and_a_missing_one_is_unmeasured(self):
        self.workspace(first_creation=True)
        folder = self.dir / "metrics"
        folder.mkdir()
        body = report.build_report(str(self.dir / "workspace.db"), reports=folder)
        self.assertIn("the verification report is missing", body["metrics"]["verificationPrecision"]["reason"])
        self.assertIn("the performance report is missing", body["metrics"]["firstVisitAndMobile"]["reason"])
        (folder / "perf-report.json").write_text(json.dumps({
            "format": "aerion-perf-report-v1",
            "firstVisit": {"gzipBytes": 204800, "rawBytes": 600000, "files": 12, "budgetBytes": 204800}}))
        body = report.build_report(str(self.dir / "workspace.db"), reports=folder)
        first = body["metrics"]["firstVisitAndMobile"]
        self.assertEqual((first["status"], first["value"]), ("measured", 204800))
        self.assertEqual(first["mobile"]["status"], "unmeasured")

    def test_the_command_line_form_prints_the_same_report(self):
        with tempfile.TemporaryDirectory() as root:
            path = str(Path(root) / "workspace.db")
            workspace = Workspace(path, first_creation=True)
            workspace.db.close()
            with mock.patch("sys.stdout", new_callable=__import__("io").StringIO) as out:
                self.assertEqual(report.main(["--db", path]), 0)
            lines = out.getvalue().splitlines()
            self.assertEqual(len(lines), 1 + len(report.METRIC_NAMES))
            self.assertTrue(lines[1].startswith("onboardingActivation: unmeasured — "), lines[1])
            with mock.patch("sys.stdout", new_callable=__import__("io").StringIO) as out:
                self.assertEqual(report.main(["--db", path, "--json"]), 0)
            self.assertEqual(sorted(json.loads(out.getvalue())), ["generatedAt", "metrics", "workspaces"])

    def test_the_report_names_no_workspace_traveller_path_or_price(self):
        workspace = self.workspace(first_creation=True)
        workspace.db.execute("INSERT INTO billing_provider_usage(id,at,month,workspace,traveller,run_id,task_key,"
                             "provider,tool,units,price_lookup,outcome,cost_status,cost_minor,currency,reason)"
                             "VALUES(1,'2026-01-01T00:00:00Z','2026-01','local','traveller-secret','run-secret',"
                             "'task-secret','provider-x','tool-x',3,'price-secret','called','known',150,'USD','')")
        text = json.dumps(report.build_report(str(self.dir / "workspace.db"), reports=self.dir))
        for secret in (str(self.dir), "traveller-secret", "run-secret", "task-secret", "price-secret", "150"):
            self.assertNotIn(secret, text)
        cost = report.build_report(str(self.dir / "workspace.db"), reports=self.dir)["metrics"]["externalProviderCost"]
        # A call that matches no workflow task is kept in its own bucket, never dropped.
        self.assertEqual(cost["buckets"]["unattributedCalls"]["calls"], 1)
        self.assertEqual(cost["externalProviderCost"]["calls"], 0)


class AcceptanceRouteTests(OperatorNode):
    def test_the_route_answers_the_operator_token_and_nothing_else(self):
        owner, workspace_id = self.owner()
        for headers in ({}, {"Authorization": "Bearer " + owner}, {"Cookie": "aerion_session=" + owner}):
            refused = self.node.call("GET", ROUTE, headers=headers)
            self.assertEqual(refused.status, 401, headers)
            self.assertEqual(refused.json()["code"], "admin_unauthorized")
            self.assertEqual(refused.header("cache-control"), "no-store")
        self.assertEqual(self.node.call("GET", ROUTE, headers={"Authorization": "Bearer " + ADMIN,
                                                               "Sec-Fetch-Site": "cross-site"}).status, 403)
        self.assertEqual(self.admin("POST", ROUTE, body={}).status, 404)
        self.assertEqual(self.admin("GET", "/api/admin/metrics/acceptances").status, 404)
        answered = self.admin("GET", ROUTE)
        self.assertEqual(answered.status, 200, answered.raw)
        self.assertEqual(answered.header("cache-control"), "no-store")
        self.assertEqual(answered.header("content-type"), "application/json")
        body = answered.json()
        self.assertEqual(sorted(body), ["generatedAt", "metrics", "workspaces"])
        self.assertEqual(sorted(body["metrics"]), METRIC_KEYS)
        # The owner's workspace id, email and name never reach the report.
        for secret in (workspace_id, "owner@example.com", "主档案"):
            self.assertNotIn(secret, answered.raw.decode("utf-8", "replace"))

    def test_a_node_without_the_token_has_no_acceptance_route(self):
        node = Node(self, environment={})
        refused = node.call("GET", ROUTE, headers={"Authorization": "Bearer " + ADMIN})
        self.assertEqual(refused.status, 404)
        self.assertEqual(refused.json()["error"], "Not found")

    def test_a_report_that_cannot_be_built_fails_closed(self):
        with mock.patch.object(report, "build_report", side_effect=sqlite3.Error("locked")):
            answered = self.admin("GET", ROUTE)
        self.assertGreaterEqual(answered.status, 500)
        self.assertEqual(answered.header("cache-control"), "no-store")

    def test_the_route_is_named_in_the_vocabulary_under_admin_metrics(self):
        self.assertEqual(vocabulary.route_label(ROUTE), ROUTE)
        self.assertIn(ROUTE, vocabulary.ROUTE_LABELS)


if __name__ == "__main__":
    unittest.main()
