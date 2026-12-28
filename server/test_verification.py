"""Unit tests for the flight verification engine: no network, no product provider.

The provider in this file exists only here. It answers from a fake opener, so
nothing leaves the machine, and the engine is the thing under test: identity
before facts, six separate dimensions, evidence behind every conclusion, a
proposal that never overwrites the traveller, and unknown that stays unknown.

Author: HugoXK. Python standard library only.
"""
import copy
import datetime as dt
import json
import unittest
import urllib.error
from unittest import mock

import schema_runtime
import verification
from aviation_tools import AviationToolRegistry, Egress, ToolError, UNSUPPORTED
from test_aviation_tools import FULL_COVERAGE, PUBLIC, Clock, FakeResponse, empty_archive, resolver_for

WS = "ws_a"
TRAVELLER = "mem_a"
NOW = dt.datetime(2026, 12, 18, tzinfo=dt.timezone.utc)
NOW_TS = NOW.timestamp()
TOOLS = ("search_flight_candidates", "get_flight_occurrence", "resolve_codeshare", "get_actual_aircraft",
         "get_aircraft_registration")

LEG = {"id": "f1", "date": "2026-03-14", "from": "PVG", "to": "SFO", "marketingCarrier": "MU",
       "flightNumber": "MU5101", "status": "flown", "revision": 2}
OCCURRENCE = {"flightNumber": "MU5101", "date": "2026-03-14", "origin": "PVG", "destination": "SFO",
              "marketingCarrier": "MU", "operatingCarrier": "CA", "status": "arrived",
              "scheduledDeparture": "2026-03-14T13:00:00+00:00"}
CODESHARE = {"operatingCarrier": "CA", "operatingFlightNumber": "CA981", "basis": "the operator's own schedule"}
AIRCRAFT = {"aircraftType": "B789", "registration": "B-1234", "basis": "observed at the gate"}
REGISTRATION = {"registration": "B-1234", "aircraftType": "B789", "observedAt": "2026-03-14T13:05:00+00:00"}


def answers(**overrides):
    table = {
        "search_flight_candidates": {"candidates": [dict(OCCURRENCE)]},
        "get_flight_occurrence": {"occurrence": dict(OCCURRENCE)},
        "resolve_codeshare": dict(CODESHARE),
        "get_actual_aircraft": dict(AIRCRAFT),
        "get_aircraft_registration": dict(REGISTRATION),
    }
    for tool, value in overrides.items():
        if value is None:
            table.pop(tool, None)
        else:
            table[tool] = value
    return table


class Opener:
    """Answers one tool from a table; a tool that is not in the table fails."""

    def __init__(self, table=None, error=None):
        self.table = dict(table or {})
        self.error = error
        self.requests = []

    def open(self, request, timeout=None):
        self.requests.append(request)
        if self.error is not None:
            raise self.error
        tool = request.full_url.split("/v1/")[1].split("?")[0]
        if tool not in self.table:
            raise urllib.error.HTTPError(request.full_url, 404, "no answer", {}, None)
        return FakeResponse(json.dumps(self.table[tool]).encode("utf-8"))


class ScriptedProvider:
    """A provider that exists only in this file."""

    id = "scripted"
    allowed_hosts = ("api.fixture.example",)

    def __init__(self, refuse=(), tools=TOOLS, coverage=None):
        self.refuse = set(refuse)
        self.tools_value = tuple(tools)
        self.coverage_value = dict(coverage or FULL_COVERAGE)
        self.calls = []

    def tools(self):
        return self.tools_value

    def coverage(self):
        return self.coverage_value

    def health(self):
        return {"status": "ok", "detail": "scripted"}

    def request(self, tool, payload):
        self.calls.append((tool, payload))
        if tool in self.refuse:
            raise ToolError(UNSUPPORTED, "the provider does not cover this request", {"tool": tool})
        return {"url": "https://api.fixture.example/v1/%s?tool=%s" % (tool, tool), "headers": {}, "body": None}

    def parse(self, tool, raw):
        return json.loads(raw.decode("utf-8"))


def build(provider=None, opener=None, enable=True, now=NOW_TS):
    registry = AviationToolRegistry(clock=Clock(), now=lambda: now,
                                    egress=Egress(opener=opener or Opener(answers()), resolver=resolver_for(PUBLIC)))
    if provider is not None:
        registry.register(provider)
        if enable:
            registry.enable(WS, TRAVELLER, provider.id)
    return registry


def run(registry, leg=None, legs=None, **options):
    return verification.verify(registry, LEG if leg is None else leg, WS, TRAVELLER, legs=legs, now=NOW, **options)


def strip(report):
    """A report without the one field that moves with the clock."""
    return {key: value for key, value in report.items() if key != "generatedAt"}


def without_cache_flag(report):
    """A report in which every call looks as if it had just been made."""
    clone = copy.deepcopy(strip(report))
    for call in clone["calls"]:
        call["cached"] = False
    return clone


