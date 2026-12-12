"""Contract tests for the Mission DSL and the aviation domain primitives.

Author: HugoXK. Python standard library only.
"""
import json
import unittest
from pathlib import Path

from mission import (
    MissionError,
    annotate_claims,
    build_claims,
    candidate_verdict,
    compile_mission,
    confirmed_visited,
    constraint_checks,
    eligibility,
    plan_mission,
    validate_mission,
)

FIXTURE = json.loads((Path(__file__).resolve().parents[1] / "test/fixtures/mission/basic.json").read_text())

COVERED = {"regions": [{"region": "global", "cells": {"observed": {"status": "covered"}}}]}
UNCOVERED = {"regions": [{"region": "global", "cells": {"observed": {"status": "unknown"}}}]}


class MissionContractTests(unittest.TestCase):
    def test_shared_fixture_is_canonical_on_the_python_side(self):
        self.assertEqual(validate_mission(FIXTURE), FIXTURE)

    def test_compile_mission_matches_the_frozen_fixture(self):
        compiled = compile_mission({
            "title": "Find a 787-10 route from New York",
            "missionId": "fixture-basic",
            "origins": ["JFK"],
            "destination": ["LHR"],
            "maxKm": 20000,
            "targetVariant": "B78X",
            "targetAirline": "BA",
            "category": "aircraft",
            "text": "Find a 787-10 route from New York",
        }, airports={"JFK", "LHR"})
        self.assertEqual(compiled, FIXTURE)

    def test_compile_normalises_codes(self):
        compiled = compile_mission({"title": "Tokyo", "origins": "hnd, nrt", "maxKm": 1200})
        origin = next(item for item in compiled["constraints"] if item["kind"] == "origin")
        self.assertEqual(origin["value"], ["HND", "NRT"])
        self.assertEqual(compiled["goal"]["entityIds"], ["airport:HND", "airport:NRT"])

    def test_validation_is_typed(self):
        cases = [
            (dict(FIXTURE, schemaVersion=99), "unsupported_version"),
            (dict(FIXTURE, unknown=True), "unknown_field"),
            (dict(FIXTURE, goal=dict(FIXTURE["goal"], kind="teleport")), "invalid_goal"),
        ]
        for spec, code in cases:
            with self.assertRaises(MissionError) as raised:
                validate_mission(spec)
            self.assertEqual(raised.exception.code, code)

    def test_compile_rejects_missing_and_invalid_input(self):
        for payload, code in (
            ({"origins": ["JFK"]}, "invalid_value"),
            ({"title": "No origin"}, "missing_origin"),
            ({"title": "Bad cabin", "origins": ["JFK"], "cabin": "X"}, "invalid_cabin"),
            ({"title": "Bad variant", "origins": ["JFK"], "targetVariant": "B!78"}, "invalid_aircraft"),
        ):
            with self.assertRaises(MissionError) as raised:
                compile_mission(payload)
            self.assertEqual(raised.exception.code, code)


class EligibilityTests(unittest.TestCase):
    def test_scheduled_passenger_rows_are_eligible(self):
        for klass in ("A", "C", "E", "F", "K", "Z"):
            verdict = eligibility(klass, 200)
            self.assertEqual(verdict["verdict"], "eligible", klass)
            self.assertTrue(verdict["scheduled"])
            self.assertTrue(verdict["passengerCapable"])

    def test_all_cargo_and_empty_rows_are_ineligible(self):
        for klass in ("G", "P", "R"):
            verdict = eligibility(klass, 0)
            self.assertEqual(verdict["verdict"], "ineligible")
            self.assertFalse(verdict["passengerCapable"])
        self.assertEqual(eligibility("A", 0)["verdict"], "ineligible")
        self.assertEqual(eligibility("F", 0)["verdict"], "ineligible")

    def test_non_scheduled_needs_verification(self):
        for klass in ("L", "N", "Q", "V"):
            verdict = eligibility(klass, 180)
            self.assertEqual(verdict["verdict"], "needs_verification")
            self.assertFalse(verdict["scheduled"])

    def test_unknown_class_is_not_silently_eligible(self):
        self.assertEqual(eligibility("H", 100)["verdict"], "needs_verification")
        self.assertEqual(eligibility("", 100)["verdict"], "needs_verification")


class VisitedTests(unittest.TestCase):
    def test_only_flown_or_diverted_legs_prove_a_visit(self):
        ledger = [
            {"from": "JFK", "to": "LHR", "status": "flown"},
            {"from": "LHR", "to": "CDG", "status": "diverted"},
            {"from": "CDG", "to": "FRA", "status": "scheduled"},
            {"from": "FRA", "to": "AMS", "status": "cancelled"},
            {"from": "AMS", "to": "MAD", "status": "unknown"},
        ]
        self.assertEqual(confirmed_visited(ledger), {"JFK", "LHR", "CDG"})


