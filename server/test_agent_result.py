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

    def test_explanation_shapes_match_the_browser_validator(self):
        # The same shapes run in test/agent-result.test.mjs. A shape that one
        # validator accepts and the other rejects is a defect in the contract.
        def proposal():
            return {
                "candidateCode": "LHR", "verdict": "ineligible",
                "blocker": {"constraintId": "distance", "kind": "distance", "op": "lte", "hard": True,
                            "provenance": "explicit", "status": "violated",
                            "reason": "great-circle distance is 6119.4 km", "value": 5000,
                            "adjustment": {"field": "maxKm", "unit": "km", "from": 5000, "to": 6120,
                                           "boundary": "inclusive"}},
                "verification": None, "remainingBlockers": [], "remainingCount": 0,
                "proposedBrief": {"title": "Find a 787-10 route from New York", "origins": ["JFK"],
                                  "maxKm": 6120},
                "changed": {"field": "maxKm", "constraintId": "distance"}, "conflict": None,
            }

        def result_with(explanation):
            result = copy.deepcopy(GOLDEN)
            candidate = copy.deepcopy(result["candidates"][1])
            candidate.update(code="LHR", selectable=False, explanation=explanation)
            candidate["verdict"] = {"verdict": "ineligible",
                                    "reasons": ["distance is violated: great-circle distance is 6119.4 km"]}
            result["candidates"].append(candidate)
            return result

        def conflicted(**values):
            explanation = proposal()
            explanation["blocker"]["adjustment"] = None
            explanation["proposedBrief"] = None
            explanation["changed"] = None
            explanation["conflict"] = {"field": "maxKm"}
            explanation["conflict"].update(values)
            return result_with(explanation)

        def rejected(result, fragment):
            with self.assertRaises(AgentResultError) as caught:
                validate_agent_result(result)
            self.assertTrue(any(fragment in error for error in caught.exception.errors),
                            caught.exception.errors)

        # Shape 1: present but null is not absent.
        rejected(result_with(None), ".explanation must be an object")
        # Shape 2: a conflict states neither, one or the other of its two values.
        rejected(conflicted(), ".conflict.briefValue must be a number or null")
        rejected(conflicted(), ".conflict.missionValue must be a number or null")
        rejected(conflicted(briefValue=4000), ".conflict.missionValue must be a number or null")
        rejected(conflicted(missionValue=5000), ".conflict.briefValue must be a number or null")
        # Shape 3: both values are stated as null. Shape 4: both as numbers.
        for values in ({"briefValue": None, "missionValue": None}, {"briefValue": 4000, "missionValue": 5000}):
            result = conflicted(**values)
            self.assertIs(validate_agent_result(result), result)


if __name__ == "__main__":
    unittest.main()