class AbstentionTests(unittest.TestCase):
    def test_no_provider_abstains_without_a_single_call(self):
        opener = Opener(answers())
        report = run(build(opener=opener))
        self.assertEqual(report["outcome"], verification.ABSTAINED)
        self.assertEqual(report["calls"], [])
        self.assertEqual(opener.requests, [])
        self.assertEqual(report["resolution"]["state"], "unchecked")
        for name in verification.DIMENSIONS:
            self.assertEqual(report["dimensions"][name]["state"], verification.UNKNOWN)
            self.assertIsNone(report["dimensions"][name]["value"])
        self.assertEqual({row["reason"] for row in report["unknowns"]}, {"not_configured"})
        self.assertEqual(report["proposals"], [])
        self.assertIsNone(report["changeSet"])
        self.assertEqual(report["assertions"], [])

    def test_a_provider_the_traveller_did_not_enable_makes_no_call(self):
        opener = Opener(answers())
        report = run(build(ScriptedProvider(), opener=opener, enable=False))
        self.assertEqual(opener.requests, [])
        self.assertEqual(report["calls"], [])
        self.assertEqual({row["code"] for row in report["abstentions"]}, {"not_enabled"})
        self.assertEqual(report["outcome"], verification.UNRESOLVED)
        self.assertEqual(report["resolution"]["state"], "unconfirmed")
        for name in verification.DIMENSIONS:
            self.assertEqual(report["dimensions"][name]["state"], verification.UNKNOWN)

    def test_a_provider_failure_leaves_every_dimension_unknown(self):
        opener = Opener(answers(), error=urllib.error.URLError("connection refused"))
        report = run(build(ScriptedProvider(), opener=opener))
        self.assertEqual(report["calls"], [])
        self.assertIn("provider_unavailable", {row["code"] for row in report["abstentions"]})
        for name in verification.DIMENSIONS:
            self.assertEqual(report["dimensions"][name]["state"], verification.UNKNOWN)

    def test_a_tool_the_provider_refuses_leaves_its_dimension_unknown(self):
        registry = build(ScriptedProvider(refuse={"get_aircraft_registration", "resolve_codeshare"}),
                         opener=Opener(answers(get_actual_aircraft={"aircraftType": "B789",
                                                                    "basis": "the operator's dispatch record"})))
        report = run(registry)
        self.assertEqual(report["dimensions"]["registration"]["state"], verification.UNKNOWN)
        self.assertEqual(report["dimensions"]["operating_carrier"]["state"], verification.VERIFIED)
        self.assertEqual(report["dimensions"]["operating_carrier"]["value"], "CA")
        # The occurrence itself states both carriers, so this is a codeshare;
        # what the refused tool would have added is the operator's own number.
        self.assertEqual(report["codeshare"]["operatedBy"], "CA")
        self.assertIsNone(report["codeshare"]["operatingFlightNumber"])
        self.assertNotIn("registration", [item["field"] for item in report["proposals"]])
        self.assertIn("unsupported", {row["code"] for row in report["abstentions"]})
        self.assertEqual([call["tool"] for call in report["calls"]], ["get_flight_occurrence", "get_actual_aircraft"])
        self.assertEqual({row["tool"] for row in report["abstentions"]},
                         {"resolve_codeshare", "get_aircraft_registration"})

    def test_a_registration_the_aircraft_tool_states_is_a_registration(self):
        registry = build(ScriptedProvider(refuse={"get_aircraft_registration"}))
        report = run(registry)
        self.assertEqual(report["dimensions"]["registration"]["state"], verification.VERIFIED)
        self.assertEqual(report["dimensions"]["registration"]["value"], "B-1234")
        self.assertEqual(report["dimensions"]["registration"]["sources"][0]["tool"], "get_actual_aircraft")


