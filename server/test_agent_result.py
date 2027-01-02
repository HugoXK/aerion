import copy
import json
import unittest
from pathlib import Path

from agent_result import AGENT_RESULT_VERSION, AgentResultError, build_agent_result, validate_agent_result
from mission import AVAILABILITY_LEVELS, EXPLORATION_ONLY_LEVEL

ROOT = Path(__file__).resolve().parents[1]
GOLDEN = json.loads((ROOT / "test/fixtures/agent-result/golden.json").read_text())
# The response the route evidence evaluation (bench/route_evidence_eval.py) freezes; the
# Atelier tests in test/atelier-decisions.test.mjs read the same file.
ROUTE_EVIDENCE = json.loads((ROOT / "test/fixtures/agent-result/route-evidence.json").read_text())


class AgentResultContractTests(unittest.TestCase):
    def test_golden_result_is_canonical_on_the_python_side(self):
        self.assertEqual(GOLDEN["schemaVersion"], AGENT_RESULT_VERSION)
        result = copy.deepcopy(GOLDEN)
        self.assertIs(validate_agent_result(result), result)

    def test_availability_is_optional_and_strictly_checked(self):
        # A v1 document without the field still validates; with it, the field is checked.
        result = copy.deepcopy(GOLDEN)
        candidate = result["candidates"][0]
        self.assertNotIn("availability", candidate)
        candidate["availability"] = {"version": 1, "level": "historical_observation",
                                     "evidence": "observed_in_window", "explorationOnly": False,
                                     "reasons": [], "currentService": "unknown"}
        self.assertIs(validate_agent_result(result), result)
        # Present but not an object is malformed; another version is not understood and is skipped.
        for malformed in ("none", 7, []):
            candidate["availability"] = malformed
            with self.assertRaises(AgentResultError) as caught:
                validate_agent_result(result)
            self.assertTrue(any(".availability must be an object" in error for error in caught.exception.errors))
        candidate["availability"] = {"version": 2, "level": "nonsense"}
        self.assertIs(validate_agent_result(result), result)
        candidate["availability"] = {"version": 1, "level": "historical_observation",
                                     "evidence": "observed_in_window", "explorationOnly": False,
                                     "reasons": [], "currentService": "unknown"}
        for change, fragment in ((dict(level="direct_flight"), ".level"),
                                 (dict(evidence="guess"), ".evidence"),
                                 (dict(explorationOnly=True), ".explorationOnly"),
                                 (dict(currentService="scheduled"), ".currentService"),
                                 (dict(reasons="none"), ".reasons")):
            with self.subTest(str(change)):
                broken = copy.deepcopy(result)
                broken["candidates"][0]["availability"].update(change)
                with self.assertRaises(AgentResultError) as caught:
                    validate_agent_result(broken)
                self.assertTrue(any(fragment in error for error in caught.exception.errors),
                                (change, caught.exception.errors))

    def test_the_shared_route_evidence_response_groups_candidates_by_level(self):
        result = copy.deepcopy(ROUTE_EVIDENCE)
        self.assertIs(validate_agent_result(result), result)
        levels = [candidate["availability"]["level"] for candidate in result["candidates"]]
        order = [AVAILABILITY_LEVELS.index(level) for level in levels]
        self.assertEqual(order, sorted(order))
        # Every geographic suggestion is exploration only and claims no current service.
        for candidate in result["candidates"]:
            availability = candidate["availability"]
            self.assertEqual(availability["explorationOnly"], availability["level"] == EXPLORATION_ONLY_LEVEL)
            if availability["level"] == EXPLORATION_ONLY_LEVEL:
                self.assertEqual(availability["currentService"], "unknown")
        # PVG / SHA is in the response and is not described as a direct flight.
        # (One pair can appear in more than one case, so every match is checked.)
        for origin, destination in (("PVG", "SHA"), ("SHA", "PVG")):
            pairs = [item for item in result["candidates"] if (item["origin"], item["code"]) == (origin, destination)]
            self.assertTrue(pairs)
            self.assertIn("not_covered", [item["availability"]["evidence"] for item in pairs])
            for candidate in pairs:
                self.assertTrue(candidate["availability"]["explorationOnly"])
                self.assertEqual(candidate["availability"]["service"], "unknown")

    def test_deleting_steps_does_not_affect_the_contract(self):
        result = copy.deepcopy(GOLDEN)
        result.pop("steps", None)
        self.assertIs(validate_agent_result(result), result)

    def test_unknown_hard_constraint_is_never_selectable(self):
        result = copy.deepcopy(GOLDEN)
        candidate = result["candidates"][1]
        self.assertEqual(candidate["verdict"]["verdict"], "needs_verification")
        self.assertFalse(candidate["selectable"])
        candidate["selectable"] = True
        with self.assertRaises(AgentResultError) as caught:
            validate_agent_result(result)
        self.assertTrue(any("selectable" in error for error in caught.exception.errors))

    def test_malformed_claim_is_rejected_as_a_whole(self):
        result = copy.deepcopy(GOLDEN)
        result["claims"][0]["verification"] = None
        with self.assertRaises(AgentResultError) as caught:
            validate_agent_result(result)
        self.assertTrue(any(".verification" in error for error in caught.exception.errors))

    def test_map_layer_semantics_and_coordinates_are_required(self):
        result = copy.deepcopy(GOLDEN)
        result["mapLayers"][0]["points"][0]["semantics"] = "probably"
        with self.assertRaises(AgentResultError):
            validate_agent_result(result)
        result = copy.deepcopy(GOLDEN)
        result["mapLayers"][0]["points"][0].pop("lat")
        with self.assertRaises(AgentResultError):
            validate_agent_result(result)

    def test_invalid_execution_status_is_rejected(self):
        result = copy.deepcopy(GOLDEN)
        result["executionStatus"]["state"] = "thinking"
        with self.assertRaises(AgentResultError):
            validate_agent_result(result)
        result = copy.deepcopy(GOLDEN)
        result["executionStatus"]["toolCalls"] = -1
        with self.assertRaises(AgentResultError):
            validate_agent_result(result)

    def test_builder_derives_layers_and_selectability(self):
        mission = {"missionId": "m1", "revision": 2}
        brief = {"title": "t", "origins": ["JFK"], "maxKm": 20000}
        candidates = [
            {"code": "LHR", "name": "Heathrow", "origin": "JFK", "km": 5540,
             "observed": {"targetSegments": 2}, "constraints": [
                 {"id": "origin", "kind": "origin", "hard": True, "status": "satisfied"}],
             "verdict": {"verdict": "eligible", "reasons": ["ok"]}, "claims": []},
            {"code": "CDG", "name": "Charles de Gaulle", "origin": "JFK", "km": 5837,
             "observed": None, "constraints": [
                 {"id": "aircraft", "kind": "aircraft", "hard": True, "status": "unknown"}],
             "verdict": {"verdict": "needs_verification", "reasons": ["unknown"]}, "claims": []},
        ]
        airports = {"LHR": ["LHR", "Heathrow", 51.47, -0.45, "GB", "large_airport"],
                    "CDG": ["CDG", "Charles de Gaulle", 49.0, 2.54, "FR", "large_airport"]}
        plan = {"status": "planned", "reasons": []}
        coverage = {"regions": [{"cells": {"observed": {"status": "covered"}}}]}
        result = build_agent_result(mission, "r1", "ready", brief, candidates, [],
                                    plan, coverage, [{"tool": "x", "outcome": "ok"}], airports,
                                    unresolved_entities=["ZZZ"], unknown=["票价"])
        self.assertEqual(result["mapLayers"][0]["id"], "research-candidates")
        self.assertEqual([point["id"] for point in result["mapLayers"][0]["points"]], ["LHR", "CDG"])
        self.assertEqual(result["executionStatus"]["coverage"], ["observed"])
        self.assertEqual([action["kind"] for action in result["suggestedActions"]],
                         ["select", "research", "edit"])
        self.assertEqual(len(result["unresolvedQuestions"]), 2)
        self.assertNotIn("replanComparison", result)
        compared = build_agent_result(mission, "r1", "ready", brief, candidates, [],
                                      plan, coverage, [{"tool": "x", "outcome": "ok"}], airports,
                                      unresolved_entities=["ZZZ"], unknown=["票价"],
                                      replan_comparison={"candidateCode": "LHR", "constraintId": "distance",
                                                         "before": {"status": "violated", "reason": "far"},
                                                         "after": None, "outcome": "not_in_new_plan"})
        # One of the two candidates is eligible: the numerator is that count, the denominator the list length.
        self.assertEqual((compared["replanComparison"]["eligible"], compared["replanComparison"]["total"]), (1, 2))