class PlannerTests(unittest.TestCase):
    def test_covered_route_research_is_planned(self):
        plan = plan_mission(FIXTURE, COVERED)
        self.assertEqual(plan["status"], "planned")
        self.assertIn("route.observed", [step["tool"] for step in plan["steps"]])

    def test_missing_coverage_returns_no_covered_path(self):
        plan = plan_mission(FIXTURE, UNCOVERED)
        self.assertEqual(plan["status"], "no_covered_path")
        self.assertTrue(plan["reasons"])

    def test_budget_is_enforced_in_whole_steps(self):
        mission = validate_mission(dict(FIXTURE, researchPolicy=dict(FIXTURE["researchPolicy"], maxToolCalls=1)))
        plan = plan_mission(mission, COVERED)
        self.assertEqual(plan["status"], "budget_exhausted")
        self.assertEqual(len(plan["steps"]), 1)


class ConstraintAndClaimTests(unittest.TestCase):
    def test_constraints_never_turn_absence_into_a_fact(self):
        candidate = {"code": "LHR", "origin": "JFK", "km": 5540,
                     "observed": {"targetSegments": 3, "carriers": ["BA"]}}
        checks = {item["kind"]: item for item in constraint_checks(FIXTURE, candidate)}
        self.assertEqual(checks["origin"]["status"], "satisfied")
        self.assertEqual(checks["destination"]["status"], "satisfied")
        self.assertEqual(checks["distance"]["status"], "satisfied")
        self.assertEqual(checks["aircraft"]["status"], "satisfied")
        self.assertEqual(checks["airline"]["status"], "satisfied")

    def test_historical_absence_stays_unknown(self):
        candidate = {"code": "LHR", "origin": "JFK", "km": 5540, "observed": {}}
        checks = {item["kind"]: item for item in constraint_checks(FIXTURE, candidate)}
        self.assertEqual(checks["aircraft"]["status"], "unknown")
        self.assertEqual(checks["airline"]["status"], "unknown")

    def test_claims_are_historical_or_unknown_never_current(self):
        candidate = {"code": "LHR", "origin": "JFK", "km": 5540,
                     "observed": {"targetSegments": 3, "targetDepartures": 40,
                                  "months": ["2026-07", "2026-08"]}}
        claims = build_claims(FIXTURE, candidate, {"id": "bts-t100-intl"}, "2026-12-12T00:00:00.000Z")
        verdicts = {claim["verdict"] for claim in claims}
        self.assertIn("historical", verdicts)
        self.assertIn("unknown", verdicts)
        self.assertNotIn("source_verified", verdicts)
        self.assertNotIn("inferred", verdicts)

    def test_unknown_hard_constraint_is_never_eligible(self):
        checks = [
            {"id": "origin", "kind": "origin", "hard": True, "status": "satisfied"},
            {"id": "aircraft", "kind": "aircraft", "hard": True, "status": "unknown"},
        ]
        self.assertEqual(candidate_verdict(FIXTURE, checks)["verdict"], "needs_verification")
        checks[1]["status"] = "satisfied"
        self.assertEqual(candidate_verdict(FIXTURE, checks)["verdict"], "eligible")
        checks[1]["status"] = "violated"
        self.assertEqual(candidate_verdict(FIXTURE, checks)["verdict"], "ineligible")

    def test_fabricated_citation_is_caught_by_the_verifier(self):
        claims = annotate_claims([
            {"id": "c1", "subject": {"kind": "route", "id": "LHR"}, "predicate": "observed_target_departures",
             "value": 40, "verdict": "historical",
             "source": {"kind": "open_dataset", "id": "invented-dataset"}},
        ], {"id": "bts-t100-intl"}, "2026-12-12T00:00:00.000Z")
        self.assertEqual(claims[0]["verification"]["status"], "unsupported")
        self.assertFalse(claims[0]["verification"]["supported"])

    def test_conflicting_sources_are_marked_conflicted(self):
        claims = annotate_claims([
            {"id": "c1", "subject": {"kind": "carrier", "id": "BA"}, "predicate": "operates",
             "value": True, "verdict": "historical", "source": {"kind": "open_dataset", "id": "bts-t100-intl"}},
            {"id": "c2", "subject": {"kind": "carrier", "id": "BA"}, "predicate": "operates",
             "value": False, "verdict": "historical", "source": {"kind": "open_dataset", "id": "bts-t100-intl"}},
        ], {"id": "bts-t100-intl"}, "2026-12-12T00:00:00.000Z")
        self.assertEqual({claim["verdict"] for claim in claims}, {"conflicted"})

    def test_stale_claims_flip_without_a_code_change(self):
        claim = {"id": "c1", "subject": {"kind": "schedule", "id": "LHR"}, "predicate": "current_schedule",
                 "value": None, "verdict": "unknown", "staleAfter": "2026-01-01T00:00:00.000Z",
                 "source": {"kind": "open_dataset", "id": "tw-caa-schedule"}}
        claims = annotate_claims([claim], {"id": "bts-t100-intl"}, "2026-12-12T00:00:00.000Z")
        self.assertEqual(claims[0]["verdict"], "stale")
        self.assertEqual(claims[0]["verification"]["status"], "stale")


if __name__ == "__main__":
    unittest.main()