class DimensionTests(unittest.TestCase):
    def setUp(self):
        self.registry = build(ScriptedProvider())

    def test_a_codeshare_leg_is_verified_dimension_by_dimension(self):
        report = run(self.registry)
        self.assertEqual(report["outcome"], verification.COMPLETE)
        dimensions = report["dimensions"]
        self.assertEqual(dimensions["flight_exists"]["value"], "yes")
        self.assertEqual(dimensions["flight_operated"]["value"], "yes")
        self.assertEqual(dimensions["operating_carrier"]["value"], "CA")
        self.assertEqual(dimensions["registration"]["value"], "B-1234")
        self.assertEqual(dimensions["actual_type"]["value"], "B789")
        self.assertEqual(report["occurrence"]["value"], "operated")
        self.assertEqual(report["codeshare"]["ticketedOn"], "MU")
        self.assertEqual(report["codeshare"]["operatedBy"], "CA")
        self.assertEqual(report["codeshare"]["operatingFlightNumber"], "CA981")
        self.assertEqual(report["codeshare"]["label"]["en"], "Ticketed on MU, operated by CA")
        self.assertEqual(report["codeshare"]["label"]["zh"], "客票承运人 MU，实际承运 CA")
        self.assertEqual([item["field"] for item in report["proposals"]],
                         ["operatingCarrier", "registration", "aircraftActual"])
        self.assertTrue(all(item["writable"] for item in report["proposals"]))
        change_set = report["changeSet"]
        self.assertEqual(change_set["author"], "agent")
        self.assertEqual(change_set["status"], "proposed")
        self.assertEqual(len(change_set["items"]), 1)
        item = change_set["items"][0]
        self.assertEqual(item["legId"], "f1")
        self.assertEqual(item["base"], 2)
        self.assertEqual([change["field"] for change in item["changes"]],
                         ["operatingCarrier", "registration", "aircraftActual"])
        self.assertEqual(len(report["calls"]), 4)
        self.assertEqual(len(report["artifacts"]), 4)
        self.assertEqual(len(report["evidence"]), 4)
        self.assertEqual({assertion["field"] for assertion in report["assertions"]},
                         {"flight_exists", "flight_operated", "operating_carrier", "registration", "actual_type"})
        for assertion in report["assertions"]:
            self.assertEqual(assertion["verdict"], "source_verified")
            self.assertEqual(assertion["subject"], "f1")
            self.assertTrue(assertion["contentSha256"])
            self.assertTrue(set(assertion["evidenceIds"]) <= {artifact["id"] for artifact in report["artifacts"]})
        self.assertEqual(report["unknowns"], [{"dimension": "traveller_flew", "reason": "never_concluded"}])

    def test_the_engine_never_concludes_that_the_traveller_flew(self):
        report = run(self.registry)
        row = report["dimensions"]["traveller_flew"]
        self.assertEqual(row["state"], verification.UNKNOWN)
        self.assertIsNone(row["value"])
        self.assertEqual(row["evidenceIds"], [])
        self.assertNotIn("experience", [item["field"] for item in report["proposals"]])
        self.assertNotIn("status", [item["field"] for item in report["proposals"]])
        for item in report["changeSet"]["items"]:
            self.assertNotIn("experience", [change["field"] for change in item["changes"]])
            self.assertNotIn("status", [change["field"] for change in item["changes"]])

    def test_every_conclusion_cites_an_artefact_the_report_carries(self):
        report = run(self.registry)
        artifact_ids = {artifact["id"] for artifact in report["artifacts"]}
        for name in verification.DIMENSIONS:
            row = report["dimensions"][name]
            if row["state"] == verification.VERIFIED:
                self.assertTrue(row["evidenceIds"])
                self.assertTrue(set(row["evidenceIds"]) <= artifact_ids)
        for source in report["dimensions"]["registration"]["sources"]:
            self.assertIn(source["evidenceId"], artifact_ids)
            self.assertTrue(source["retrievedAt"])

    def test_a_field_the_traveller_stated_is_never_overwritten(self):
        report = run(self.registry, dict(LEG, operatingCarrier="AA"))
        row = report["dimensions"]["operating_carrier"]
        self.assertEqual(row["state"], verification.CONFLICT)
        self.assertIsNone(row["value"])
        conflict = next(item for item in report["conflicts"] if item["field"] == "operatingCarrier")
        self.assertEqual(conflict["kind"], "leg_vs_source")
        self.assertEqual(conflict["legValue"], "AA")
        self.assertEqual(conflict["sources"][0]["value"], "CA")
        self.assertEqual(conflict["proposed"]["to"], "CA")
        self.assertEqual(conflict["resolution"], "traveller")
        self.assertNotIn("operatingCarrier", [item["field"] for item in report["proposals"]])
        self.assertIsNone(report["codeshare"])
        conflicted = [assertion for assertion in report["assertions"] if assertion["verdict"] == "conflicted"]
        self.assertEqual([assertion["field"] for assertion in conflicted], ["operating_carrier"])

    def test_two_sources_that_disagree_suggest_the_answer_with_a_basis(self):
        registry = build(ScriptedProvider(), opener=Opener(answers(resolve_codeshare={
            "operatingCarrier": "MU", "basis": "the marketing carrier's own listing"})))
        report = run(registry)
        row = report["dimensions"]["operating_carrier"]
        self.assertEqual(row["state"], verification.CONFLICT)
        self.assertIsNone(row["value"])
        conflict = next(item for item in report["conflicts"] if item["field"] == "operatingCarrier")
        self.assertEqual(conflict["kind"], "source_vs_source")
        self.assertEqual(conflict["proposed"]["to"], "MU")
        self.assertIn("states a basis", conflict["proposed"]["reason"])
        self.assertIn("states a basis", conflict["reason"])
        self.assertEqual({source["value"] for source in conflict["sources"]}, {"CA", "MU"})
        stated = {source["tool"]: source["basisStated"] for source in conflict["sources"]}
        self.assertEqual(stated, {"get_flight_occurrence": False, "resolve_codeshare": True})
        self.assertNotIn("operatingCarrier", [item["field"] for item in report["proposals"]])
        self.assertEqual([assertion for assertion in report["assertions"] if assertion["verdict"] == "conflicted"], [])
        self.assertIsNone(report["codeshare"])
        self.assertTrue(verification.validate_report(report))

    def test_two_sources_without_a_stated_basis_propose_no_ranking(self):
        registry = build(ScriptedProvider(), opener=Opener(answers(resolve_codeshare={
            "operatingCarrier": "MU", "basis": ""})))
        report = run(registry)
        conflict = next(item for item in report["conflicts"] if item["field"] == "operatingCarrier")
        self.assertEqual(conflict["kind"], "source_vs_source")
        self.assertIsNone(conflict["proposed"])
        self.assertIn("neither answer states a basis", conflict["reason"])
        self.assertIn("neither answer states a basis", report["dimensions"]["operating_carrier"]["basis"])
        self.assertTrue(all(source["basisStated"] is False for source in conflict["sources"]))
        self.assertTrue(verification.validate_report(report))

    def test_two_sources_that_both_state_a_basis_propose_no_ranking(self):
        groups = [[{"value": "CA", "basisStated": True}], [{"value": "MU", "basisStated": True}]]
        preferred, why = verification.rank_source_groups(groups)
        self.assertIsNone(preferred)
        self.assertIn("both answers state a basis", why)

    def test_a_registration_conflict_prefers_the_source_that_states_a_basis(self):
        registry = build(ScriptedProvider(), opener=Opener(answers(get_actual_aircraft={
            "aircraftType": "B789", "registration": "B-9999", "basis": "observed at the gate"})))
        report = run(registry)
        conflict = next(item for item in report["conflicts"] if item["field"] == "registration")
        self.assertEqual(conflict["kind"], "source_vs_source")
        self.assertEqual(conflict["proposed"]["to"], "B-9999")
        stated = {source["tool"]: source["basisStated"] for source in conflict["sources"]}
        self.assertEqual(stated, {"get_actual_aircraft": True, "get_aircraft_registration": False})
        row = report["dimensions"]["registration"]
        self.assertEqual(row["state"], verification.CONFLICT)
        self.assertIsNone(row["value"])
        self.assertNotIn("registration", [item["field"] for item in report["proposals"]])
        self.assertTrue(verification.validate_report(report))

    def test_a_cancelled_flight_did_not_operate(self):
        registry = build(ScriptedProvider(), opener=Opener(answers(get_flight_occurrence={
            "occurrence": dict(OCCURRENCE, status="cancelled")})))
        report = run(registry)
        self.assertEqual(report["dimensions"]["flight_exists"]["value"], "yes")
        self.assertEqual(report["dimensions"]["flight_operated"]["value"], "no")
        self.assertEqual(report["occurrence"]["value"], "cancelled")
        self.assertIsNone(report["diversion"])
        conflict = next(item for item in report["conflicts"] if item["field"] == "occurrence")
        self.assertEqual(conflict["legValue"], "operated")
        self.assertEqual(conflict["proposed"]["to"], "cancelled")

    def test_a_diversion_is_reported_without_a_landing_airport(self):
        registry = build(ScriptedProvider(), opener=Opener(answers(get_flight_occurrence={
            "occurrence": dict(OCCURRENCE, status="diverted")})))
        report = run(registry)
        self.assertEqual(report["dimensions"]["flight_operated"]["value"], "yes")
        self.assertEqual(report["occurrence"]["value"], "diverted")
        self.assertTrue(report["diversion"]["diverted"])
        self.assertIn("no diverted-to airport", report["diversion"]["note"])
        self.assertNotIn("divertedTo", json.dumps(report))

    def test_a_scheduled_flight_has_not_operated_yet(self):
        registry = build(ScriptedProvider(), opener=Opener(answers(get_flight_occurrence={
            "occurrence": dict(OCCURRENCE, status="scheduled")})))
        report = run(registry)
        self.assertEqual(report["dimensions"]["flight_exists"]["value"], "yes")
        self.assertEqual(report["dimensions"]["flight_operated"]["state"], verification.UNKNOWN)
        self.assertEqual(report["occurrence"]["value"], "exists")
        self.assertIn({"dimension": "flight_operated", "reason": "schedule_only"}, report["unknowns"])

    def test_nothing_about_an_operator_is_asked_of_a_flight_that_did_not_operate(self):
        for status, operated in (("cancelled", "no"), ("scheduled", None), ("unknown", None)):
            registry = build(ScriptedProvider(), opener=Opener(answers(get_flight_occurrence={
                "occurrence": dict(OCCURRENCE, status=status)})))
            report = run(registry, dict(LEG, aircraftPlanned="A359"))
            dimensions = report["dimensions"]
            self.assertEqual(dimensions["flight_operated"]["value"], operated, status)
            for name in ("operating_carrier", "registration", "actual_type"):
                self.assertEqual(dimensions[name]["state"], verification.UNKNOWN, (status, name))
                self.assertIsNone(dimensions[name]["value"])
                self.assertIn({"dimension": name, "reason": "not_operated"}, report["unknowns"])
            self.assertEqual([call["tool"] for call in report["calls"]], ["get_flight_occurrence"], status)
            self.assertEqual(report["proposals"], [], status)
            self.assertIsNone(report["changeSet"])
            self.assertIsNone(report["codeshare"])
            self.assertIsNone(report["equipmentChange"])
            self.assertEqual(report["outcome"], verification.PARTIAL)

    def test_a_flight_whose_status_the_source_does_not_state_still_exists(self):
        registry = build(ScriptedProvider(), opener=Opener(answers(get_flight_occurrence={
            "occurrence": {key: value for key, value in OCCURRENCE.items() if key != "status"}})))
        report = run(registry)
        self.assertEqual(report["dimensions"]["flight_exists"]["value"], "yes")
        self.assertEqual(report["dimensions"]["flight_operated"]["state"], verification.UNKNOWN)
        self.assertEqual(report["occurrence"]["value"], "exists")
        self.assertEqual(len(report["calls"]), 1)

    def test_an_equipment_change_leaves_the_planned_type_alone(self):
        report = run(self.registry, dict(LEG, aircraftPlanned="A359"))
        self.assertEqual(report["dimensions"]["actual_type"]["value"], "B789")
        self.assertEqual(report["equipmentChange"], {"planned": "A359", "actual": "B789",
                                                     "evidenceIds": report["dimensions"]["actual_type"]["evidenceIds"]})
        self.assertNotIn("aircraftPlanned", [item["field"] for item in report["proposals"]])

    def test_a_registration_is_stated_only_when_a_source_states_it(self):
        registry = build(ScriptedProvider(), opener=Opener(answers(
            get_actual_aircraft={"aircraftType": "B789", "basis": "the operator's dispatch record"},
            get_aircraft_registration=None)))
        report = run(registry)
        self.assertEqual(report["dimensions"]["registration"]["state"], verification.UNKNOWN)
        self.assertEqual(report["dimensions"]["actual_type"]["value"], "B789")
        self.assertNotIn("registration", [item["field"] for item in report["proposals"]])

    def test_the_operating_carrier_may_come_from_either_tool(self):
        only_occurrence = build(ScriptedProvider(), opener=Opener(answers(resolve_codeshare=None)))
        report = run(only_occurrence)
        self.assertEqual(report["dimensions"]["operating_carrier"]["value"], "CA")
        self.assertEqual(report["dimensions"]["operating_carrier"]["sources"][0]["tool"], "get_flight_occurrence")
        only_codeshare = build(ScriptedProvider(), opener=Opener(answers(
            get_flight_occurrence={"occurrence": {key: value for key, value in OCCURRENCE.items()
                                                  if key != "operatingCarrier"}})))
        report = run(only_codeshare)
        self.assertEqual(report["dimensions"]["operating_carrier"]["value"], "CA")
        self.assertEqual(report["dimensions"]["operating_carrier"]["sources"][0]["tool"], "resolve_codeshare")


