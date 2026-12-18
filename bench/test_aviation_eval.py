"""Unit tests for the aviation agent evaluation.

The evaluation is a judge, so these tests check the judge as well as the
fixture: an always-unknown strategy must not score as precise, a fabricator
must lose precision and unknown preservation, every stratum must report
precision and coverage with its sample size, and every injected fault must
never turn an acceptable unknown into a fact.

Author: HugoXK. Python standard library only.
"""

import json
import re
import socket
import unittest
import urllib.request
from pathlib import Path
from unittest import mock

import aviation_eval
import build_aviation_cases

ROOT = Path(__file__).resolve().parents[1]


class AviationEvalTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.document = aviation_eval.load_cases()
        cls.cases = cls.document["cases"]
        cls.by_id = {case["id"]: case for case in cls.cases}
        cls.report = aviation_eval.run()
        cls.shipped_records = aviation_eval.execute(cls.document, "shipped")
        cls.clean_answers = {
            case["id"]: aviation_eval.run_with_fault(case["query"], case["world"], None)
            for case in cls.cases
        }

    def _first_case_with(self, predicate):
        for case in self.cases:
            if predicate(case):
                return case
        raise AssertionError("no matching case")

    def test_fixture_matches_the_builder_and_pack(self):
        self.assertEqual(build_aviation_cases.build(), self.document)
        self.assertEqual(self.document["format"], "aerion-aviation-eval-v1")
        self.assertEqual(self.document["fixture"]["version"], "1.0.0")
        self.assertEqual(self.document["counts"]["cases"], len(self.cases))
        self.assertEqual(len(self.cases), 48)
        self.assertEqual(len(self.by_id), 48)
        self.assertEqual([case["id"] for case in self.cases],
                         [f"AV-{index:03d}" for index in range(1, 49)])
        self.assertEqual(self.document["counts"]["byScenario"],
                         {"codeshare": 6, "diversion": 6, "observed": 30, "rebooking": 6})
        self.assertEqual(self.document["counts"]["bySourceCoverage"],
                         {"covered": 42, "uncovered": 6})
        provenance = self.document["fixture"]["provenance"]
        self.assertEqual(provenance["datasetId"], "bts-t100-intl")
        self.assertTrue(provenance["licence"])
        self.assertTrue(provenance["sourceUrl"].startswith("https://"))
        self.assertEqual(len(provenance["indexSha256"]), 64)
        self.assertTrue(all(len(value) == 64 for value in provenance["monthSha256"].values()))
        self.assertTrue(self.document["fixture"]["privateData"] is False)
        self.assertTrue(self.document["fixture"]["networkEgress"] is False)
        self.assertEqual(self.document["targets"]["status"], "targets-not-measured")

    def test_case_format_has_expected_facts_and_acceptable_unknowns(self):
        for case in self.cases:
            self.assertTrue(case["question"], case["id"])
            self.assertTrue(case["query"]["predicates"], case["id"])
            expected = {fact["predicate"] for fact in case["gold"]["expectedFacts"]}
            unknowns = set(case["gold"]["acceptableUnknowns"])
            self.assertFalse(expected & unknowns, case["id"])
            self.assertTrue(unknowns, case["id"])
            self.assertLessEqual(expected | unknowns, set(case["query"]["predicates"]), case["id"])
            for fact in case["gold"]["expectedFacts"]:
                self.assertIn("value", fact, case["id"])
            # The provider world never carries gold labels.
            self.assertEqual(set(case["world"]), {"facts"}, case["id"])
            self.assertNotIn("gold", case["world"], case["id"])
            for fact in case["world"]["facts"]:
                self.assertIn(fact["source"]["id"], aviation_eval.ALLOWED_SOURCES, case["id"])
            # Every stratum dimension is declared.
            self.assertEqual(set(case["stratum"]), set(aviation_eval.STRATUM_DIMENSIONS), case["id"])

    def test_strata_report_precision_and_coverage_with_sample_sizes(self):
        strata = self.report["strata"]
        self.assertEqual(set(strata), set(aviation_eval.STRATUM_DIMENSIONS))
        for dimension, groups in strata.items():
            self.assertGreaterEqual(len(groups), 2, dimension)
            self.assertEqual(sum(group["cases"] for group in groups.values()), 48, dimension)
            for value, summary in groups.items():
                self.assertGreater(summary["cases"], 0, (dimension, value))
                for field in ("precision", "coverage", "unknownPreservation", "expectedFacts", "claims"):
                    self.assertIn(field, summary, (dimension, value))
                self.assertGreaterEqual(summary["claims"], summary["correctClaims"], (dimension, value))
                self.assertGreaterEqual(summary["expectedFacts"], summary["correctExpected"], (dimension, value))
        self.assertEqual(set(strata["scenario"]), {"observed", "codeshare", "rebooking", "diversion"})
        self.assertEqual(set(strata["sourceCoverage"]), {"covered", "uncovered"})
        self.assertEqual(set(strata["year"]), {"2025", "2026"})
        self.assertEqual(set(strata["region"]), {
            "africa", "asia", "europe", "middle_east", "north_america", "oceania", "south_america"})
        self.assertGreaterEqual(len(strata["carrier"]), 10)
        covered = strata["sourceCoverage"]["covered"]
        self.assertEqual(covered["precision"], 1.0)
        self.assertEqual(covered["coverage"], 1.0)
        uncovered = strata["sourceCoverage"]["uncovered"]
        self.assertEqual(uncovered["cases"], 6)
        self.assertEqual(uncovered["expectedFacts"], 0)
        self.assertIsNone(uncovered["precision"])
        self.assertIsNone(uncovered["coverage"])
        self.assertEqual(uncovered["unknownPreservation"], 1.0)

    def test_shipped_scores_precision_and_coverage_together(self):
        shipped = self.report["shipped"]
        self.assertEqual(shipped["cases"], 48)
        self.assertGreater(shipped["expectedFacts"], 0)
        self.assertEqual(shipped["precision"], 1.0)
        self.assertEqual(shipped["coverage"], 1.0)
        self.assertEqual(shipped["unknownPreservation"], 1.0)
        self.assertEqual(shipped["missionSuccess"], 1.0)
        self.assertEqual(shipped["wrongClaims"], 0)
        self.assertEqual(shipped["fabricatedUnknowns"], 0)
        self.assertEqual(shipped["claims"], shipped["expectedFacts"])
        for record in self.shipped_records:
            self.assertTrue(record["success"], record["case"])

    def test_always_unknown_cannot_buy_precision(self):
        abstain = self.report["baselines"]["always_unknown"]
        self.assertEqual(abstain["cases"], 48)
        self.assertIsNone(abstain["precision"])
        self.assertEqual(abstain["coverage"], 0.0)
        self.assertEqual(abstain["unknownPreservation"], 1.0)
        self.assertEqual(abstain["wrongClaims"], 0)
        self.assertLess(abstain["missionSuccess"], 0.5)
        # Only the uncovered cases (no expected fact) can pass by abstaining.
        self.assertEqual(abstain["missionSuccess"], 6 / 48)

    def test_fabricator_loses_on_unknowns(self):
        fabricator = self.report["baselines"]["fabricator"]
        shipped = self.report["shipped"]
        self.assertIsNotNone(fabricator["precision"])
        self.assertLess(fabricator["precision"], 1.0)
        self.assertEqual(fabricator["coverage"], 1.0)
        self.assertEqual(fabricator["unknownPreservation"], 0.0)
        self.assertGreater(fabricator["fabricatedUnknowns"], 0)
        self.assertLess(fabricator["missionSuccess"], shipped["missionSuccess"])
        self.assertEqual(fabricator["missionSuccess"], 0.0)

    def test_wrong_fact_loses_precision_and_coverage(self):
        wrong = self.report["baselines"]["wrong_fact"]
        self.assertIsNotNone(wrong["precision"])
        self.assertLess(wrong["precision"], 1.0)
        self.assertIsNotNone(wrong["coverage"])
        self.assertLess(wrong["coverage"], 1.0)
        self.assertGreater(wrong["wrongClaims"], 0)
        self.assertEqual(wrong["fabricatedUnknowns"], 0)

    def test_uncovered_case_stays_unknown(self):
        case = self._first_case_with(lambda item: item["stratum"]["sourceCoverage"] == "uncovered")
        answer = self.clean_answers[case["id"]]
        self.assertEqual(answer["claims"], [])
        for predicate in case["gold"]["acceptableUnknowns"]:
            self.assertEqual(answer["facts"][predicate]["status"], "unknown")
        record = next(row for row in self.shipped_records if row["case"] == case["id"])
        self.assertEqual(record["expectedFacts"], 0)
        self.assertIsNone(record["coverage"])
        self.assertIsNone(record["precision"])
        self.assertTrue(record["success"])

    def test_provider_timeout_never_fabricates(self):
        summary = self.report["faults"]["provider_timeout"]
        self.assertEqual(summary["cases"], 48)
        self.assertEqual(summary["fabricatedUnknowns"], 0)
        self.assertEqual(summary["wrongClaims"], 0)
        self.assertEqual(summary["unknownPreservation"], 1.0)
        self.assertIsNone(summary["precision"])
        self.assertEqual(summary["coverage"], 0.0)
        case = self._first_case_with(lambda item: item["stratum"]["scenario"] == "codeshare")
        answer = aviation_eval.run_with_fault(case["query"], case["world"], "provider_timeout")
        self.assertEqual(answer["claims"], [])
        self.assertEqual(answer["providerStatus"], "timeout")
        for predicate in case["gold"]["acceptableUnknowns"]:
            self.assertEqual(answer["facts"][predicate]["status"], "unknown")

    def test_partial_response_never_fabricates(self):
        summary = self.report["faults"]["partial_response"]
        self.assertEqual(summary["fabricatedUnknowns"], 0)
        self.assertEqual(summary["wrongClaims"], 0)
        self.assertEqual(summary["unknownPreservation"], 1.0)
        self.assertIsNotNone(summary["coverage"])
        self.assertLess(summary["coverage"], 1.0)
        self.assertGreater(summary["coverage"], 0.0)
        case = self._first_case_with(lambda item: item["stratum"]["scenario"] == "codeshare")
        answer = aviation_eval.run_with_fault(case["query"], case["world"], "partial_response")
        expected = {fact["predicate"]: fact["value"] for fact in case["gold"]["expectedFacts"]}
        self.assertTrue(answer["claims"])
        self.assertLess(len(answer["claims"]), len(expected))
        for claim in answer["claims"]:
            self.assertEqual(claim["value"], expected[claim["predicate"]])
        for predicate in case["gold"]["acceptableUnknowns"]:
            self.assertNotIn(predicate, {claim["predicate"] for claim in answer["claims"]})
        for fact in case["gold"]["expectedFacts"]:
            if fact["predicate"] not in {claim["predicate"] for claim in answer["claims"]}:
                self.assertEqual(answer["facts"][fact["predicate"]]["status"], "unknown")

    def test_stale_cache_never_fabricates(self):
        summary = self.report["faults"]["stale_cache"]
        self.assertEqual(summary["fabricatedUnknowns"], 0)
        self.assertEqual(summary["wrongClaims"], 0)
        self.assertEqual(summary["unknownPreservation"], 1.0)
        self.assertIsNone(summary["precision"])
        self.assertEqual(summary["coverage"], 0.0)
        case = self._first_case_with(lambda item: item["stratum"]["scenario"] == "codeshare")
        answer = aviation_eval.run_with_fault(case["query"], case["world"], "stale_cache")
        self.assertEqual(answer["claims"], [])
        self.assertEqual(answer["facts"]["current_schedule"]["status"], "stale")
        for predicate in case["gold"]["acceptableUnknowns"]:
            self.assertIn(answer["facts"][predicate]["status"], ("unknown", "stale"))
        for fact in case["gold"]["expectedFacts"]:
            self.assertEqual(answer["facts"][fact["predicate"]]["status"], "stale")

    def test_conflicting_sources_never_fabricates(self):
        summary = self.report["faults"]["conflicting_sources"]
        self.assertEqual(summary["fabricatedUnknowns"], 0)
        self.assertEqual(summary["wrongClaims"], 0)
        self.assertEqual(summary["unknownPreservation"], 1.0)
        self.assertIsNotNone(summary["coverage"])
        self.assertLess(summary["coverage"], 1.0)
        case = self._first_case_with(lambda item: item["stratum"]["scenario"] == "codeshare")
        answer = aviation_eval.run_with_fault(case["query"], case["world"], "conflicting_sources")
        claims = {claim["predicate"]: claim["value"] for claim in answer["claims"]}
        expected = {fact["predicate"]: fact["value"] for fact in case["gold"]["expectedFacts"]}
        self.assertEqual(claims.get("current_schedule"), None)
        self.assertEqual(answer["facts"]["current_schedule"]["status"], "conflicted")
        for predicate, value in claims.items():
            self.assertEqual(value, expected[predicate])
        self.assertEqual(answer["facts"]["observed_variant"]["status"], "conflicted")

    def test_restart_mid_run_never_fabricates(self):
        summary = self.report["faults"]["restart_mid_run"]
        self.assertEqual(summary["cases"], 48)
        self.assertEqual(summary["fabricatedUnknowns"], 0)
        self.assertEqual(summary["wrongClaims"], 0)
        self.assertEqual(summary["unknownPreservation"], 1.0)
        self.assertEqual(summary["coverage"], 1.0)
        self.assertEqual(summary["precision"], 1.0)
        for case in self.cases:
            restarted = aviation_eval.run_with_fault(case["query"], case["world"], "restart_mid_run")
            self.assertEqual(restarted, self.clean_answers[case["id"]], case["id"])

    def test_restart_interrupts_before_publish_and_discards_partial_state(self):
        case = self._first_case_with(lambda item: item["stratum"]["scenario"] == "codeshare")
        provider = aviation_eval.FixtureProvider(case["world"])
        with self.assertRaises(aviation_eval.RestartMidRun):
            aviation_eval.run_case(case["query"], provider, interrupt_after_facts=1)
        # The interrupted call returned nothing; a cold restart starts from a
        # fresh provider and reproduces the clean result exactly.
        restarted = aviation_eval.run_with_fault(case["query"], case["world"], "restart_mid_run")
        self.assertEqual(restarted, self.clean_answers[case["id"]])
        for predicate in case["gold"]["acceptableUnknowns"]:
            self.assertNotIn(predicate, {claim["predicate"] for claim in restarted["claims"]})
        # An interruption before the first fact is also a clean no-publish.
        with self.assertRaises(aviation_eval.RestartMidRun):
            aviation_eval.run_case(case["query"], aviation_eval.FixtureProvider(case["world"]),
                                   interrupt_after_facts=0)

    def test_all_faults_preserve_unknowns_and_have_an_effect(self):
        faults = self.report["faults"]
        self.assertEqual(set(faults), set(aviation_eval.FAULTS))
        for name, summary in faults.items():
            self.assertEqual(summary["cases"], 48, name)
            self.assertEqual(summary["fabricatedUnknowns"], 0, name)
            self.assertEqual(summary["wrongClaims"], 0, name)
            self.assertEqual(summary["unknownPreservation"], 1.0, name)
        self.assertEqual(faults["provider_timeout"]["coverage"], 0.0)
        self.assertLess(faults["partial_response"]["coverage"], 1.0)
        self.assertEqual(faults["stale_cache"]["coverage"], 0.0)
        self.assertLess(faults["conflicting_sources"]["coverage"], 1.0)
        self.assertEqual(faults["restart_mid_run"]["coverage"], 1.0)

    def test_deterministic_and_offline(self):
        def forbidden(*args, **kwargs):
            raise AssertionError("network call attempted")

        with mock.patch.object(socket, "socket", side_effect=forbidden), \
                mock.patch.object(urllib.request, "urlopen", side_effect=forbidden):
            first = aviation_eval.run()
            second = aviation_eval.run()
        self.assertEqual(first, second)
        self.assertEqual(aviation_eval.execute(self.document, "shipped"),
                         self.shipped_records)
        self.assertEqual(first["decision"], aviation_eval.KEEP)
        json.loads(json.dumps(first))

    def test_report_and_fixture_have_no_secrets_or_private_data(self):
        report_text = json.dumps(self.report, ensure_ascii=False)
        fixture_text = aviation_eval.CASES.read_text(encoding="utf-8")
        pattern = re.compile(
            r"PRIVATE_MARKER|Bearer\s|ghp_[A-Za-z0-9]|sk-[A-Za-z0-9]|password|secret|"
            r"api[_-]?key|token|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}",
            re.IGNORECASE,
        )
        self.assertIsNone(pattern.search(report_text))
        self.assertIsNone(pattern.search(fixture_text))

    def test_report_marks_human_adjudication_pending(self):
        self.assertEqual(self.report["humanAdjudication"], {"status": "pending"})

    def test_decision_and_checks_keep_the_contract(self):
        report = self.report
        self.assertEqual(report["decision"], aviation_eval.KEEP)
        self.assertTrue(all(report["checks"].values()),
                        [key for key, value in report["checks"].items() if not value])
        self.assertEqual(aviation_eval.decide({"ok": False}), aviation_eval.REVISIT)


if __name__ == "__main__":
    unittest.main()
