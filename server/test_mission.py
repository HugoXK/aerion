"""Contract tests for the Mission DSL and the aviation domain primitives.

Author: HugoXK. Python standard library only.
"""
import json
import unittest
from pathlib import Path

from mission import (
    AVAILABILITY_LEVELS,
    RELAXABLE_KINDS,
    UNIT_BY_KIND,
    MissionError,
    annotate_claims,
    availability_assessment,
    build_claims,
    candidate_verdict,
    compare_replan,
    compile_mission,
    confirmed_visited,
    constraint_checks,
    constraint_mutations,
    eligibility,
    explain_blocker,
    near_miss_band,
    near_miss_band_width,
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


class BlockerExplanationTests(unittest.TestCase):
    """The blocker adapter of #230: pure, keyed by constraint id, one change only."""

    BRIEF = {"title": "Find a 787-10 route from New York", "origins": ["JFK"], "maxKm": 5000,
             "targetVariant": "B78X", "targetAirline": "BA", "cabin": "J", "notes": "Somewhere in Europe"}

    @staticmethod
    def constraint(identifier, kind, op, value):
        return {"id": identifier, "kind": kind, "op": op, "value": value, "hard": True, "provenance": "explicit"}

    def explain(self, brief, candidate, mission=None, extra=()):
        brief = dict(brief)
        compiled = mission or compile_mission(dict(brief))
        if extra:
            compiled = validate_mission(dict(compiled, constraints=list(compiled["constraints"]) + list(extra)))
        return explain_blocker(compiled, constraint_checks(compiled, candidate), candidate, brief), compiled

    @staticmethod
    def status(mission, candidate, kind):
        return next(check for check in constraint_checks(mission, candidate) if check["kind"] == kind)["status"]

    def test_a_distance_near_miss_proposes_the_smallest_boundary_at_which_the_check_passes(self):
        candidate = {"code": "LHR", "origin": "JFK", "km": 6119.4}
        explanation, mission = self.explain(self.BRIEF, candidate)
        self.assertEqual((explanation["verdict"], explanation["candidateCode"]), ("ineligible", "LHR"))
        blocker = explanation["blocker"]
        self.assertEqual((blocker["constraintId"], blocker["kind"], blocker["op"]), ("distance", "distance", "lte"))
        self.assertEqual((blocker["hard"], blocker["provenance"], blocker["status"]),
                         (True, "explicit", "violated"))
        self.assertEqual((blocker["value"], blocker["reason"]), (5000, "great-circle distance is 6119.4 km"))
        self.assertEqual(blocker["adjustment"],
                         {"field": "maxKm", "unit": "km", "from": 5000, "to": 6120, "boundary": "inclusive"})
        self.assertEqual(explanation["proposedBrief"], dict(self.BRIEF, maxKm=6120))
        self.assertEqual(explanation["changed"], {"field": "maxKm", "constraintId": "distance"})
        self.assertEqual([(item["constraintId"], item["status"]) for item in explanation["remainingBlockers"]],
                         [("aircraft", "unknown"), ("airline", "unknown"), ("cabin", "unknown")])
        self.assertEqual(explanation["remainingCount"], 3)
        self.assertIsNone(explanation["verification"])
        self.assertIsNone(explanation["conflict"])
        # The brief and the mission the report was built from are not touched.
        self.assertEqual(self.BRIEF["maxKm"], 5000)
        self.assertEqual(self.status(mission, candidate, "distance"), "violated")
        # 6120 is the smallest integer limit at which the same check passes.
        self.assertEqual(self.status(compile_mission(explanation["proposedBrief"]), candidate, "distance"), "satisfied")
        shorter = compile_mission(dict(self.BRIEF, maxKm=6119))
        self.assertEqual(self.status(shorter, candidate, "distance"), "violated")

    def test_an_unknown_price_is_a_verification_request_and_never_an_adjustment(self):
        brief = {"title": "Any route under a budget", "origins": ["JFK"], "maxKm": 5000, "budget": 900}
        explanation, _ = self.explain(brief, {"code": "LHR", "origin": "JFK", "km": 4500})
        self.assertEqual(explanation["verdict"], "needs_verification")
        self.assertIsNone(explanation["blocker"])
        self.assertEqual(explanation["verification"],
                         {"constraintId": "budget", "kind": "budget", "reason": "no fare data is available"})
        self.assertEqual((explanation["proposedBrief"], explanation["changed"], explanation["conflict"]),
                         (None, None, None))
        self.assertEqual((explanation["remainingBlockers"], explanation["remainingCount"]), ([], 0))

    def test_an_unknown_check_never_gets_an_adjustment(self):
        date = self.constraint("date", "date", "between", {"from": "2026-01-01", "to": "2026-01-31"})
        cases = [({"targetVariant": "B78X"}, None, "aircraft"),
                 ({"targetAirline": "BA"}, None, "airline"),
                 ({"cabin": "J"}, None, "cabin"),
                 ({}, [date], "date")]
        for fields, extra, kind in cases:
            with self.subTest(kind=kind):
                brief = {"title": "Proof first", "origins": ["JFK"], "maxKm": 5000, **fields}
                explanation, _ = self.explain(brief, {"code": "LHR", "origin": "JFK", "km": 4500}, extra=extra)
                self.assertEqual((explanation["verdict"], explanation["verification"]["kind"]),
                                 ("needs_verification", kind))
                self.assertIsNone(explanation["blocker"])
                self.assertIsNone(explanation["proposedBrief"])

    def test_two_blockers_return_the_first_in_mission_order_and_name_the_rest(self):
        brief = dict(self.BRIEF, destination=["LHR"])
        candidate = {"code": "CDG", "origin": "JFK", "km": 5837.1}
        explanation, mission = self.explain(brief, candidate)
        self.assertEqual(explanation["blocker"]["constraintId"], "distance")
        self.assertEqual([(item["constraintId"], item["status"]) for item in explanation["remainingBlockers"]],
                         [("destination", "violated"), ("aircraft", "unknown"), ("airline", "unknown"),
                          ("cabin", "unknown")])
        self.assertEqual(explanation["remainingCount"], 4)
        # Deterministic, and serialisable the way the report stores it.
        again, _ = self.explain(brief, candidate)
        self.assertEqual(explanation, again)
        self.assertEqual(json.loads(json.dumps(explanation)), explanation)
        # The destination is protected: only the distance changes.
        rebuilt = compile_mission(explanation["proposedBrief"])
        self.assertEqual(constraint_mutations(mission, rebuilt),
                         [{"constraintId": "distance", "kind": "distance", "change": "value",
                           "before": mission["constraints"][1], "after": rebuilt["constraints"][1]}])

    def test_a_rebuild_that_changes_more_than_the_keyed_constraint_withholds_the_proposal(self):
        # Signed reading of design rule 4 (Aerion Lead): the proposal is
        # withheld as a whole when any other constraint would change.
        budget = self.constraint("budget", "budget", "lte", 900)
        candidate = {"code": "LHR", "origin": "JFK", "km": 6119.4}
        explanation, mission = self.explain(self.BRIEF, candidate, extra=[budget])
        self.assertEqual(explanation["blocker"]["constraintId"], "distance")
        changes = constraint_mutations(mission, compile_mission(dict(self.BRIEF, maxKm=6120)))
        self.assertEqual([change["change"] for change in changes], ["value", "removed"])
        self.assertEqual(changes[1]["constraintId"], "budget")
        self.assertIsNone(explanation["blocker"]["adjustment"])
        self.assertEqual((explanation["proposedBrief"], explanation["changed"]), (None, None))
        # A rebuild that would add a constraint is withheld the same way. The
        # stored mission has the brief's distance, so this is not a conflict.
        brief = dict(self.BRIEF, maxKm=6000)
        without_cabin = compile_mission({key: value for key, value in brief.items() if key != "cabin"})
        explanation, _ = self.explain(brief, candidate, mission=without_cabin)
        self.assertIsNone(explanation["conflict"])
        self.assertEqual(explanation["blocker"]["constraintId"], "distance")
        self.assertIsNone(explanation["blocker"]["adjustment"])
        self.assertEqual((explanation["proposedBrief"], explanation["changed"]), (None, None))

    def test_conflicting_sources_are_named_and_nothing_is_proposed(self):
        candidate = {"code": "LHR", "origin": "JFK", "km": 6119.4}
        mission = compile_mission(dict(self.BRIEF, maxKm=5000))
        explanation, _ = self.explain(dict(self.BRIEF, maxKm=4000), candidate, mission=mission)
        self.assertEqual(explanation["conflict"], {"field": "maxKm", "briefValue": 4000, "missionValue": 5000})
        self.assertIsNone(explanation["blocker"]["adjustment"])
        self.assertEqual((explanation["proposedBrief"], explanation["changed"]), (None, None))
        # A brief that does not compile has no determinable distance.
        explanation = explain_blocker(mission, constraint_checks(mission, candidate), candidate, {"origins": ["JFK"]})
        self.assertEqual(explanation["conflict"], {"field": "maxKm", "briefValue": None, "missionValue": 5000})
        self.assertEqual((explanation["proposedBrief"], explanation["blocker"]["adjustment"]), (None, None))

    def test_no_alternative_within_the_accepted_range_gives_no_adjustment(self):
        candidate = {"code": "SYD", "origin": "JFK", "km": 20000.5}
        explanation, mission = self.explain(self.BRIEF, candidate)
        self.assertEqual(explanation["blocker"]["constraintId"], "distance")
        self.assertEqual((explanation["blocker"]["adjustment"], explanation["proposedBrief"]), (None, None))
        # The largest accepted distance still gets one.
        explanation, _ = self.explain(self.BRIEF, dict(candidate, km=20000))
        self.assertEqual(explanation["blocker"]["adjustment"]["to"], 20000)
        # A missing distance is never turned into a number.
        checks = constraint_checks(mission, candidate)
        explanation = explain_blocker(mission, checks, dict(candidate, km=None), self.BRIEF)
        self.assertIsNone(explanation["blocker"]["adjustment"])
        self.assertIsNone(explanation["proposedBrief"])

    def test_units_are_never_mixed_and_only_distance_is_relaxable(self):
        candidate = {"code": "LHR", "origin": "JFK", "km": 6119.4, "distanceMiles": 3802.9, "distanceKm": 100}
        explanation, _ = self.explain(self.BRIEF, candidate)
        adjustment = explanation["blocker"]["adjustment"]
        self.assertEqual((adjustment["unit"], adjustment["from"], adjustment["to"]), ("km", 5000, 6120))
        self.assertEqual(explanation["proposedBrief"]["maxKm"], 6120)
        # Adding a relaxable kind is a contract change and needs its own sign-off.
        self.assertEqual((RELAXABLE_KINDS, UNIT_BY_KIND), (("distance",), {"distance": "km"}))

    def test_a_non_relaxable_blocker_names_the_constraint_and_proposes_nothing(self):
        explanation, _ = self.explain(self.BRIEF, {"code": "LHR", "origin": "EWR", "km": 5540})
        self.assertEqual((explanation["blocker"]["constraintId"], explanation["blocker"]["op"]), ("origin", "in"))
        self.assertEqual((explanation["blocker"]["adjustment"], explanation["proposedBrief"]), (None, None))

    def test_an_eligible_candidate_has_nothing_to_explain(self):
        brief = {"title": "Anywhere within reach", "origins": ["JFK"], "maxKm": 5000}
        explanation, _ = self.explain(brief, {"code": "BOS", "origin": "JFK", "km": 300})
        self.assertEqual(explanation["verdict"], "eligible")
        self.assertEqual((explanation["blocker"], explanation["verification"], explanation["remainingCount"],
                          explanation["proposedBrief"], explanation["conflict"]), (None, None, 0, None, None))

    def test_constraint_mutations_lists_every_change_by_constraint_id(self):
        before = compile_mission(dict(self.BRIEF))
        after = compile_mission(dict(self.BRIEF, maxKm=6120, cabin=None, budget=900, destination=["LHR"]))
        changes = constraint_mutations(before, after)
        self.assertEqual([(change["constraintId"], change["change"]) for change in changes],
                         [("distance", "value"), ("destination", "added"), ("budget", "added"), ("cabin", "removed")])
        self.assertEqual((changes[0]["before"]["value"], changes[0]["after"]["value"]), (5000, 6120))
        self.assertEqual((changes[-1]["before"]["kind"], changes[-1]["after"]), ("cabin", None))
        self.assertEqual(constraint_mutations(before, compile_mission(dict(self.BRIEF))), [])
        # A constraint that turns soft is a change too.
        softened = validate_mission(dict(before, constraints=[
            dict(item, hard=False) if item["id"] == "cabin" else item for item in before["constraints"]]))
        self.assertEqual([(change["constraintId"], change["change"]) for change in constraint_mutations(before, softened)],
                         [("cabin", "value")])

    def test_compare_replan_reports_each_outcome_by_candidate_code_and_constraint_id(self):
        blocked = {"id": "distance", "kind": "distance", "hard": True, "status": "violated",
                   "reason": "great-circle distance is 6119.4 km", "value": 5000}

        def check(code, status):
            return {"candidateCode": code, "id": "distance", "kind": "distance", "hard": True, "status": status,
                    "reason": "great-circle distance is 6119.4 km", "value": 6120}

        proof = {"candidateCode": "LHR", "id": "aircraft", "kind": "aircraft", "hard": True,
                 "status": "unknown", "reason": "no stored evidence can decide this constraint"}
        self.assertEqual(compare_replan(blocked, [check("LHR", "satisfied")], "LHR"),
                         {"candidateCode": "LHR", "constraintId": "distance",
                          "before": {"status": "violated", "reason": "great-circle distance is 6119.4 km"},
                          "after": {"status": "satisfied", "reason": "great-circle distance is 6119.4 km"},
                          "outcome": "qualifies"})
        self.assertEqual(compare_replan(blocked, [check("LHR", "violated")], "LHR")["outcome"], "still_blocked")
        self.assertEqual(compare_replan(blocked, [check("LHR", "satisfied"), proof], "LHR")["outcome"],
                         "needs_verification")
        absent = compare_replan(blocked, [check("CDG", "satisfied")], "LHR")
        self.assertEqual((absent["outcome"], absent["after"]), ("not_in_new_plan", None))
        # Another candidate's checks are never read as this one's.
        mixed = [check("CDG", "violated"), check("LHR", "satisfied")]
        self.assertEqual(compare_replan(blocked, mixed, "LHR")["outcome"], "qualifies")
        # The explanation's blocker is accepted as the stored check, and one
        # candidate's own list carries no candidate code.
        self.assertEqual(compare_replan({"constraintId": "distance", "status": "violated", "reason": "r"},
                                        [check("LHR", "satisfied")], "LHR")["outcome"], "qualifies")
        own = [{key: value for key, value in check("LHR", "satisfied").items() if key != "candidateCode"}]
        self.assertEqual(compare_replan(blocked, own, "LHR")["outcome"], "qualifies")


class NearMissBandTests(unittest.TestCase):
    """The near-miss band (#407): large, unvisited airports just beyond an explicit distance limit."""

    LIMIT = 1000

    def setUp(self):
        # Airport rows sit on a number line and the test distance is the
        # difference of their first coordinates, so a boundary is hit exactly.
        self.airports = {}
        self.origins = ["AAA"]
        self.at("AAA", 0)

    def at(self, code, position, kind="large_airport"):
        row = [code, code + " Airport", position, 0.0, "Testland", kind]
        self.airports[code] = row
        return row

    @staticmethod
    def distance(a, b):
        return abs(a[2] - b[2])

    @staticmethod
    def limit(value, op="lte", provenance="explicit"):
        return [{"id": "distance", "kind": "distance", "op": op, "value": value,
                 "hard": True, "provenance": provenance}]

    def band(self, constraints=None, origins=None, visited=()):
        return near_miss_band(self.airports, self.origins if origins is None else origins, set(visited),
                              self.limit(self.LIMIT) if constraints is None else constraints, self.distance)

    def test_the_band_starts_after_the_limit_and_ends_at_its_width(self):
        for code, position in [("IN99", 999), ("AT00", 1000), ("IN01", 1001), ("AT10", 1100), ("OUT1", 1101)]:
            self.at(code, position)
        # 1000 km is still inside the limit; 1100 km, a tenth beyond it, is the last near miss.
        self.assertEqual([row["code"] for row in self.band()], ["IN01", "AT10"])

    def test_the_band_is_a_tenth_of_the_limit_rounded_up_and_capped_at_250_km(self):
        self.assertEqual([near_miss_band_width(limit) for limit in (101, 1000, 2500, 3000, 20000)],
                         [11, 100, 250, 250, 250])
        # 101 km: the rounded-up width of 11 km admits 112 km and refuses 113 km.
        self.at("L112", 112)
        self.at("L113", 113)
        self.assertEqual([row["code"] for row in self.band(self.limit(101))], ["L112"])
        # 3000 km: a tenth would be 300 km; the band stops 250 km beyond the limit.
        self.at("L3250", 3250)
        self.at("L3251", 3251)
        self.assertEqual([row["code"] for row in self.band(self.limit(3000))], ["L3250"])

    def test_a_near_miss_beyond_the_largest_accepted_distance_is_dropped(self):
        # 19900 + 250 reaches past MAX_DISTANCE_KM; no brief can admit more than that.
        self.at("L20000", 20000)
        self.at("L20001", 20001)
        self.assertEqual([row["code"] for row in self.band(self.limit(19900))], ["L20000"])

    def test_at_most_three_near_misses_are_kept_nearest_first_then_by_code(self):
        for code, position in [("IN99", 980), ("L1050", 1050), ("L1020", 1020), ("Z1020", 1020), ("L1090", 1090)]:
            self.at(code, position)
        # Four airports lie in the band. The nearest three are kept, the equally
        # far ones in code order; L1090 is neither listed nor counted.
        self.assertEqual([row["code"] for row in self.band()], ["L1020", "Z1020", "L1050"])
        self.assertEqual(len(self.band()), 3)

    def test_only_large_unvisited_airports_enter_the_band(self):
        self.at("L1050", 1050)
        self.at("M1080", 1080, kind="medium_airport")
        self.at("L1070", 1070)
        self.at("L1060", 1060)
        # A confirmed passenger experience proves a visit; a scheduled leg does not.
        visited = confirmed_visited([{"from": "AAA", "to": "L1070", "status": "flown"},
                                     {"from": "AAA", "to": "L1060", "status": "scheduled"}])
        self.assertEqual([row["code"] for row in self.band(visited=visited)], ["L1050", "L1060"])

    def test_a_near_miss_is_measured_from_the_nearest_origin_and_is_never_an_origin(self):
        self.at("BBB", 1000)
        self.at("L2050", 2050)
        self.at("L1105", 1105)
        # L2050 is 2050 km from AAA but 1050 km from BBB, so it is a near miss of BBB.
        # L1105 is 1105 km from AAA but 105 km from BBB, so it is inside the limit.
        self.assertEqual([(row["code"], row["origin"], row["km"]) for row in self.band(origins=["AAA", "BBB"])],
                         [("L2050", "BBB", 1050)])
        self.assertEqual(self.band(origins=[]), [])

    def test_no_band_without_an_explicit_distance_upper_limit(self):
        self.at("L1050", 1050)
        origin_only = [{"id": "origin", "kind": "origin", "op": "in", "value": ["AAA"],
                        "hard": True, "provenance": "explicit"}]
        cases = [[],
                 self.limit(1000, provenance="default"),
                 self.limit(1000, provenance="inferred"),
                 self.limit(1000, op="gte"),
                 self.limit(1000, op="between"),
                 self.limit(1000.5),
                 self.limit(True),
                 origin_only]
        for constraints in cases:
            with self.subTest(constraints=constraints):
                self.assertEqual(self.band(constraints), [])
        self.assertEqual(near_miss_band(self.airports, self.origins, set(), None, self.distance), [])

    def test_every_compiled_mission_carries_an_explicit_distance_limit(self):
        # Known limit, recorded on purpose: compile_mission marks the distance
        # constraint explicit even when maxKm took its default of 5000, so every
        # freshly compiled mission has a band, capped at three airports.
        self.at("L5050", 5050)
        self.at("L5251", 5251)
        mission = compile_mission({"title": "Default distance", "origins": ["AAA"]})
        distance = next(item for item in mission["constraints"] if item["kind"] == "distance")
        self.assertEqual((distance["op"], distance["value"], distance["provenance"]), ("lte", 5000, "explicit"))
        rows = near_miss_band(self.airports, ["AAA"], set(), mission["constraints"], self.distance)
        self.assertEqual([row["code"] for row in rows], ["L5050"])

    def test_a_near_miss_row_has_the_fields_of_an_in_range_candidate_and_its_own_reason(self):
        self.at("L1050", 1050)
        before = json.loads(json.dumps(self.airports))
        self.assertEqual(self.band(), [{"code": "L1050", "name": "L1050 Airport", "country": "Testland",
                                        "origin": "AAA", "km": 1050, "reason": "未到访的大型机场，略超出研究距离上限",
                                        "aircraft": "unknown", "schedule": "unknown", "price": "unknown"}])
        self.assertEqual(self.airports, before)