class IdentityTests(unittest.TestCase):
    def test_a_source_that_describes_another_flight_is_refused(self):
        registry = build(ScriptedProvider(), opener=Opener(answers(get_flight_occurrence={
            "occurrence": dict(OCCURRENCE, destination="LAX")})))
        report = run(registry)
        self.assertEqual(report["resolution"]["state"], "conflict")
        self.assertEqual(report["outcome"], verification.UNRESOLVED)
        for name in verification.DIMENSIONS:
            self.assertEqual(report["dimensions"][name]["state"], verification.UNKNOWN)
        conflict = next(item for item in report["conflicts"] if item["field"] == "to")
        self.assertEqual(conflict["kind"], "identity")
        self.assertEqual(conflict["legValue"], "SFO")
        self.assertEqual(conflict["sources"][0]["value"], "LAX")
        self.assertEqual(report["proposals"], [])
        self.assertIsNone(report["changeSet"])

    def test_an_answer_for_another_date_is_discarded(self):
        registry = build(ScriptedProvider(), opener=Opener(answers(get_flight_occurrence={
            "occurrence": dict(OCCURRENCE, date="2026-03-15")})))
        report = run(registry)
        self.assertIn("answer_mismatch", {row["code"] for row in report["abstentions"]})
        self.assertEqual(report["resolution"]["state"], "unconfirmed")
        for name in verification.DIMENSIONS:
            self.assertEqual(report["dimensions"][name]["state"], verification.UNKNOWN)
        self.assertEqual(report["assertions"], [])

    def test_a_record_without_a_single_fact_confirms_nothing(self):
        registry = build(ScriptedProvider(), opener=Opener(answers(
            get_flight_occurrence={"occurrence": {"flightNumber": "MU5101", "date": "2026-03-14"}},
            search_flight_candidates={"candidates": [{"flightNumber": "MU5101", "date": "2026-03-14"}]})))
        report = run(registry)
        self.assertEqual(report["resolution"]["state"], "unconfirmed")
        self.assertIn("empty_answer", {row["code"] for row in report["abstentions"]})
        for name in verification.DIMENSIONS:
            self.assertEqual(report["dimensions"][name]["state"], verification.UNKNOWN)

    def test_a_unique_candidate_resolves_the_identity(self):
        leg = {"id": "f2", "date": "2026-03-14", "from": "PVG", "to": "SFO", "marketingCarrier": "MU", "status": "flown"}
        registry = build(ScriptedProvider(), opener=Opener(answers(search_flight_candidates={"candidates": [
            {"flightNumber": "MU5102", "date": "2026-03-15", "origin": "PVG", "destination": "SFO", "marketingCarrier": "MU"},
            dict(OCCURRENCE),
            {"flightNumber": "CA981", "date": "2026-03-14", "origin": "PVG", "destination": "SFO", "marketingCarrier": "CA"},
        ]})))
        report = run(registry, leg)
        resolution = report["resolution"]
        self.assertEqual(resolution["state"], "resolved")
        self.assertEqual(resolution["chosen"]["flightNumber"], "MU5101")
        self.assertEqual(resolution["margin"], 2.0)
        self.assertEqual([row["rank"] for row in resolution["candidates"]], [1, 2, 3])
        self.assertEqual(resolution["candidates"][0]["occurrence"]["flightNumber"], "MU5101")
        self.assertTrue(resolution["candidates"][0]["autoAccepted"])
        self.assertTrue(all(row["reasons"] for row in resolution["candidates"]))
        self.assertEqual(report["dimensions"]["operating_carrier"]["value"], "CA")
        self.assertEqual([item["field"] for item in report["proposals"]],
                         ["flightNumber", "operatingCarrier", "registration", "aircraftActual"])
        search_artifact = resolution["search"] and report["calls"][0]["tool"]
        self.assertEqual(search_artifact, "search_flight_candidates")
        self.assertEqual(report["calls"][0]["sentFields"], ["carrier", "dateFrom", "dateTo", "destination", "origin"])

    def test_two_candidates_on_the_same_route_stay_ambiguous(self):
        leg = {"id": "f2", "date": "2026-03-14", "from": "PVG", "to": "SFO", "status": "flown"}
        registry = build(ScriptedProvider(), opener=Opener(answers(search_flight_candidates={"candidates": [
            dict(OCCURRENCE),
            {"flightNumber": "MU5103", "date": "2026-03-14", "origin": "PVG", "destination": "SFO", "marketingCarrier": "MU"},
        ]})))
        report = run(registry, leg)
        self.assertEqual(report["resolution"]["state"], "ambiguous")
        self.assertEqual(report["resolution"]["margin"], 0.0)
        self.assertEqual(report["outcome"], verification.UNRESOLVED)
        for name in verification.DIMENSIONS:
            self.assertEqual(report["dimensions"][name]["state"], verification.UNKNOWN)
        self.assertEqual(report["proposals"], [])
        self.assertEqual(len(report["calls"]), 1)

    def test_a_candidate_that_misses_a_stated_hint_is_not_accepted(self):
        leg = {"id": "f2", "date": "2026-03-14", "from": "PVG", "to": "SFO", "marketingCarrier": "MU", "status": "flown"}
        registry = build(ScriptedProvider(), opener=Opener(answers(search_flight_candidates={"candidates": [
            {"flightNumber": "CA981", "date": "2026-03-14", "origin": "PVG", "destination": "SFO", "marketingCarrier": "CA"},
        ]})))
        report = run(registry, leg)
        self.assertEqual(report["resolution"]["state"], "unresolved")
        self.assertFalse(report["resolution"]["candidates"][0]["eligible"])
        self.assertEqual(report["calls"][0]["tool"], "search_flight_candidates")
        self.assertEqual(len(report["calls"]), 1)

    def test_a_stated_operating_carrier_is_matched_against_the_operator_only(self):
        stated = verification.stated_facts({"id": "f2", "date": "2026-03-14", "from": "PVG", "to": "SFO",
                                            "marketingCarrier": "MU", "operatingCarrier": "CA"})
        rows, _ = verification.rank_candidates(stated, [
            {"flightNumber": "MU5101", "date": "2026-03-14", "origin": "PVG", "destination": "SFO",
             "marketingCarrier": "MU", "operatingCarrier": "CA"},
            {"flightNumber": "MU5103", "date": "2026-03-14", "origin": "PVG", "destination": "SFO",
             "marketingCarrier": "MU", "operatingCarrier": "MU"},
            {"flightNumber": "CA981", "date": "2026-03-14", "origin": "PVG", "destination": "SFO",
             "marketingCarrier": "CA", "operatingCarrier": "CA"},
            {"flightNumber": "MU5105", "date": "2026-03-14", "origin": "PVG", "destination": "SFO",
             "marketingCarrier": "MU"},
        ])
        self.assertEqual([row["occurrence"]["flightNumber"] for row in rows], ["MU5101", "MU5103", "MU5105", "CA981"])
        self.assertEqual([row["eligible"] for row in rows], [True, False, False, False])
        self.assertEqual([row["score"] for row in rows], [12.0, 11.0, 11.0, 10.0])
        self.assertEqual(verification.choose_candidate(rows, stated, 4)[1], "resolved")
        self.assertIn("operating carrier MU, not the stated CA", rows[1]["reasons"][-1])
        self.assertIn("operating carrier unknown, not the stated CA", rows[2]["reasons"][-1])
        self.assertIn("marketing carrier CA is not the stated MU", rows[3]["reasons"])

    def test_a_full_page_of_candidates_is_never_auto_accepted(self):
        leg = {"id": "f2", "date": "2026-03-14", "from": "PVG", "to": "SFO", "status": "flown"}
        candidates = [dict(OCCURRENCE, flightNumber="MU%04d" % (5101 + index)) for index in range(verification.SEARCH_LIMIT)]
        registry = build(ScriptedProvider(), opener=Opener(answers(search_flight_candidates={"candidates": candidates})))
        report = run(registry, leg)
        self.assertEqual(report["resolution"]["state"], "ambiguous")
        self.assertIn("page", report["resolution"]["reasons"][0])

    def test_a_month_hint_never_chooses_a_date(self):
        draft = {"id": "d1", "dateHint": "2026-03", "fromCandidates": ["PVG"], "toCandidates": ["SFO"],
                 "carrierHints": ["MU"], "proposedStatus": "flown"}
        registry = build(ScriptedProvider())
        report = run(registry, draft)
        self.assertEqual(report["resolution"]["state"], "unresolved")
        self.assertEqual(report["resolution"]["candidates"][0]["occurrence"]["flightNumber"], "MU5101")
        self.assertIsNone(report["changeSet"])
        self.assertEqual(report["proposals"], [])
        for name in verification.DIMENSIONS:
            self.assertEqual(report["dimensions"][name]["state"], verification.UNKNOWN)

    def test_a_draft_is_verified_but_never_promoted(self):
        draft = {"id": "d1", "dateHint": "2026-03-14", "fromCandidates": ["PVG"], "toCandidates": ["SFO"],
                 "carrierHints": ["MU"], "typeHints": ["A359"]}
        registry = build(ScriptedProvider())
        report = run(registry, draft)
        self.assertEqual(report["subject"]["kind"], "draft")
        self.assertEqual(report["resolution"]["state"], "resolved")
        self.assertEqual(report["dimensions"]["operating_carrier"]["value"], "CA")
        self.assertEqual(report["equipmentChange"]["planned"], "A359")
        self.assertIsNone(report["changeSet"])
        self.assertEqual(report["proposals"], [])
        self.assertTrue(any("promotes" in limit for limit in report["limits"]))

    def test_a_flight_number_that_exists_on_another_date_is_reported_not_used(self):
        registry = build(ScriptedProvider(), opener=Opener(answers(
            get_flight_occurrence=None,
            search_flight_candidates={"candidates": [dict(OCCURRENCE, date="2026-03-15")]})))
        report = run(registry)
        self.assertEqual(report["resolution"]["state"], "other_date")
        self.assertIn("2026-03-15", report["resolution"]["reasons"][0])
        for name in verification.DIMENSIONS:
            self.assertEqual(report["dimensions"][name]["state"], verification.UNKNOWN)
        self.assertEqual(report["proposals"], [])

    def test_a_search_confirms_a_flight_the_occurrence_tool_could_not_answer(self):
        registry = build(ScriptedProvider(), opener=Opener(answers(
            get_flight_occurrence=None,
            search_flight_candidates={"candidates": [dict(OCCURRENCE)]})))
        report = run(registry)
        self.assertEqual(report["resolution"]["state"], "stated")
        self.assertEqual(report["dimensions"]["flight_exists"]["value"], "yes")
        self.assertEqual(report["dimensions"]["flight_exists"]["sources"][0]["tool"], "search_flight_candidates")

    def test_a_collision_with_another_leg_is_not_proposed(self):
        leg = {"id": "f2", "date": "2026-03-14", "from": "PVG", "to": "SFO", "marketingCarrier": "MU", "status": "flown"}
        other = {"id": "f9", "date": "2026-03-14", "from": "PVG", "to": "SFO", "marketingCarrier": "MU",
                 "flightNumber": "MU5101", "status": "flown"}
        registry = build(ScriptedProvider())
        report = run(registry, leg, legs=[other])
        proposal = next(item for item in report["proposals"] if item["field"] == "flightNumber")
        self.assertFalse(proposal["writable"])
        self.assertIn("already records", proposal["reason"])
        changes = [change["field"] for item in report["changeSet"]["items"] for change in item["changes"]]
        self.assertNotIn("flightNumber", changes)
        self.assertEqual(changes, ["operatingCarrier", "registration", "aircraftActual"])


