import json
import unittest
from pathlib import Path

import runner


def known_good(case, pack, month_list):
    gold = case["gold"]
    if gold["status"] == "rejected":
        return {"status": "rejected", "variant": None, "departures": 0,
                "candidates": [], "claims": [], "rowsScanned": 0, "reason": "rejected"}
    if gold["status"] == "unknown":
        return {"status": "unknown", "variant": None, "departures": 0,
                "candidates": [], "claims": [], "rowsScanned": 0, "reason": "not covered"}
    claim = {"subject": case.get("query", {}).get("destination", "none"),
             "predicate": "observed_departures", "value": gold.get("minDepartures", 1),
             "source": dict(gold.get("evidence") or {})}
    return {"status": gold["status"], "variant": gold.get("variant"),
            "departures": gold.get("minDepartures", 0), "candidates": [],
            "claims": [claim] if gold.get("evidence") else [],
            "rowsScanned": 0, "reason": "synthetic known-good"}


class CaseTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.document = runner.load_document()
        cls.cases = cls.document["cases"]
        cls.pack = runner.load_pack(cls.document["dataset"]["month"])

    def test_case_shape_and_buckets(self):
        self.assertEqual(self.document["format"], "aerion-bench-v1")
        self.assertEqual(len(self.cases), 48)
        counts = {}
        for case in self.cases:
            counts[case["bucket"]] = counts.get(case["bucket"], 0) + 1
        self.assertEqual(counts, {"answerable": 24, "unanswerable": 8,
                                  "constraint": 8, "recovery": 8})
        self.assertEqual(len({case["id"] for case in self.cases}), 48)

    def test_gold_matches_the_pinned_pack(self):
        self.assertEqual(runner.verify_gold(self.cases, self.pack), [])

    def test_all_unknown_cannot_game_the_metrics(self):
        reports = runner.score(self.cases, self.document["dataset"]["month"])
        abstain = reports["A_abstain"]
        self.assertEqual(abstain["answerableAccuracy"], 0.0)
        self.assertEqual(abstain["answerCoverage"], 0.0)
        self.assertEqual(abstain["abstentionRecall"], 1.0)
        self.assertLess(abstain["missionSuccess"], 0.2)

    def test_known_good_agent_scores_one(self):
        reports = runner.score(self.cases, self.document["dataset"]["month"])
        self.assertEqual(reports["D_aerion"]["missionSuccess"], 1.0)
        self.assertEqual(reports["D_aerion"]["unsupportedClaimRate"], 0.0)
        self.assertEqual(reports["D_aerion"]["evidencePrecision"], 1.0)

    def test_verification_layer_is_a_decision_point(self):
        reports = runner.score(self.cases, self.document["dataset"]["month"])
        self.assertGreater(reports["D_aerion"]["missionSuccess"],
                           reports["B_tools_only"]["missionSuccess"])
        self.assertLessEqual(reports["D_aerion"]["unsupportedClaimRate"],
                             reports["C_planner_only"]["unsupportedClaimRate"])
        self.assertEqual(reports["D_aerion"]["constraintViolationRate"], 0.0)
        self.assertGreater(reports["B_tools_only"]["constraintViolationRate"], 0.0)

    def test_recovery_cases_are_rejected_by_the_agent(self):
        for case in self.cases:
            if case["bucket"] != "recovery":
                continue
            result = runner.baseline_aerion(case, self.pack, runner.months())
            self.assertEqual(result["status"], "rejected", case["id"])

    def test_run_is_reproducible(self):
        first = runner.score(self.cases, self.document["dataset"]["month"])
        second = runner.score(self.cases, self.document["dataset"]["month"])
        for name in first:
            for key, value in first[name].items():
                if key == "latencyMs":
                    continue
                self.assertEqual(value, second[name][key], (name, key))

    def test_known_good_and_known_bad_synthetic_agents(self):
        original = dict(runner.BASELINES)
        try:
            runner.BASELINES = {"known_good": known_good,
                                "all_unknown": runner.baseline_abstain}
            reports = runner.score(self.cases, self.document["dataset"]["month"])
        finally:
            runner.BASELINES = original
        self.assertEqual(reports["known_good"]["missionSuccess"], 1.0)
        self.assertEqual(reports["all_unknown"]["answerCoverage"], 0.0)
        self.assertLess(reports["all_unknown"]["missionSuccess"], 0.2)

    def test_cost_and_latency_are_reported(self):
        result = runner.run()
        for report in result["baselines"].values():
            self.assertEqual(report["cost"], {"tokens": 0, "requests": 0, "modelCalls": 0})
            self.assertIn("p50", report["latencyMs"])
            self.assertIn("p95", report["latencyMs"])
        self.assertEqual(result["humanAdjudication"]["status"], "pending")


if __name__ == "__main__":
    unittest.main()