class ReplanComparisonContractTests(unittest.TestCase):
    """replanComparison is optional; when present it carries one shape (#230)."""

    def setUp(self):
        self.result = json.loads(json.dumps(GOLDEN))

    def errors(self, comparison):
        try:
            validate_agent_result(dict(self.result, replanComparison=comparison))
            return []
        except AgentResultError as error:
            return [item for item in error.errors if item.startswith("replanComparison")]

    def test_a_result_without_a_comparison_is_still_accepted(self):
        self.assertNotIn("replanComparison", validate_agent_result(self.result))
        self.assertEqual(self.errors(None), [])

    def test_each_outcome_is_accepted_with_its_matching_after_shape(self):
        after = {"qualifies": "satisfied", "still_blocked": "violated", "needs_verification": "unknown"}
        for outcome, status in after.items():
            comparison = {"candidateCode": "LHR", "constraintId": "distance",
                          "before": {"status": "violated", "reason": "exceeds the limit"},
                          "after": {"status": status, "reason": "the stored reason"}, "outcome": outcome,
                          "eligible": 0, "total": 12}
            with self.subTest(outcome):
                self.assertEqual(self.errors(comparison), [])
        self.assertEqual(self.errors({"candidateCode": "LHR", "constraintId": "distance",
                                      "before": {"status": "violated", "reason": "exceeds the limit"},
                                      "after": None, "outcome": "not_in_new_plan", "eligible": 0, "total": 0}), [])

    def test_after_is_null_exactly_when_the_candidate_is_not_in_the_new_plan(self):
        base = {"candidateCode": "LHR", "constraintId": "distance",
                "before": {"status": "violated", "reason": "exceeds the limit"},
                "after": {"status": "satisfied", "reason": "within the limit"}, "outcome": "qualifies",
                "eligible": 1, "total": 12}
        self.assertTrue(self.errors(dict(base, after=None)))
        self.assertTrue(self.errors(dict(base, outcome="not_in_new_plan")))
        self.assertTrue(self.errors(dict(base, outcome="maybe")))
        self.assertTrue(self.errors(dict(base, before=None)))
        self.assertTrue(self.errors(dict(base, after={"status": "fine", "reason": "x"})))
        self.assertTrue(self.errors(dict(base, after={"status": "satisfied"})))
        self.assertTrue(self.errors(dict(base, after={"status": "satisfied", "reason": "x", "id": "distance"})))

    def test_counts_are_non_negative_integers_and_eligible_never_exceeds_total(self):
        base = {"candidateCode": "LHR", "constraintId": "distance",
                "before": {"status": "violated", "reason": "exceeds the limit"},
                "after": None, "outcome": "not_in_new_plan", "eligible": 0, "total": 0}
        self.assertEqual(self.errors(base), [])
        self.assertEqual(self.errors(dict(base, eligible=12, total=12)), [])
        for change in ({"eligible": 13}, {"eligible": -1}, {"eligible": True}, {"eligible": 1.0},
                       {"total": -1}, {"total": 1.5}, {"eligible": "1"}):
            with self.subTest(change):
                self.assertTrue(self.errors(dict(base, **change)))

    def test_the_comparison_holds_exactly_seven_fields(self):
        base = {"candidateCode": "LHR", "constraintId": "distance",
                "before": {"status": "violated", "reason": "exceeds the limit"},
                "after": None, "outcome": "not_in_new_plan", "eligible": 0, "total": 0}
        self.assertTrue(self.errors(dict(base, extra=1)))
        self.assertTrue(self.errors({key: value for key, value in base.items() if key != "total"}))
        self.assertTrue(self.errors(dict(base, candidateCode="")))
        self.assertTrue(self.errors("not an object"))


if __name__ == "__main__":
    unittest.main()