class BudgetTests(unittest.TestCase):
    def test_the_registry_budget_stops_the_verification(self):
        registry = build(ScriptedProvider())
        report = verification.verify(registry, LEG, WS, TRAVELLER, task="verify:f1",
                                     budget={"task": {"maxCalls": 2}}, now=NOW)
        self.assertEqual(len(report["calls"]), 2)
        self.assertIn("budget_exceeded", {row["code"] for row in report["abstentions"]})
        self.assertEqual(report["dimensions"]["flight_exists"]["state"], verification.VERIFIED)
        self.assertEqual(report["dimensions"]["registration"]["state"], verification.UNKNOWN)
        self.assertEqual(report["budget"]["task"]["calls"], 2)

    def test_the_engine_never_makes_more_calls_than_its_own_limit(self):
        registry = build(ScriptedProvider())
        with mock.patch.object(verification, "MAX_CALLS", 2):
            report = run(registry)
        self.assertEqual(len(report["calls"]), 2)
        self.assertIn("call_limit", {row["code"] for row in report["abstentions"]})
        self.assertEqual(report["budget"]["limit"], 2)

    def test_a_cached_answer_costs_nothing(self):
        registry = build(ScriptedProvider())
        first = run(registry)
        used = registry.budget_used(WS, TRAVELLER)
        second = run(registry)
        self.assertTrue(all(call["cached"] for call in second["calls"]))
        self.assertFalse(any(call["cached"] for call in first["calls"]))
        self.assertEqual(registry.budget_used(WS, TRAVELLER), used)
        # The same flight, the same answers, the same artefacts: only the flag
        # that says where the answer came from moves.
        self.assertEqual(without_cache_flag(first), without_cache_flag(second))


