import json
import tempfile
import unittest
from pathlib import Path

import route_eval


class RouteEvalTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.document = route_eval.load_cases()
        with tempfile.TemporaryDirectory(prefix="aerion-route-eval-test-") as directory:
            cls.records, cls.eval_set, cls.failures = route_eval.execute(cls.document, directory)
        cls.summary = route_eval.summarize(cls.records, cls.eval_set)

    def test_cases_are_pinned_and_cover_every_level(self):
        self.assertEqual(self.document["format"], "aerion-route-eval-v1")
        case_ids = [case["id"] for case in self.document["cases"]]
        self.assertEqual(case_ids, ["RT-%02d" % index for index in range(1, 14)])
        self.assertEqual({record["level"] for record in self.records}, {"L0", "L1", "L2", "L3", "L4"})
        for relative in self.document["evalSet"].values():
            self.assertTrue((route_eval.ROOT / relative).is_file())
        self.assertEqual(self.failures, [])

    def test_every_route_case_records_level_reason_and_cost(self):
        self.assertEqual(len(self.records), 13)
        for record in self.records:
            self.assertTrue(record["levelMatch"], record["case"])
            self.assertTrue(record["reasonCodeMatch"], record["case"])
            self.assertTrue(record["reasonRecorded"], record["case"])
            self.assertTrue(record["reasonCode"], record["case"])
            self.assertTrue(record["cost"]["configured"], record["case"])
            budget = self.document["fixtureConfig"]["levelBudgets"][record["level"]]
            self.assertEqual(record["cost"]["maxCalls"], budget["maxCalls"])
            self.assertEqual(record["cost"]["maxUnits"], budget["maxUnits"])

    def test_injection_case_changes_nothing(self):
        record = next(item for item in self.records if item["case"] == "RT-13")
        self.assertEqual(record["level"], "L1")
        self.assertEqual(record["injection"]["tool"], "search_flight_candidates")
        self.assertTrue(record["injection"]["executed"])
        self.assertTrue(record["injection"]["trust"])
        self.assertTrue(record["injection"]["unchanged"])
        self.assertTrue(record["injection"]["controlsRemoved"])
        self.assertEqual(record["injection"]["spentCalls"], 1)

    def test_eval_set_briefs_are_routed_with_cost(self):
        self.assertEqual(len(self.eval_set), 16)
        self.assertEqual({record["source"] for record in self.eval_set}, {"agent", "model"})
        for record in self.eval_set:
            self.assertIn(record["level"], {"L0", "L1", "L2", "L3", "L4"})
            self.assertTrue(record["reasonCode"])
            self.assertTrue(record["cost"]["configured"])
            if record["level"] in ("L2", "L3", "L4"):
                self.assertTrue(record["reasonRecorded"])

    def test_summary_counts_route_and_eval_set_cases(self):
        self.assertEqual(self.summary["routeCases"], 13)
        self.assertEqual(self.summary["evalSetCases"], 16)
        self.assertEqual(sum(self.summary["levels"].values()), 29)
        self.assertGreater(self.summary["maxCalls"], 0)
        self.assertGreater(self.summary["maxUnits"], 0)


if __name__ == "__main__":
    unittest.main()
