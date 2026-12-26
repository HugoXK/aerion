"""Contract tests for the Mission DSL and the aviation domain primitives.

Author: HugoXK. Python standard library only.
"""
import json
import unittest
from pathlib import Path

from mission import (
    AVAILABILITY_LEVELS,
    MissionError,
    annotate_claims,
    availability_assessment,
    build_claims,
    candidate_verdict,
    compile_mission,
    confirmed_visited,
    constraint_checks,
    eligibility,
    plan_mission,
    rank_by_evidence,
    scoped_observations,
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


class AvailabilityTests(unittest.TestCase):
    """Availability is derived from explicit scoped evidence only (issue #229)."""

    SOURCE = {"kind": "open_dataset", "id": "bts-t100-intl", "semantics": "observed",
              "scope": "US-touching international segments"}
    COVERED = {"available": True, "originsCovered": ["JFK"], "months": ["2026-01", "2026-06"], "pairInScope": True}
    NOT_COVERED = {"available": True, "originsCovered": [], "months": ["2026-01", "2026-06"], "pairInScope": True}
    COVERED_PVG = {"available": True, "originsCovered": ["PVG"], "months": ["2026-01", "2026-06"], "pairInScope": True}

    def observation(self, direction, operators=("MU",), passenger=True, origin="PVG", destination="SHA"):
        return {"kind": "historical_observation", "direction": direction, "source": self.SOURCE,
                "window": {"first": "2026-01", "last": "2026-06"}, "operators": list(operators),
                "passenger": passenger, "operated": True}

    def schedule(self, direction, operated=True, first="2026-01", last="2026-12", operators=("MU",)):
        return {"kind": "published_schedule", "direction": direction,
                "source": {"kind": "schedule", "id": "test-schedule", "semantics": "scheduled"},
                "window": {"first": first, "last": last}, "operators": list(operators),
                "passenger": True, "operated": operated}

    def assert_only_geography(self, assessment, evidence):
        self.assertEqual((assessment["version"], assessment["level"], assessment["evidence"]),
                         (1, "geographic_candidate", evidence))
        self.assertTrue(assessment["explorationOnly"])
        self.assertEqual(assessment["currentService"], "unknown")
        # A known distance alone never upgrades service, seat, fare or assigned aircraft.
        self.assertEqual({key: assessment[key] for key in ("service", "seat", "fare", "assignedAircraft")},
                         {"service": "unknown", "seat": "unknown", "fare": "unknown", "assignedAircraft": "unknown"})
        if evidence != "scheduled_not_operated":
            # Nothing supports a route, so no route source is cited.
            self.assertIsNone(assessment["source"])

    def test_a_nearby_airport_without_evidence_is_exploration_only_in_both_directions(self):
        # PVG / SHA: nothing covers the origin, so the pair is not a direct flight.
        for origin, destination in (("PVG", "SHA"), ("SHA", "PVG")):
            candidate = {"code": destination, "origin": origin, "km": 33}
            assessment = availability_assessment(candidate, coverage=self.COVERED)
            self.assert_only_geography(assessment, "not_covered")
            self.assertEqual(assessment["direction"], "%s->%s" % (origin, destination))
            self.assertEqual(assessment["sameCityAsOrigin"]["status"], "unknown")
            self.assertTrue(any("no observation of %s->%s supports a route for this research" % (origin, destination) in reason for reason in assessment["reasons"]))

    def test_no_evidence_is_distinct_from_evidence_of_no_operation(self):
        candidate = {"code": "LHR", "origin": "JFK", "km": 5540}
        self.assert_only_geography(availability_assessment(candidate, coverage=self.NOT_COVERED), "not_covered")
        # The origin is covered and the window holds no segment for the pair.
        self.assert_only_geography(availability_assessment(candidate, coverage=self.COVERED), "no_operation_observed")
        # Nothing could be read at all.
        self.assert_only_geography(availability_assessment(candidate, coverage={"available": False, "pairInScope": True}), "no_evidence")

    def test_a_pair_the_dataset_cannot_observe_is_not_evidence_of_no_operation(self):
        # The origin has observed departures, but a segment without an endpoint
        # in the dataset's scope can never appear, so its absence says nothing.
        candidate = {"code": "SHA", "origin": "PVG", "km": 33}
        coverage = dict(self.COVERED_PVG, pairInScope=False)
        assessment = availability_assessment(candidate, coverage=coverage)
        self.assert_only_geography(assessment, "not_covered")
        self.assertTrue(any("no observation of PVG->SHA supports a route for this research" in reason for reason in assessment["reasons"]))
        # Inside the scope the same absence is explicit evidence of no operation.
        self.assert_only_geography(availability_assessment(candidate, coverage=dict(coverage, pairInScope=True)),
                                   "no_operation_observed")

    def test_a_caller_that_does_not_state_the_scope_is_read_as_out_of_scope(self):
        # "Not stated" is unknown, not "in scope": a missing pairInScope never
        # supports the negative statement that no operation was observed.
        candidate = {"code": "LHR", "origin": "JFK", "km": 5540}
        unstated = {key: value for key, value in self.COVERED.items() if key != "pairInScope"}
        self.assert_only_geography(availability_assessment(candidate, coverage=unstated), "not_covered")
        self.assert_only_geography(availability_assessment(candidate, coverage=dict(unstated, pairInScope=False)),
                                   "not_covered")
        self.assert_only_geography(availability_assessment(candidate, coverage=dict(unstated, pairInScope=True)),
                                   "no_operation_observed")

    def test_a_rare_short_route_with_scoped_evidence_is_a_historical_observation(self):
        candidate = {"code": "SHA", "origin": "PVG", "km": 33}
        assessment = availability_assessment(candidate, [self.observation("PVG->SHA", operators=("MU", "FM"))],
                                             coverage=self.COVERED_PVG)
        self.assertEqual((assessment["level"], assessment["evidence"], assessment["explorationOnly"]),
                         ("historical_observation", "observed_in_window", False))
        self.assertEqual(assessment["operators"], ["FM", "MU"])
        self.assertEqual((assessment["source"], assessment["window"]), (self.SOURCE, {"first": "2026-01", "last": "2026-06"}))
        self.assertEqual(assessment["direction"], "PVG->SHA")
        # History is not current service, a seat, a fare or an assigned aircraft.
        self.assertEqual(assessment["currentService"], "unknown")
        self.assertEqual({key: assessment[key] for key in ("service", "seat", "fare", "assignedAircraft")},
                         {"service": "unknown", "seat": "unknown", "fare": "unknown", "assignedAircraft": "unknown"})

    def test_a_valid_historical_only_case_stays_historical(self):
        candidate = {"code": "SHA", "origin": "PVG", "km": 33}
        assessment = availability_assessment(
            candidate, [self.observation("PVG->SHA"), self.schedule("PVG->SHA", first="2024-01", last="2024-12")],
            coverage=self.COVERED_PVG, requested={"date": "2026-03-15"})
        self.assertEqual((assessment["level"], assessment["evidence"]), ("historical_observation", "observed_in_window"))
        self.assertEqual(assessment["currentService"], "unknown")
        self.assertIn("the schedule does not cover the requested date", assessment["reasons"])

    def test_a_reverse_leg_another_airport_or_a_marketing_relation_never_establishes_a_route(self):
        candidate = {"code": "SHA", "origin": "PVG", "km": 33}
        for entry, expected in ((self.observation("SHA->PVG"), "a SHA->PVG leg does not establish PVG->SHA"),
                                (self.observation("PVG->NGB"), "a PVG->NGB leg does not establish PVG->SHA")):
            with self.subTest(entry["direction"]):
                assessment = availability_assessment(candidate, [entry], coverage=self.COVERED_PVG)
                self.assert_only_geography(assessment, "no_operation_observed")
                self.assertIn(expected, assessment["reasons"])
        marketing = dict(self.observation("PVG->SHA"), kind="marketing_relationship")
        self.assert_only_geography(availability_assessment(candidate, [marketing], coverage=self.COVERED_PVG),
                                   "no_operation_observed")

    def test_only_a_valid_published_schedule_for_the_date_and_operator_is_scheduled_service(self):
        candidate = {"code": "SHA", "origin": "PVG", "km": 33}
        requested = {"date": "2026-03-15"}
        valid = availability_assessment(candidate, [self.schedule("PVG->SHA")], coverage=self.COVERED_PVG, requested=requested)
        self.assertEqual((valid["level"], valid["evidence"], valid["explorationOnly"]),
                         ("published_schedule", "scheduled", False))
        self.assertEqual((valid["currentService"], valid["service"]), ("scheduled", "scheduled"))
        self.assertEqual({key: valid[key] for key in ("seat", "fare", "assignedAircraft")},
                         {"seat": "unknown", "fare": "unknown", "assignedAircraft": "unknown"})
        # Stale for the requested date, with no requested date, or naming no operator: not a route.
        for entry, requested_none in ((self.schedule("PVG->SHA", first="2024-01", last="2024-12"), requested),
                                      (self.schedule("PVG->SHA"), None),
                                      (self.schedule("PVG->SHA", operators=()), requested)):
            with self.subTest(str(entry["window"]) + str(requested_none)):
                assessment = availability_assessment(candidate, [entry], coverage=self.COVERED_PVG, requested=requested_none)
                self.assert_only_geography(assessment, "no_operation_observed")

    def test_a_valid_schedule_that_does_not_operate_the_pair_is_evidence_of_no_operation(self):
        candidate = {"code": "SHA", "origin": "PVG", "km": 33}
        assessment = availability_assessment(candidate, [self.schedule("PVG->SHA", operated=False)],
                                             coverage=self.COVERED_PVG, requested={"date": "2026-03-15"})
        self.assert_only_geography(assessment, "scheduled_not_operated")
        # Two valid schedules that disagree cannot be read either way.
        conflicting = availability_assessment(candidate, [self.schedule("PVG->SHA"), self.schedule("PVG->SHA", operated=False)],
                                              coverage=self.COVERED_PVG, requested={"date": "2026-03-15"})
        self.assertEqual((conflicting["level"], conflicting["evidence"], conflicting["currentService"]),
                         ("unknown_or_conflicting", "conflicting", "unknown"))

    def test_evidence_of_another_airline_or_without_passenger_service_is_not_a_route_for_the_mission(self):
        candidate = {"code": "SHA", "origin": "PVG", "km": 33}
        other_airline = availability_assessment(candidate, [self.observation("PVG->SHA", operators=("MU",))],
                                                coverage=self.COVERED_PVG, requested={"airline": "CA"})
        self.assert_only_geography(other_airline, "no_operation_observed")
        self.assertIn("does not apply to airline CA", other_airline["reasons"][0])
        cargo = availability_assessment(candidate, [self.observation("PVG->SHA", passenger=False)], coverage=self.COVERED_PVG)
        self.assertEqual((cargo["level"], cargo["evidence"], cargo["explorationOnly"]),
                         ("unknown_or_conflicting", "operation_without_passenger_service", False))
        self.assertEqual(cargo["currentService"], "unknown")

    def test_the_levels_are_ordered_strongest_first(self):
        self.assertEqual(AVAILABILITY_LEVELS[0], "published_schedule")
        self.assertEqual(AVAILABILITY_LEVELS[-1], "geographic_candidate")

    def test_ranking_groups_by_evidence_level_and_keeps_distance_for_ties(self):
        def candidate(code, km, level, verdict="eligible", observed=None):
            item = {"code": code, "origin": "PVG", "km": km, "observed": observed,
                    "verdict": {"verdict": verdict, "reasons": []}}
            if level:
                item["availability"] = {"level": level}
            return item
        near = candidate("SHA", 33, "geographic_candidate")
        route = candidate("NGB", 220, "historical_observation", observed={"segments": 2})
        conflict = candidate("HGH", 170, "unknown_or_conflicting")
        unassessed = candidate("SZX", 1200, None)
        violated = candidate("WUX", 60, "published_schedule", verdict="ineligible")
        # Strongest evidence first; a violated hard constraint stays last; a
        # near airport with no route evidence no longer outranks a route.
        self.assertEqual([item["code"] for item in rank_by_evidence(
            [near, unassessed, violated, route, conflict])], ["NGB", "HGH", "SHA", "SZX", "WUX"])
        ties = [candidate("B", 200, "geographic_candidate"), candidate("A", 100, "geographic_candidate")]
        self.assertEqual([item["code"] for item in rank_by_evidence(ties)], ["A", "B"])

    def test_scoped_observations_come_only_from_the_stored_bucket(self):
        dataset = {"id": "bts-t100-intl", "semantics": "observed", "scope": "US-touching international segments"}
        observed = {"segments": 2, "firstMonth": "2026-01", "lastMonth": "2026-06", "carriers": ["MU"]}
        entry = scoped_observations({"code": "SHA", "origin": "PVG", "observed": observed}, dataset)
        self.assertEqual(len(entry), 1)
        self.assertEqual((entry[0]["kind"], entry[0]["direction"], entry[0]["operators"]),
                         ("historical_observation", "PVG->SHA", ["MU"]))
        self.assertEqual((entry[0]["source"]["id"], entry[0]["window"]),
                         ("bts-t100-intl", {"first": "2026-01", "last": "2026-06"}))
        self.assertEqual(scoped_observations({"code": "SHA", "origin": "PVG", "observed": {}}, dataset), [])
        self.assertEqual(scoped_observations({"code": "SHA", "origin": "PVG"}, dataset), [])
    def test_the_reason_names_a_window_without_a_gap_as_a_range(self):
        coverage = dict(self.COVERED, months=["2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-09"])
        reason = availability_assessment({"code": "LHR", "origin": "JFK", "km": 5540}, coverage=coverage)["reasons"][-1]
        self.assertTrue(reason.endswith("no passenger segment to LHR was observed in 2026-04 to 2026-09"), reason)

    def test_the_reason_lists_a_window_with_a_gap_month_by_month(self):
        candidate = {"code": "LHR", "origin": "JFK", "km": 5540}
        coverage = dict(self.COVERED, months=["2026-04", "2026-09"])
        reason = availability_assessment(candidate, coverage=coverage)["reasons"][-1]
        self.assertTrue(reason.endswith("was observed in 2026-04, 2026-09"), reason)
        # One month is named alone; no month leaves the window unnamed.
        single = availability_assessment(candidate, coverage=dict(coverage, months=["2026-04"]))["reasons"][-1]
        none = availability_assessment(candidate, coverage=dict(coverage, months=[]))["reasons"][-1]
        self.assertTrue(single.endswith("was observed in 2026-04"), single)
        self.assertTrue(none.endswith("was observed in the window"), none)