class ContractTests(unittest.TestCase):
    def setUp(self):
        self.report = run(build(ScriptedProvider()))

    def test_a_conclusion_without_evidence_is_refused(self):
        report = copy.deepcopy(self.report)
        report["dimensions"]["registration"]["evidenceIds"] = []
        with self.assertRaises(verification.VerificationError) as caught:
            verification.validate_report(report)
        self.assertEqual(caught.exception.code, "report_invalid")

    def test_a_conclusion_citing_an_unknown_artefact_is_refused(self):
        report = copy.deepcopy(self.report)
        report["dimensions"]["registration"]["evidenceIds"] = ["art_missing"]
        with self.assertRaises(verification.VerificationError):
            verification.validate_report(report)

    def test_a_report_that_concludes_the_traveller_flew_is_refused(self):
        report = copy.deepcopy(self.report)
        report["dimensions"]["traveller_flew"]["state"] = verification.VERIFIED
        report["dimensions"]["traveller_flew"]["value"] = "yes"
        report["dimensions"]["traveller_flew"]["evidenceIds"] = [self.report["artifacts"][0]["id"]]
        with self.assertRaises(verification.VerificationError):
            verification.validate_report(report)

    def test_a_proposal_for_a_field_the_engine_never_proposes_is_refused(self):
        report = copy.deepcopy(self.report)
        report["proposals"].append({"field": "status", "to": "flown", "evidenceIds": [], "writable": True, "reason": ""})
        with self.assertRaises(verification.VerificationError):
            verification.validate_report(report)

    def test_a_change_set_writing_an_unproposed_field_is_refused(self):
        report = copy.deepcopy(self.report)
        report["changeSet"]["items"][0]["changes"].append({"field": "experience", "to": "evidenced"})
        with self.assertRaises(verification.VerificationError):
            verification.validate_report(report)

    def test_a_source_suggestion_naming_the_non_preferred_source_is_refused(self):
        registry = build(ScriptedProvider(), opener=Opener(answers(resolve_codeshare={
            "operatingCarrier": "MU", "basis": "the marketing carrier's own listing"})))
        report = run(registry)
        conflict = next(item for item in report["conflicts"] if item["kind"] == "source_vs_source")
        conflict["proposed"]["to"] = "CA"
        with self.assertRaises(verification.VerificationError) as caught:
            verification.validate_report(report)
        self.assertEqual(caught.exception.code, "report_invalid")

    def test_a_source_suggestion_without_a_stated_basis_is_refused(self):
        registry = build(ScriptedProvider(), opener=Opener(answers(resolve_codeshare={
            "operatingCarrier": "MU", "basis": "the marketing carrier's own listing"})))
        report = run(registry)
        conflict = next(item for item in report["conflicts"] if item["kind"] == "source_vs_source")
        for source in conflict["sources"]:
            source["basisStated"] = False
        with self.assertRaises(verification.VerificationError) as caught:
            verification.validate_report(report)
        self.assertEqual(caught.exception.code, "report_invalid")

    def test_a_source_conflict_missing_the_required_suggestion_is_refused(self):
        registry = build(ScriptedProvider(), opener=Opener(answers(resolve_codeshare={
            "operatingCarrier": "MU", "basis": "the marketing carrier's own listing"})))
        report = run(registry)
        conflict = next(item for item in report["conflicts"] if item["kind"] == "source_vs_source")
        conflict["proposed"] = None
        with self.assertRaises(verification.VerificationError) as caught:
            verification.validate_report(report)
        self.assertEqual(caught.exception.code, "report_invalid")

    def test_an_identity_conflict_cannot_propose_a_resolution(self):
        registry = build(ScriptedProvider(), opener=Opener(answers(get_flight_occurrence={
            "occurrence": dict(OCCURRENCE, destination="LAX")})))
        report = run(registry)
        conflict = next(item for item in report["conflicts"] if item["kind"] == "identity")
        conflict["proposed"] = {"to": "LAX", "reason": "not allowed"}
        with self.assertRaises(verification.VerificationError) as caught:
            verification.validate_report(report)
        self.assertEqual(caught.exception.code, "report_invalid")

    def test_an_unknown_dimension_carrying_a_value_is_refused(self):
        report = copy.deepcopy(self.report)
        report["dimensions"]["registration"]["state"] = verification.UNKNOWN
        report["dimensions"]["registration"]["value"] = "B-1234"
        with self.assertRaises(verification.VerificationError):
            verification.validate_report(report)

    def test_the_engine_refuses_what_it_cannot_read(self):
        registry = build(ScriptedProvider())
        for leg, code in ((None, "invalid_input"), ([], "invalid_input"), ("f1", "invalid_input"),
                          ({"id": "f1"}, "insufficient_input"),
                          ({"id": "f1", "date": "2026-03-14"}, "insufficient_input"),
                          ({"id": "f1", "from": "PVG", "to": "SFO"}, "insufficient_input"),
                          ({"id": "d1", "dateHint": "last spring", "fromCandidates": ["PVG"]}, "insufficient_input")):
            report = verification.verify(registry, leg, WS, TRAVELLER, now=NOW)
            self.assertEqual(report["outcome"], verification.REJECTED, leg)
            self.assertEqual(report["error"]["code"], code, leg)
            self.assertEqual(report["calls"], [])
            for name in verification.DIMENSIONS:
                self.assertEqual(report["dimensions"][name]["state"], verification.UNKNOWN)

    def test_two_runs_of_the_same_leg_agree(self):
        self.assertEqual(strip(run(build(ScriptedProvider()))), strip(run(build(ScriptedProvider()))))

    def test_every_candidate_carries_the_reason_for_its_rank(self):
        stated = verification.stated_facts({"id": "f2", "date": "2026-03-14", "from": "PVG", "to": "SFO"})
        rows, duplicates = verification.rank_candidates(stated, [
            dict(OCCURRENCE), dict(OCCURRENCE),
            {"flightNumber": "MU5102", "date": "2026-03-15", "origin": "PVG", "destination": "SFO", "marketingCarrier": "MU"},
        ])
        self.assertEqual(duplicates, 1)
        self.assertEqual(len(rows), 2)
        self.assertEqual([row["rank"] for row in rows], [1, 2])
        self.assertTrue(all(row["reasons"] for row in rows))
        self.assertGreater(rows[0]["score"], rows[1]["score"])


