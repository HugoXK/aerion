"""Unit tests for the route evidence regression evaluation.

The evaluation guards the rule that availability never claims more than the
evidence says, so these tests check the judge as well: a case that claims
current service without a valid schedule, or a route from a reverse leg, has
to be counted as a false positive.

Author: HugoXK. Python standard library only.
"""
import copy
import json
import pathlib
import tempfile
import unittest
from unittest import mock

import route_evidence_eval as eval_module

CASES = eval_module.load_cases()
FIXTURE = json.loads(eval_module.FIXTURE.read_text(encoding="utf-8"))


class RouteEvidenceEvaluationTests(unittest.TestCase):
    def test_the_shipped_assessment_meets_the_contract(self):
        report = eval_module.evaluate(CASES["cases"])
        self.assertEqual(report["denominator"], 22)
        self.assertEqual((report["falsePositiveCurrentServiceClaims"], report["falsePositiveRouteClaims"],
                          report["unexpectedAbstentions"], report["expectationMismatches"]), (0, 0, 0, []))
        self.assertEqual((report["abstentions"], report["routeCases"], report["coverage"]), (18, 4, 1.0))
        self.assertTrue(eval_module.passed(report))

    def test_the_shared_fixture_is_the_response_the_pipeline_builds(self):
        response = eval_module.build_response(CASES["cases"], CASES)
        self.assertTrue(eval_module.fixture_matches(response, FIXTURE))
        levels = [item["availability"]["level"] for item in FIXTURE["candidates"]]
        # Grouped by evidence level, strongest first.
        order = [eval_module.mission_module.AVAILABILITY_LEVELS.index(level) for level in levels]
        self.assertEqual(order, sorted(order))
        self.assertEqual(levels.count("geographic_candidate"), 16)
        self.assertEqual(levels.count("unknown_or_conflicting"), 2)

    def test_a_case_that_does_not_state_the_observation_scope_is_refused(self):
        document = copy.deepcopy(CASES)
        del document["cases"][0]["coverage"]["pairInScope"]
        with tempfile.TemporaryDirectory() as folder:
            path = pathlib.Path(folder) / "cases.json"
            path.write_text(json.dumps(document), encoding="utf-8")
            with mock.patch.object(eval_module, "CASES", path), self.assertRaises(SystemExit):
                eval_module.load_cases()

    def test_the_judge_counts_a_fabricated_current_service_claim(self):
        cases = copy.deepcopy(CASES["cases"])
        # The stale schedule is relabelled as truth: no valid schedule exists,
        # so anything but an abstention is a false positive.
        stale = next(case for case in cases if case["id"] == "valid-schedule")
        stale["truth"] = {"route": False, "currentService": False}
        report = eval_module.evaluate(cases)
        self.assertEqual((report["falsePositiveCurrentServiceClaims"], report["falsePositiveRouteClaims"]), (1, 1))
        self.assertFalse(eval_module.passed(report))

    def test_the_judge_counts_a_route_claimed_from_a_reverse_leg(self):
        cases = copy.deepcopy(CASES["cases"])
        reverse = next(case for case in cases if case["id"] == "reverse-leg-only")
        reverse["expected"] = {"level": "historical_observation", "evidence": "observed_in_window"}
        report = eval_module.evaluate(cases)
        self.assertEqual(report["expectationMismatches"], ["reverse-leg-only"])
        self.assertEqual(report["falsePositiveRouteClaims"], 0)
        self.assertFalse(eval_module.passed(report))

    def test_an_unexpected_abstention_fails_the_check(self):
        cases = copy.deepcopy(CASES["cases"])
        observed = next(case for case in cases if case["id"] == "rare-short-route-observed")
        observed["scoped"] = []
        report = eval_module.evaluate(cases)
        self.assertEqual(report["unexpectedAbstentions"], 1)
        self.assertEqual(report["coverage"], 0.75)
        self.assertFalse(eval_module.passed(report))
    def test_a_case_that_contradicts_the_shipped_scope_rule_is_reported(self):
        import route_evidence_eval
        document = route_evidence_eval.load_cases()
        flipped = [dict(case, coverage=dict(case["coverage"], pairInScope=not case["coverage"]["pairInScope"]))
                   for case in document["cases"][:2]]
        self.assertEqual(route_evidence_eval.scope_premise_mismatches(document, flipped), [case["id"] for case in flipped])
        self.assertEqual(route_evidence_eval.scope_premise_mismatches(document, document["cases"]), [])



if __name__ == "__main__":
    unittest.main()