class FilingTests(unittest.TestCase):
    AIRPORTS = {"PVG", "SFO"}

    def setUp(self):
        self.archive = dict(empty_archive(), flights=[dict(LEG)])
        self.report = run(build(ScriptedProvider()))

    def test_filing_writes_evidence_assertions_and_a_proposal(self):
        filed = verification.file_report(self.archive, self.report, airports=self.AIRPORTS, now=NOW)
        self.assertTrue(filed["filed"], filed.get("reason"))
        archive = filed["archive"]
        self.assertEqual(len(archive["artifacts"]), 4)
        self.assertEqual(len(archive["assertions"]), 5)
        self.assertEqual(len(archive["changeSets"]), 1)
        self.assertEqual(len(archive["missions"]), 1)
        self.assertEqual(len(archive["missions"][0]["evidence"]), 4)
        self.assertEqual(archive["missions"][0]["evidence"], self.report["evidence"])
        leg = archive["flights"][0]
        self.assertEqual(leg["status"], "flown")
        self.assertEqual(leg["experience"], "confirmed_by_traveller")
        self.assertEqual(leg["occurrence"], "operated")
        self.assertEqual(leg["revision"], 2)
        self.assertNotIn("operatingCarrier", leg)
        self.assertTrue(schema_runtime.is_confirmed(leg))

    def test_filing_the_same_report_twice_files_one_proposal(self):
        first = verification.file_report(self.archive, self.report, airports=self.AIRPORTS, now=NOW)
        second = verification.file_report(first["archive"], self.report, airports=self.AIRPORTS, now=NOW)
        self.assertFalse(second["filed"])
        self.assertEqual(second["reason"], "duplicate")
        self.assertEqual(len(first["archive"]["changeSets"]), 1)
        self.assertEqual(len(second["archive"]["changeSets"]), 1)

    def test_a_report_whose_evidence_it_does_not_carry_is_refused(self):
        report = copy.deepcopy(self.report)
        report["changeSet"]["items"][0]["evidenceIds"] = ["art_missing"]
        report["proposals"][0]["evidenceIds"] = ["art_missing"]
        filed = verification.file_report(self.archive, report, airports=self.AIRPORTS, now=NOW)
        self.assertFalse(filed["filed"])
        self.assertEqual(filed["reason"], "report_invalid")

    def test_the_archive_gate_refuses_an_artefact_it_already_holds_otherwise(self):
        archive = dict(self.archive)
        clash = dict(self.report["artifacts"][0], contentSha256="0" * 64, origin="https://elsewhere.example/a")
        archive["artifacts"] = [clash]
        filed = verification.file_report(archive, self.report, airports=self.AIRPORTS, now=NOW)
        self.assertFalse(filed["filed"])
        self.assertEqual(filed["reason"], "artifact_conflict")
        self.assertEqual(archive["artifacts"], [clash])

    def test_filing_never_writes_into_the_archive_it_was_given(self):
        before = copy.deepcopy(self.archive)
        verification.file_report(self.archive, self.report, airports=self.AIRPORTS, now=NOW)
        self.assertEqual(self.archive, before)

    def test_an_archive_without_its_airport_table_is_refused(self):
        filed = verification.file_report(self.archive, self.report, now=NOW)
        self.assertFalse(filed["filed"])
        self.assertEqual(filed["reason"], "airport_table_required")

    def test_an_abstained_report_files_nothing(self):
        report = run(build())
        filed = verification.file_report(self.archive, report, airports=self.AIRPORTS, now=NOW)
        self.assertFalse(filed["filed"])
        self.assertEqual(filed["reason"], "nothing_to_file")

    def test_a_rejected_report_files_nothing(self):
        report = run(build(ScriptedProvider()), {"id": "f1"})
        filed = verification.file_report(self.archive, report, airports=self.AIRPORTS, now=NOW)
        self.assertFalse(filed["filed"])
        self.assertEqual(filed["reason"], "report_rejected")


class DocumentedLimitTests(unittest.TestCase):
    """The limits the engine states in its own report, pinned so that changing
    one is a change to the documentation and to the evaluation, not a surprise."""

    def test_a_sibling_of_the_travellers_own_airline_is_named(self):
        # The leg states a date, a route and the brand it was booked with, and
        # no flight number. The provider lists another flight of the same
        # airline on the same route and day, and not the traveller's. Every
        # stated hint matches it, so the engine names the flight it can see.
        # `bench/verify_eval.py` reports these cases and does not gate on them.
        sibling = dict(OCCURRENCE, flightNumber="MU5103", operatingCarrier="MU")
        leg = {"id": "f2", "date": "2026-03-14", "from": "PVG", "to": "SFO", "marketingCarrier": "MU", "status": "flown"}
        registry = build(ScriptedProvider(), opener=Opener(answers(
            search_flight_candidates={"candidates": [sibling]},
            get_flight_occurrence={"occurrence": dict(sibling)},
            resolve_codeshare={"operatingCarrier": "MU", "basis": "the operator's own schedule"})))
        report = run(registry, leg)
        resolution = report["resolution"]
        self.assertEqual(resolution["state"], "resolved")
        self.assertEqual(resolution["chosen"]["flightNumber"], "MU5103")
        self.assertEqual(resolution["candidates"][0]["score"], 11.0)
        self.assertEqual(resolution["candidates"][0]["statedWeight"], 11.0)
        self.assertTrue(resolution["candidates"][0]["autoAccepted"])
        self.assertEqual(report["dimensions"]["operating_carrier"]["value"], "MU")
        self.assertEqual([item["field"] for item in report["proposals"]],
                         ["flightNumber", "operatingCarrier", "registration", "aircraftActual"])
        self.assertTrue(any("another flight of the traveller's own airline" in limit for limit in report["limits"]))

    def test_a_sibling_on_another_day_or_route_is_not_named(self):
        leg = {"id": "f2", "date": "2026-03-14", "from": "PVG", "to": "SFO", "marketingCarrier": "MU", "status": "flown"}
        for field, value in (("date", "2026-03-15"), ("origin", "SHA"), ("destination", "LAX")):
            with self.subTest(field=field):
                sibling = dict(OCCURRENCE, flightNumber="MU5103", operatingCarrier="MU")
                sibling[field] = value
                registry = build(ScriptedProvider(), opener=Opener(answers(
                    search_flight_candidates={"candidates": [sibling]})))
                report = run(registry, leg)
                self.assertEqual(report["resolution"]["state"], "unresolved")
                self.assertEqual(report["outcome"], verification.UNRESOLVED)
                self.assertEqual(report["proposals"], [])

    def test_a_marketing_carrier_is_proposed_only_together_with_an_operator(self):
        leg = {"id": "f2", "date": "2026-03-14", "from": "PVG", "to": "SFO", "flightNumber": "MU5101", "status": "flown"}
        with_operator = run(build(ScriptedProvider()), leg)
        self.assertEqual(with_operator["dimensions"]["operating_carrier"]["value"], "CA")
        self.assertEqual([item["field"] for item in with_operator["proposals"]],
                         ["marketingCarrier", "operatingCarrier", "registration", "aircraftActual"])
        # The source states the brand and says nothing about who operated the
        # flight. Alone, the brand would become the leg's experienced carrier by
        # assumption, and an assumed carrier must never light a collection.
        without_operator = run(build(ScriptedProvider(), opener=Opener(answers(
            get_flight_occurrence={"occurrence": {name: value for name, value in OCCURRENCE.items()
                                                  if name != "operatingCarrier"}},
            resolve_codeshare=None))), leg)
        self.assertEqual(without_operator["dimensions"]["operating_carrier"]["state"], verification.UNKNOWN)
        self.assertEqual([item["field"] for item in without_operator["proposals"]], ["registration", "aircraftActual"])
        self.assertTrue(any("states who operated the flight" in limit for limit in without_operator["limits"]))

    def test_a_record_without_a_fact_is_not_evidence_of_another_date(self):
        registry = build(ScriptedProvider(), opener=Opener(answers(
            get_flight_occurrence=None,
            search_flight_candidates={"candidates": [
                {"flightNumber": "MU5101", "date": "2026-03-15"},
                dict(OCCURRENCE, date="2026-03-16"),
            ]})))
        report = run(registry)
        self.assertEqual(report["resolution"]["state"], "other_date")
        self.assertIn("2026-03-16", report["resolution"]["reasons"][0])
        self.assertNotIn("2026-03-15", report["resolution"]["reasons"][0])

    def test_a_factless_record_on_another_date_confirms_nothing(self):
        registry = build(ScriptedProvider(), opener=Opener(answers(
            get_flight_occurrence=None,
            search_flight_candidates={"candidates": [{"flightNumber": "MU5101", "date": "2026-03-15"}]})))
        report = run(registry)
        self.assertEqual(report["resolution"]["state"], "unconfirmed")
        self.assertEqual(report["outcome"], verification.UNRESOLVED)
        for name in verification.DIMENSIONS:
            self.assertEqual(report["dimensions"][name]["state"], verification.UNKNOWN)


if __name__ == "__main__":
    unittest.main()
