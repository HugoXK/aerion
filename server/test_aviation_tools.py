"""Unit tests for the aviation tool registry: no network, no product provider.

The provider in this file exists only here. It answers from a fake opener, so
nothing leaves the machine, and the registry is the thing under test: the
contract, the refusals, the budgets, the cache, the egress guard and the
evidence a result carries.

Author: HugoXK. Python standard library only.
"""
import datetime as dt
import json
import socket
import threading
import unittest
import urllib.error

import net_guard
import schema_runtime
from aviation_tools import (AviationToolRegistry, Egress, EvidenceRequired, ToolError, TOOL_SPECS,
                            ERROR_TAXONOMY, backoff_seconds, _NoRedirect)

PUBLIC = "93.184.216.34"
NOW = dt.datetime(2026, 12, 18, tzinfo=dt.timezone.utc).timestamp()
WS = "ws_a"
TRAVELLER = "mem_a"

TOOLS = ("search_flight_candidates", "get_flight_occurrence", "resolve_codeshare", "get_actual_aircraft",
         "get_aircraft_registration", "get_aircraft_history", "get_flight_track", "search_route_network",
         "search_flight_offers", "reprice_offer", "get_cabin_product", "search_aviation_evidence")

ANSWERS = {
    "search_flight_candidates": {"candidates": [{"flightNumber": "MU5101", "date": "2026-12-01",
                                                 "origin": "PVG", "destination": "PEK"}]},
    "get_flight_occurrence": {"occurrence": {"flightNumber": "MU5101", "date": "2026-12-01", "origin": "PVG",
                                             "destination": "PEK", "operatingCarrier": "MU", "status": "arrived"}},
    "resolve_codeshare": {"operatingCarrier": "MU", "operatingFlightNumber": "MU5101", "basis": "the operator's own schedule"},
    "get_actual_aircraft": {"aircraftType": "B789", "registration": "B-1234", "basis": "observed at the gate"},
    "get_aircraft_registration": {"registration": "B-1234", "aircraftType": "B789", "observedAt": "2026-12-01T09:00:00+00:00"},
    "get_aircraft_history": {"history": [{"from": "2019-01-01", "to": "2024-06-30", "airline": "MU", "aircraftType": "B789"}]},
    "get_flight_track": {"available": False, "points": 0, "distanceKm": 0},
    "search_route_network": {"routes": [{"origin": "PVG", "destination": "PEK", "carrier": "MU", "aircraftType": "B789"}]},
    "search_flight_offers": {"offers": [{"offerId": "off_1", "amount": 1280.0, "currency": "CNY",
                                         "validUntil": "2026-12-18T12:00:00+00:00", "cabin": "Y"}]},
    "reprice_offer": {"offerId": "off_1", "amount": 1280.0, "currency": "CNY",
                      "validUntil": "2026-12-18T12:00:00+00:00", "stillAvailable": True},
    "get_cabin_product": {"products": [{"airline": "MU", "name": "Business", "seat": "1-2-1", "aircraftType": "B789"}]},
    "search_aviation_evidence": {"sources": [{"url": "https://example.org/a", "title": "A source",
                                              "excerpt": "the flight was operated by MU",
                                              "retrievedAt": "2026-12-18T00:00:00+00:00"}]},
}

FULL_COVERAGE = {"regions": ["*"], "historyDepthDays": 3650,
                 "fields": ["flightNumber", "date", "origin", "destination", "marketingCarrier", "operatingCarrier",
                            "status", "aircraftType", "registration", "airline", "track", "offer", "price",
                            "validity", "cabinProduct", "url", "excerpt"]}


def empty_archive():
    return {"version": schema_runtime.SCHEMA_VERSION, "flights": [], "missions": [], "wishes": [],
            "drafts": [], "assertions": [], "artifacts": [], "changeSets": []}


def resolver_for(*addresses):
    calls = []

    def resolve(host, port, type=None):
        calls.append(host)
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (address, port)) for address in addresses]
    resolve.calls = calls
    return resolve


class Clock:
    def __init__(self, start=1000.0):
        self.value = start

    def __call__(self):
        return self.value

    def advance(self, seconds):
        self.value += seconds


class FakeResponse:
    def __init__(self, payload):
        self.payload = payload

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def read(self, size=-1):
        return self.payload if size < 0 else self.payload[:size]


class FakeOpener:
    """Answers the fixture endpoint from a table, and records what it was asked."""

    def __init__(self, answers=None, error=None, payload=None):
        self.answers = answers or {}
        self.error = error
        self.payload = payload
        self.requests = []

    def open(self, request, timeout=None):
        self.requests.append(request)
        if self.error is not None:
            raise self.error
        if self.payload is not None:
            return FakeResponse(self.payload)
        tool = request.full_url.split("/v1/")[1].split("?")[0]
        return FakeResponse(json.dumps(self.answers.get(tool, ANSWERS[tool])).encode("utf-8"))


class FixtureProvider:
    """A provider that exists only in this file."""

    id = "fixture"
    allowed_hosts = ("api.fixture.example",)

    def __init__(self, coverage=None, health=None, tools=None, url=None, fail=None):
        self.coverage_value = dict(coverage if coverage is not None else FULL_COVERAGE)
        self.health_value = health if health is not None else {"status": "ok", "detail": "fixture"}
        self.tools_value = tools
        self.url = url
        self.fail = dict(fail or {})
        self.calls = []

    def tools(self):
        return tuple(TOOL_SPECS) if self.tools_value is None else tuple(self.tools_value)

    def coverage(self):
        return self.coverage_value

    def health(self):
        return self.health_value

    def request(self, tool, payload):
        self.calls.append((tool, payload))
        if self.fail.get("request") is not None:
            raise self.fail["request"]
        url = self.url or "https://api.fixture.example/v1/%s?api_key=fixture-secret&tool=%s" % (tool, tool)
        return {"url": url, "headers": {"Authorization": "Bearer fixture-key"}, "body": None}

    def parse(self, tool, raw):
        if self.fail.get("parse") is not None:
            raise self.fail["parse"]
        return json.loads(raw.decode("utf-8")) if raw else {}


class RegionalFixture(FixtureProvider):
    """Covers part of the world and says nothing about a single request."""

    def __init__(self, **kwargs):
        coverage = dict(kwargs.pop("coverage", None) or dict(FULL_COVERAGE, regions=["CN"]))
        super().__init__(coverage=coverage, **kwargs)


class RegionalFixtureWithCovers(RegionalFixture):
    def __init__(self, verdict=True, **kwargs):
        super().__init__(**kwargs)
        self.verdict = verdict

    def covers(self, request):
        return self.verdict


def build(provider=None, opener=None, now=NOW, clock=None, trace_limit=500, addresses=(PUBLIC,), egress=None):
    registry = AviationToolRegistry(
        clock=clock or Clock(), now=lambda: now, trace_limit=trace_limit,
        egress=egress or Egress(opener=opener or FakeOpener(), resolver=resolver_for(*addresses)))
    if provider is not None:
        registry.register(provider)
    return registry


def candidate_payload(day=1):
    return {"dateFrom": "2026-12-%02d" % day, "dateTo": "2026-12-%02d" % day}


def numbered_payload(number):
    return {"dateFrom": "2026-12-01", "dateTo": "2026-12-02", "flightNumber": "MU%04d" % number}


class ContractTests(unittest.TestCase):
    def test_the_contract_declares_the_twelve_tools_of_the_issue(self):
        self.assertEqual(sorted(TOOL_SPECS), sorted(TOOLS))
        self.assertEqual(len(TOOL_SPECS), 12)

    def test_every_tool_states_its_schemas_needs_cost_limit_cache_and_errors(self):
        for spec in AviationToolRegistry().specs():
            for key in ("id", "title", "summary", "input", "output", "needs", "cost", "rateLimit", "cache",
                        "errors", "sentFields"):
                self.assertIn(key, spec)
            self.assertEqual(spec["id"] in TOOLS, True)
            self.assertTrue(spec["input"] and spec["output"])
            self.assertEqual(sorted(spec["needs"]), ["fields", "historyDepthDays", "regions"])
            self.assertGreater(spec["cost"]["units"], 0)
            self.assertGreater(spec["rateLimit"]["perMinute"], 0)
            self.assertIn(spec["cache"]["retention"], ("session", "device", "workspace"))
            self.assertEqual(tuple(spec["errors"]), tuple(ERROR_TAXONOMY))

    def test_the_error_taxonomy_says_what_a_caller_may_do(self):
        for code, rule in ERROR_TAXONOMY.items():
            self.assertIn("retryable", rule, code)
            self.assertTrue(rule["abstain"], code)
            self.assertTrue(rule["summary"], code)

    def test_sent_fields_are_the_input_contract_and_carry_no_personal_data(self):
        registry = AviationToolRegistry()
        for tool in TOOLS:
            self.assertEqual(registry.sent_fields(tool), sorted(TOOL_SPECS[tool]["input"]))
            for field in registry.sent_fields(tool):
                self.assertNotIn(field.lower(), ("note", "notes", "name", "passenger", "pnr", "booking",
                                                 "frequentflyer", "email", "phone"))

    def test_an_unknown_tool_is_an_answer_not_an_exception(self):
        registry = build()
        answer = registry.call("search_everything", {}, WS, TRAVELLER)
        self.assertEqual(answer["status"], "unknown_tool")
        self.assertTrue(answer["abstain"])
        self.assertIsNone(answer["evidence"])
        with self.assertRaises(ToolError):
            registry.spec("search_everything")

    def test_the_product_ships_no_provider(self):
        registry = AviationToolRegistry()
        self.assertEqual(registry.providers(), [])
        described = registry.describe()
        self.assertFalse(described["configured"])
        self.assertEqual(described["providers"], [])
        self.assertEqual({tool["state"] for tool in described["tools"]}, {"not_configured"})
        self.assertEqual(len(described["tools"]), 12)

    def test_a_provider_must_be_well_formed(self):
        registry = build()
        with self.assertRaises(ValueError):
            registry.register(FixtureProvider(tools=()))
        with self.assertRaises(ValueError):
            registry.register(FixtureProvider(tools=("search_flight_candidates", "search_everything")))
        with self.assertRaises(ValueError):
            registry.register(RegionalFixture())
            registry.register(RegionalFixture())
        nameless = FixtureProvider()
        nameless.id = ""
        with self.assertRaises(ValueError):
            registry.register(nameless)
        hostless = FixtureProvider()
        hostless.allowed_hosts = ()
        with self.assertRaises(ValueError):
            registry.register(hostless)

    def test_the_contract_cannot_be_changed_by_a_caller(self):
        registry = build(FixtureProvider())
        registry.enable(WS, TRAVELLER, "fixture")
        registry.spec("search_flight_candidates")["input"]["note"] = {"type": "string"}
        registry.specs()[0]["input"]["note"] = {"type": "string"}
        described = {tool["id"]: tool for tool in registry.describe(WS, TRAVELLER)["tools"]}
        described["search_flight_candidates"]["input"]["note"] = {"type": "string"}
        described["search_flight_candidates"]["sentFields"].append("note")
        self.assertNotIn("note", registry.spec("search_flight_candidates")["input"])
        self.assertNotIn("note", registry.sent_fields("search_flight_candidates"))
        again = {tool["id"]: tool for tool in registry.describe(WS, TRAVELLER)["tools"]}
        self.assertNotIn("note", again["search_flight_candidates"]["input"])
        self.assertNotIn("note", again["search_flight_candidates"]["sentFields"])
        answer = registry.call("search_flight_candidates", dict(candidate_payload(), note="a private note"),
                               WS, TRAVELLER)
        self.assertEqual(answer["status"], "invalid_input")

    def test_a_tool_name_that_is_not_a_string_is_an_answer(self):
        registry = build(FixtureProvider())
        for tool in (None, [], 7, {"tool": "search_flight_candidates"}):
            answer = registry.call(tool, {}, WS, TRAVELLER)
            self.assertEqual(answer["status"], "unknown_tool", tool)
            self.assertTrue(answer["abstain"])


class RefusalTests(unittest.TestCase):
    def test_without_a_provider_every_tool_answers_not_configured(self):
        registry = build()
        for tool in TOOLS:
            answer = registry.call(tool, {}, WS, TRAVELLER)
            self.assertEqual(answer["status"], "not_configured", tool)
            self.assertTrue(answer["abstain"])
            self.assertIsNone(answer["data"])
            self.assertIsNone(answer["evidence"])

    def test_a_provider_is_off_until_the_traveller_enables_it(self):
        provider = FixtureProvider()
        registry = build(provider)
        answer = registry.call("search_flight_candidates", candidate_payload(), WS, TRAVELLER)
        self.assertEqual(answer["status"], "not_enabled")
        self.assertEqual(provider.calls, [])
        self.assertEqual(registry.describe(WS, TRAVELLER)["tools"][0]["state"], "not_enabled")
        record = registry.enable(WS, TRAVELLER, provider.id)
        self.assertEqual(record["tools"], sorted(TOOLS))
        self.assertEqual(registry.enabled(WS, TRAVELLER), ["fixture"])
        self.assertEqual(registry.call("search_flight_candidates", candidate_payload(), WS, TRAVELLER)["status"], "ok")

    def test_a_traveller_may_enable_a_subset_of_tools(self):
        provider = FixtureProvider()
        registry = build(provider)
        registry.enable(WS, TRAVELLER, provider.id, tools=["get_flight_occurrence"])
        self.assertEqual(registry.call("get_flight_occurrence",
                                       {"flightNumber": "MU5101", "date": "2026-12-01"}, WS, TRAVELLER)["status"], "ok")
        refused = registry.call("search_flight_candidates", candidate_payload(), WS, TRAVELLER)
        self.assertEqual(refused["status"], "not_enabled")
        states = {tool["id"]: tool["state"] for tool in registry.describe(WS, TRAVELLER)["tools"]}
        self.assertEqual(states["get_flight_occurrence"], "ready")
        self.assertEqual(states["search_flight_candidates"], "not_enabled")
        with self.assertRaises(ToolError):
            registry.enable(WS, TRAVELLER, provider.id, tools=["search_everything"])

    def test_revocation_stops_calls_and_deletes_the_cache(self):
        provider = FixtureProvider()
        registry = build(provider)
        registry.enable(WS, TRAVELLER, provider.id)
        self.assertEqual(registry.call("search_flight_candidates", candidate_payload(), WS, TRAVELLER)["status"], "ok")
        self.assertEqual(len(provider.calls), 1)
        self.assertTrue(registry.revoke(WS, TRAVELLER, provider.id))
        self.assertFalse(registry.revoke(WS, TRAVELLER, provider.id))
        self.assertEqual(registry.enabled(WS, TRAVELLER), [])
        self.assertEqual(registry.call("search_flight_candidates", candidate_payload(), WS, TRAVELLER)["status"],
                         "not_enabled")
        registry.enable(WS, TRAVELLER, provider.id)
        answer = registry.call("search_flight_candidates", candidate_payload(), WS, TRAVELLER)
        self.assertFalse(answer["cached"])
        self.assertEqual(len(provider.calls), 2)
        with self.assertRaises(ToolError):
            registry.revoke(WS, TRAVELLER, "not-a-provider")

    def test_a_request_outside_the_input_contract_never_reaches_the_provider(self):
        provider = FixtureProvider()
        registry = build(provider)
        registry.enable(WS, TRAVELLER, provider.id)
        answer = registry.call("search_flight_candidates",
                               dict(candidate_payload(), note="my private note", passengerName="Hugo"),
                               WS, TRAVELLER)
        self.assertEqual(answer["status"], "invalid_input")
        self.assertEqual(answer["error"]["details"]["fields"], ["note", "passengerName"])
        self.assertEqual(provider.calls, [])
        missing = registry.call("search_flight_candidates", {"dateFrom": "2026-12-01"}, WS, TRAVELLER)
        self.assertEqual(missing["status"], "invalid_input")
        self.assertEqual(provider.calls, [])
        for payload in ({"dateFrom": "2026-13-01", "dateTo": "2026-12-01"},
                        {"dateFrom": "2026-12-01", "dateTo": "2026-12-01", "origin": "PV"},
                        {"dateFrom": "2026-12-01", "dateTo": "2026-12-01", "origin": "PVGX1"},
                        {"dateFrom": "2026-12-01", "dateTo": "2026-12-01", "flightNumber": 5101}):
            self.assertEqual(registry.call("search_flight_candidates", payload, WS, TRAVELLER)["status"],
                             "invalid_input")
        self.assertEqual(provider.calls, [])

    def test_a_code_is_normalised_before_it_reaches_the_provider(self):
        provider = FixtureProvider()
        registry = build(provider)
        registry.enable(WS, TRAVELLER, provider.id)
        answer = registry.call("search_flight_candidates",
                               {"dateFrom": "2026-12-01", "dateTo": "2026-12-01", "origin": "pvg",
                                "carrier": "mu"}, WS, TRAVELLER)
        self.assertEqual(answer["status"], "ok")
        self.assertEqual(provider.calls[0][1], {"dateFrom": "2026-12-01", "dateTo": "2026-12-01",
                                                "origin": "PVG", "carrier": "MU"})
        self.assertEqual(answer["sentFields"], ["carrier", "dateFrom", "dateTo", "origin"])

    def test_enabling_nothing_is_refused(self):
        provider = FixtureProvider()
        registry = build(provider)
        for tools in ([], (), 7, True, [7], ["search_flight_candidates", 7]):
            with self.assertRaises(ToolError) as caught:
                registry.enable(WS, TRAVELLER, provider.id, tools=tools)
            self.assertEqual(caught.exception.code, "invalid_input", tools)
        self.assertEqual(registry.enabled(WS, TRAVELLER), [])
        self.assertEqual(registry.call("search_flight_candidates", candidate_payload(), WS, TRAVELLER)["status"],
                         "not_enabled")
        with self.assertRaises(ToolError) as caught:
            registry.enable(WS, TRAVELLER, ["fixture"])
        self.assertEqual(caught.exception.code, "not_configured")


class CoverageTests(unittest.TestCase):
    def test_a_provider_that_cannot_reach_the_date_is_refused(self):
        provider = FixtureProvider(coverage=dict(FULL_COVERAGE, historyDepthDays=30))
        registry = build(provider)
        registry.enable(WS, TRAVELLER, provider.id)
        recent = registry.call("search_flight_candidates", {"dateFrom": "2026-12-10", "dateTo": "2026-12-11"},
                               WS, TRAVELLER)
        self.assertEqual(recent["status"], "ok")
        old = registry.call("search_flight_candidates", {"dateFrom": "2026-06-01", "dateTo": "2026-06-02"},
                            WS, TRAVELLER)
        self.assertEqual(old["status"], "unsupported")
        self.assertEqual(old["error"]["details"]["missing"], ["historyDepthDays"])
        self.assertEqual(len(provider.calls), 1)

    def test_a_provider_that_lacks_a_field_is_refused(self):
        provider = FixtureProvider(coverage=dict(FULL_COVERAGE, fields=[f for f in FULL_COVERAGE["fields"] if f != "track"]))
        registry = build(provider)
        registry.enable(WS, TRAVELLER, provider.id)
        answer = registry.call("get_flight_track", {"flightNumber": "MU5101", "date": "2026-12-01"}, WS, TRAVELLER)
        self.assertEqual(answer["status"], "unsupported")
        self.assertEqual(answer["error"]["details"]["missing"], ["fields"])
        self.assertEqual(provider.calls, [])

    def test_a_partial_provider_must_say_whether_it_covers_the_request(self):
        payload = {"flightNumber": "MU5101", "date": "2026-12-01"}
        silent = build(RegionalFixture())
        silent.enable(WS, TRAVELLER, "fixture")
        answer = silent.call("get_flight_occurrence", payload, WS, TRAVELLER)
        self.assertEqual(answer["status"], "unsupported")
        self.assertEqual(answer["error"]["details"]["missing"], ["requestCoverage"])

        refusing = build(RegionalFixtureWithCovers(verdict=False))
        refusing.enable(WS, TRAVELLER, "fixture")
        self.assertEqual(refusing.call("get_flight_occurrence", payload, WS, TRAVELLER)["status"], "unsupported")

        covering = build(RegionalFixtureWithCovers(verdict=True))
        covering.enable(WS, TRAVELLER, "fixture")
        self.assertEqual(covering.call("get_flight_occurrence", payload, WS, TRAVELLER)["status"], "ok")

    def test_a_broken_provider_does_not_break_discovery(self):
        class Broken(FixtureProvider):
            def coverage(self):
                raise RuntimeError("no coverage")

            def health(self):
                raise RuntimeError("no health")

        registry = build(Broken())
        described = registry.describe(WS, TRAVELLER)
        self.assertTrue(described["configured"])
        self.assertEqual(described["providers"][0]["health"]["status"], "down")
        self.assertEqual(described["providers"][0]["coverage"], {})
        self.assertEqual(described["tools"][0]["state"], "not_enabled")


class SelectionTests(unittest.TestCase):
    """Two providers that implement the same tool."""

    def setUp(self):
        self.first = FixtureProvider()
        self.second = FixtureProvider()
        self.second.id = "zeta"
        self.registry = build(self.first)
        self.registry.register(self.second)

    def test_discovery_names_every_provider_that_implements_a_tool(self):
        described = self.registry.describe(WS, TRAVELLER)
        self.assertEqual([row["id"] for row in described["providers"]], ["fixture", "zeta"])
        for tool in described["tools"]:
            self.assertEqual(tool["providers"], ["fixture", "zeta"])
            self.assertEqual(tool["provider"], "fixture")
            self.assertEqual(tool["state"], "not_enabled")

    def test_a_call_goes_to_the_provider_the_traveller_enabled(self):
        self.registry.enable(WS, TRAVELLER, "zeta")
        answer = self.registry.call("search_flight_candidates", candidate_payload(), WS, TRAVELLER)
        self.assertEqual(answer["status"], "ok")
        self.assertEqual(answer["provider"], "zeta")
        self.assertEqual(self.first.calls, [])
        self.assertEqual(len(self.second.calls), 1)
        states = {tool["id"]: (tool["provider"], tool["state"])
                  for tool in self.registry.describe(WS, TRAVELLER)["tools"]}
        self.assertEqual(set(states.values()), {("zeta", "ready")})

    def test_with_two_consents_the_first_by_id_answers(self):
        self.registry.enable(WS, TRAVELLER, "zeta")
        self.registry.enable(WS, TRAVELLER, "fixture")
        answer = self.registry.call("search_flight_candidates", candidate_payload(), WS, TRAVELLER)
        self.assertEqual(answer["provider"], "fixture")
        self.assertEqual(len(self.first.calls), 1)
        self.assertEqual(self.second.calls, [])

    def test_revoking_the_answering_provider_leaves_the_other(self):
        self.registry.enable(WS, TRAVELLER, "zeta")
        self.registry.call("search_flight_candidates", candidate_payload(), WS, TRAVELLER)
        self.assertTrue(self.registry.revoke(WS, TRAVELLER, "zeta"))
        answer = self.registry.call("search_flight_candidates", candidate_payload(), WS, TRAVELLER)
        self.assertEqual(answer["status"], "not_enabled")
        self.assertEqual(answer["provider"], "fixture")
        self.assertEqual(self.first.calls, [])

    def test_the_offer_is_read_once_at_registration(self):
        provider = FixtureProvider()
        registry = build(provider)
        provider.tools_value = ()
        self.assertEqual(registry.call("search_flight_candidates", candidate_payload(), WS, TRAVELLER)["status"],
                         "not_enabled")
        registry.enable(WS, TRAVELLER, "fixture")
        self.assertEqual(registry.call("search_flight_candidates", candidate_payload(), WS, TRAVELLER)["status"],
                         "ok")


class BudgetTests(unittest.TestCase):
    def test_a_task_budget_stops_the_next_call(self):
        registry = build(FixtureProvider())
        registry.enable(WS, TRAVELLER, "fixture")
        budget = {"task": {"maxCalls": 1, "maxUnits": 5}}
        first = registry.call("search_flight_candidates", candidate_payload(1), WS, TRAVELLER, task="t1", budget=budget)
        self.assertEqual(first["status"], "ok")
        second = registry.call("search_flight_candidates", candidate_payload(2), WS, TRAVELLER, task="t1", budget=budget)
        self.assertEqual(second["status"], "budget_exceeded")
        self.assertEqual(second["error"]["details"]["scope"], "task")
        self.assertEqual(registry.budget_used(WS, TRAVELLER, "t1")["task"], {"calls": 1, "units": 1})
        other = registry.call("search_flight_candidates", candidate_payload(2), WS, TRAVELLER, task="t2", budget=budget)
        self.assertEqual(other["status"], "ok")

    def test_a_unit_budget_counts_the_tool_cost(self):
        registry = build(FixtureProvider())
        registry.enable(WS, TRAVELLER, "fixture")
        budget = {"traveller": {"maxUnits": 4}}
        self.assertEqual(registry.call("get_actual_aircraft", {"flightNumber": "MU5101", "date": "2026-12-01"},
                                       WS, TRAVELLER, budget=budget)["status"], "ok")
        self.assertEqual(registry.call("get_actual_aircraft", {"flightNumber": "MU5102", "date": "2026-12-01"},
                                       WS, TRAVELLER, budget=budget)["status"], "ok")
        refused = registry.call("get_actual_aircraft", {"flightNumber": "MU5103", "date": "2026-12-01"},
                                WS, TRAVELLER, budget=budget)
        self.assertEqual(refused["status"], "budget_exceeded")
        self.assertEqual(registry.budget_used(WS, TRAVELLER)["traveller"], {"calls": 2, "units": 4})

    def test_budgets_do_not_cross_travellers_or_workspaces(self):
        registry = build(FixtureProvider())
        for workspace, traveller in ((WS, TRAVELLER), (WS, "mem_b"), ("ws_b", TRAVELLER)):
            registry.enable(workspace, traveller, "fixture")
        budget = {"traveller": {"maxCalls": 1}}
        self.assertEqual(registry.call("search_flight_candidates", candidate_payload(1), WS, TRAVELLER,
                                       budget=budget)["status"], "ok")
        self.assertEqual(registry.call("search_flight_candidates", candidate_payload(2), WS, TRAVELLER,
                                       budget=budget)["status"], "budget_exceeded")
        self.assertEqual(registry.call("search_flight_candidates", candidate_payload(1), WS, "mem_b",
                                       budget=budget)["status"], "ok")
        self.assertEqual(registry.call("search_flight_candidates", candidate_payload(1), "ws_b", TRAVELLER,
                                       budget=budget)["status"], "ok")

    def test_a_cached_answer_costs_nothing(self):
        registry = build(FixtureProvider())
        registry.enable(WS, TRAVELLER, "fixture")
        budget = {"traveller": {"maxCalls": 1}}
        self.assertEqual(registry.call("search_flight_candidates", candidate_payload(), WS, TRAVELLER,
                                       budget=budget)["status"], "ok")
        again = registry.call("search_flight_candidates", candidate_payload(), WS, TRAVELLER, budget=budget)
        self.assertEqual(again["status"], "ok")
        self.assertTrue(again["cached"])
        self.assertEqual(registry.budget_used(WS, TRAVELLER)["traveller"], {"calls": 1, "units": 1})

    def test_a_call_that_leaves_the_machine_is_charged_even_when_it_fails(self):
        opener = FakeOpener(error=urllib.error.HTTPError("https://api.fixture.example/v1/x", 503, "Server Error", {}, None))
        registry = build(FixtureProvider(), opener=opener)
        registry.enable(WS, TRAVELLER, "fixture")
        budget = {"traveller": {"maxCalls": 1}}
        answer = registry.call("search_flight_candidates", candidate_payload(1), WS, TRAVELLER, budget=budget)
        self.assertEqual(answer["status"], "provider_unavailable")
        self.assertTrue(answer["error"]["retryable"])
        self.assertEqual(registry.budget_used(WS, TRAVELLER)["traveller"], {"calls": 1, "units": 1})
        self.assertEqual(registry.call("search_flight_candidates", candidate_payload(2), WS, TRAVELLER,
                                       budget=budget)["status"], "budget_exceeded")

    def test_a_call_refused_before_egress_is_refunded(self):
        provider = FixtureProvider(fail={"request": RuntimeError("the adapter is broken")})
        registry = build(provider)
        registry.enable(WS, TRAVELLER, "fixture")
        budget = {"traveller": {"maxCalls": 1}}
        answer = registry.call("search_flight_candidates", candidate_payload(1), WS, TRAVELLER, budget=budget)
        self.assertEqual(answer["status"], "provider_unavailable")
        self.assertEqual(answer["error"]["details"]["stage"], "request")
        self.assertEqual(registry.budget_used(WS, TRAVELLER)["traveller"], {"calls": 0, "units": 0})
        provider.fail.clear()
        self.assertEqual(registry.call("search_flight_candidates", candidate_payload(2), WS, TRAVELLER,
                                       budget=budget)["status"], "ok")

    def test_an_egress_refusal_is_refunded(self):
        provider = FixtureProvider(url="https://evil.example/v1/search_flight_candidates")
        registry = build(provider)
        registry.enable(WS, TRAVELLER, "fixture")
        budget = {"traveller": {"maxCalls": 1}}
        answer = registry.call("search_flight_candidates", candidate_payload(1), WS, TRAVELLER, budget=budget)
        self.assertEqual(answer["status"], "egress_refused")
        self.assertEqual(registry.budget_used(WS, TRAVELLER)["traveller"], {"calls": 0, "units": 0})

    def test_a_budget_the_registry_does_not_understand_is_refused(self):
        provider = FixtureProvider()
        registry = build(provider)
        registry.enable(WS, TRAVELLER, "fixture")
        for budget, task in (({"workspace": {"maxCalls": 1}}, None),
                             ({"task": {"maxCalls": 1}}, None),
                             ({"traveller": {}}, None),
                             ({"traveller": {"maxCalls": "1"}}, None),
                             ({"traveller": {"maxCalls": -1}}, None),
                             ({"traveller": {"maxCalls": True}}, None),
                             ({"traveller": {"maxCalls": 1, "maxSeconds": 5}}, None),
                             ({"traveller": 1}, None),
                             ("none", None)):
            answer = registry.call("search_flight_candidates", candidate_payload(), WS, TRAVELLER,
                                   task=task, budget=budget)
            self.assertEqual(answer["status"], "invalid_input", budget)
            self.assertEqual(answer["error"]["details"]["stage"], "budget")
        self.assertEqual(provider.calls, [])
        self.assertEqual(registry.budget_used(WS, TRAVELLER)["traveller"], {"calls": 0, "units": 0})
        self.assertEqual(registry.call("search_flight_candidates", candidate_payload(), WS, TRAVELLER)["status"],
                         "ok")

    def test_concurrent_callers_cannot_overspend(self):
        registry = build(FixtureProvider())
        registry.enable(WS, TRAVELLER, "fixture")
        budget = {"traveller": {"maxCalls": 10}}
        answers = []
        lock = threading.Lock()

        def worker(day):
            answer = registry.call("search_flight_candidates", candidate_payload(day), WS, TRAVELLER, budget=budget)
            with lock:
                answers.append(answer["status"])

        threads = [threading.Thread(target=worker, args=(day,)) for day in range(1, 21)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=30)
        self.assertEqual(len(answers), 20)
        self.assertEqual(answers.count("ok"), 10)
        self.assertEqual(answers.count("budget_exceeded"), 10)
        self.assertEqual(registry.budget_used(WS, TRAVELLER)["traveller"], {"calls": 10, "units": 10})


class CacheTests(unittest.TestCase):
    def test_a_second_identical_call_is_served_from_the_cache(self):
        provider = FixtureProvider()
        registry = build(provider)
        registry.enable(WS, TRAVELLER, "fixture")
        first = registry.call("search_flight_candidates", candidate_payload(), WS, TRAVELLER)
        second = registry.call("search_flight_candidates", candidate_payload(), WS, TRAVELLER)
        self.assertFalse(first["cached"])
        self.assertTrue(second["cached"])
        self.assertTrue(second["trace"]["cached"])
        self.assertEqual(second["data"], first["data"])
        self.assertEqual(len(provider.calls), 1)
        self.assertEqual([entry["cached"] for entry in registry.trace()], [False, True])

    def test_one_traveller_is_never_served_another_travellers_answer(self):
        provider = FixtureProvider()
        registry = build(provider)
        registry.enable(WS, TRAVELLER, "fixture")
        registry.enable(WS, "mem_b", "fixture")
        registry.call("search_flight_candidates", candidate_payload(), WS, TRAVELLER)
        other = registry.call("search_flight_candidates", candidate_payload(), WS, "mem_b")
        self.assertFalse(other["cached"])
        self.assertEqual(len(provider.calls), 2)

    def test_an_expired_entry_is_fetched_again(self):
        provider = FixtureProvider()
        clock = Clock()
        registry = build(provider, clock=clock)
        registry.enable(WS, TRAVELLER, "fixture")
        registry.call("search_flight_candidates", candidate_payload(), WS, TRAVELLER)
        clock.advance(TOOL_SPECS["search_flight_candidates"]["cache"]["ttlSeconds"] + 1)
        again = registry.call("search_flight_candidates", candidate_payload(), WS, TRAVELLER)
        self.assertFalse(again["cached"])
        self.assertEqual(len(provider.calls), 2)

    def test_an_offer_reprice_is_never_cached(self):
        provider = FixtureProvider()
        registry = build(provider)
        registry.enable(WS, TRAVELLER, "fixture")
        registry.call("reprice_offer", {"offerId": "off_1"}, WS, TRAVELLER)
        again = registry.call("reprice_offer", {"offerId": "off_1"}, WS, TRAVELLER)
        self.assertFalse(again["cached"])
        self.assertEqual(len(provider.calls), 2)

    def test_a_caller_cannot_change_a_cached_answer(self):
        provider = FixtureProvider()
        registry = build(provider)
        registry.enable(WS, TRAVELLER, "fixture")
        first = registry.call("search_flight_candidates", candidate_payload(), WS, TRAVELLER)
        first["data"]["candidates"][0]["flightNumber"] = "TAMPERED"
        again = registry.call("search_flight_candidates", candidate_payload(), WS, TRAVELLER)
        self.assertEqual(again["data"]["candidates"][0]["flightNumber"], "MU5101")


class RateLimitTests(unittest.TestCase):
    def test_the_rate_limit_answers_rate_limited_and_recovers(self):
        provider = FixtureProvider()
        clock = Clock()
        registry = build(provider, clock=clock)
        registry.enable(WS, TRAVELLER, "fixture")
        limit = TOOL_SPECS["search_flight_candidates"]["rateLimit"]["perMinute"]
        statuses = [registry.call("search_flight_candidates", numbered_payload(n), WS, TRAVELLER)["status"]
                    for n in range(1, limit + 2)]
        self.assertEqual(statuses.count("ok"), limit)
        self.assertEqual(statuses[-1], "rate_limited")
        self.assertEqual(registry.call("search_flight_candidates", numbered_payload(limit + 3), WS, TRAVELLER)
                         ["error"]["details"]["retryAfterSeconds"], 60)
        clock.advance(61)
        self.assertEqual(registry.call("search_flight_candidates", numbered_payload(limit + 4), WS, TRAVELLER)["status"],
                         "ok")

    def test_backoff_is_bounded(self):
        self.assertEqual([backoff_seconds(n) for n in (1, 2, 3, 4, 9)], [5, 20, 80, 300, 300])


class EgressTests(unittest.TestCase):
    def test_the_allow_list_is_checked_before_dns(self):
        provider = FixtureProvider(url="https://evil.example/v1/search_flight_candidates")
        resolver = resolver_for(PUBLIC)
        registry = build(provider, egress=Egress(opener=FakeOpener(), resolver=resolver))
        registry.enable(WS, TRAVELLER, "fixture")
        answer = registry.call("search_flight_candidates", candidate_payload(), WS, TRAVELLER)
        self.assertEqual(answer["status"], "egress_refused")
        self.assertEqual(resolver.calls, [])

    def test_a_private_address_is_refused(self):
        registry = build(FixtureProvider(), addresses=("127.0.0.1",))
        registry.enable(WS, TRAVELLER, "fixture")
        self.assertEqual(registry.call("search_flight_candidates", candidate_payload(), WS, TRAVELLER)["status"],
                         "egress_refused")

    def test_a_redirect_is_refused(self):
        with self.assertRaises(net_guard.UnsafeURLError):
            _NoRedirect().redirect_request(None, None, 302, "Found", {}, "https://elsewhere.example/")
        opener = FakeOpener(error=net_guard.UnsafeURLError("redirects are disabled for provider egress"))
        registry = build(FixtureProvider(), opener=opener)
        registry.enable(WS, TRAVELLER, "fixture")
        answer = registry.call("search_flight_candidates", candidate_payload(), WS, TRAVELLER)
        self.assertEqual(answer["status"], "egress_refused")
        self.assertFalse(answer["error"]["retryable"])

    def test_an_oversized_answer_is_refused(self):
        opener = FakeOpener(payload=b"x" * 100)
        registry = build(FixtureProvider(), egress=Egress(opener=opener, resolver=resolver_for(PUBLIC), max_bytes=10))
        registry.enable(WS, TRAVELLER, "fixture")
        answer = registry.call("search_flight_candidates", candidate_payload(), WS, TRAVELLER)
        self.assertEqual(answer["status"], "response_too_large")

    def test_a_timeout_and_a_server_error_are_told_apart(self):
        cases = [
            (urllib.error.URLError(socket.timeout("timed out")), "timeout", True),
            (urllib.error.HTTPError("https://api.fixture.example/v1/x", 503, "Server Error", {}, None),
             "provider_unavailable", True),
            (urllib.error.HTTPError("https://api.fixture.example/v1/x", 404, "Not Found", {}, None),
             "provider_unavailable", False),
            (urllib.error.HTTPError("https://api.fixture.example/v1/x", 429, "Too Many", {}, None),
             "rate_limited", True),
            (urllib.error.URLError("connection refused"), "provider_unavailable", True),
        ]
        for error, status, retryable in cases:
            registry = build(FixtureProvider(), opener=FakeOpener(error=error))
            registry.enable(WS, TRAVELLER, "fixture")
            answer = registry.call("search_flight_candidates", candidate_payload(), WS, TRAVELLER)
            self.assertEqual(answer["status"], status, error)
            self.assertEqual(answer["error"]["retryable"], retryable, error)
            self.assertTrue(answer["abstain"])

    def test_a_malformed_plan_never_leaves_the_machine(self):
        class Malformed(FixtureProvider):
            def request(self, tool, payload):
                self.calls.append((tool, payload))
                return {"url": "https://api.fixture.example/v1/x", "headers": {"X": 5}, "body": None}

        opener = FakeOpener()
        registry = build(Malformed(), opener=opener)
        registry.enable(WS, TRAVELLER, "fixture")
        answer = registry.call("search_flight_candidates", candidate_payload(), WS, TRAVELLER)
        self.assertEqual(answer["status"], "provider_unavailable")
        self.assertEqual(answer["error"]["details"]["stage"], "request")
        self.assertEqual(opener.requests, [])


class EvidenceTests(unittest.TestCase):
    def setUp(self):
        self.provider = FixtureProvider()
        self.opener = FakeOpener()
        self.registry = build(self.provider, opener=self.opener)
        self.registry.enable(WS, TRAVELLER, "fixture")
        self.result = self.registry.call("search_flight_candidates", candidate_payload(), WS, TRAVELLER)
        self.assertEqual(self.result["status"], "ok")

    def test_a_result_carries_an_artefact_and_an_evidence_record(self):
        artifact = self.result["artifact"]
        evidence = self.result["evidence"]
        self.assertEqual(artifact["kind"], "link")
        self.assertEqual(len(artifact["contentSha256"]), 64)
        self.assertGreater(artifact["bytes"], 0)
        self.assertEqual(artifact["retention"], "device")
        self.assertEqual(evidence["status"], "pending")
        self.assertEqual(evidence["source"], "fixture")
        self.assertTrue(evidence["claim"])
        self.assertEqual(schema_runtime.normalize_evidence(evidence)["url"], evidence["url"])
        trace = self.result["trace"]
        self.assertEqual(trace["contentSha256"], artifact["contentSha256"])
        self.assertEqual(len(trace["requestHash"]), 64)
        self.assertEqual(trace["cost"], TOOL_SPECS["search_flight_candidates"]["cost"])
        self.assertEqual(self.result["sentFields"], ["dateFrom", "dateTo"])

    def test_a_credential_never_reaches_the_archive(self):
        self.assertIn("api_key=fixture-secret", self.opener.requests[0].full_url)
        for kept in (self.result["evidence"]["url"], self.result["artifact"]["origin"]):
            self.assertNotIn("fixture-secret", kept)
            self.assertIn("api_key=REDACTED", kept)
        self.assertNotIn("fixture-key", json.dumps(self.result))

    def test_an_answer_outside_the_output_contract_is_refused(self):
        opener = FakeOpener(answers={"search_flight_candidates": {"candidates": [], "operatorNote": "hi"}})
        registry = build(FixtureProvider(), opener=opener)
        registry.enable(WS, TRAVELLER, "fixture")
        answer = registry.call("search_flight_candidates", candidate_payload(), WS, TRAVELLER)
        self.assertEqual(answer["status"], "invalid_output")
        self.assertIsNone(answer["evidence"])
        self.assertIsNone(answer["artifact"])
        self.assertEqual(answer["error"]["details"]["fields"], ["operatorNote"])

    def test_an_adapter_bug_is_an_answer_not_a_crash(self):
        provider = FixtureProvider(fail={"parse": KeyError("missing")})
        registry = build(provider)
        registry.enable(WS, TRAVELLER, "fixture")
        answer = registry.call("search_flight_candidates", candidate_payload(), WS, TRAVELLER)
        self.assertEqual(answer["status"], "invalid_output")
        self.assertEqual(answer["error"]["details"]["stage"], "parse")
        self.assertFalse(answer["error"]["retryable"])

    def test_to_assertion_refuses_a_result_without_evidence(self):
        with self.assertRaises(EvidenceRequired):
            self.registry.to_assertion({"tool": "search_flight_candidates"}, "MU5101", "operatingCarrier", "MU")
        for subject, field, value in (("", "f", "v"), ("s", "", "v"), ("s", "f", "")):
            with self.assertRaises(ToolError):
                self.registry.to_assertion(self.result, subject, field, value)

    def test_commit_writes_the_artefact_and_the_assertion(self):
        committed = self.registry.commit(empty_archive(), self.result, "MU5101", "operatingCarrier", "MU")
        archive = committed["archive"]
        self.assertEqual(len(archive["artifacts"]), 1)
        self.assertEqual(len(archive["assertions"]), 1)
        assertion = archive["assertions"][0]
        self.assertEqual(assertion["verdict"], "source_verified")
        self.assertEqual(assertion["evidenceIds"], [archive["artifacts"][0]["id"]])
        self.assertEqual(assertion["contentSha256"], self.result["artifact"]["contentSha256"])
        self.assertEqual(assertion["subject"], "MU5101")
        self.assertEqual(assertion["field"], "operatingCarrier")
        self.assertEqual(assertion["value"], "MU")
        schema_runtime.normalize_archive(archive)

    def test_commit_refuses_a_duplicate(self):
        committed = self.registry.commit(empty_archive(), self.result, "MU5101", "operatingCarrier", "MU")
        # The same answer twice is the same artefact, and the archive refuses it.
        with self.assertRaises(schema_runtime.SchemaError) as caught:
            self.registry.commit(committed["archive"], self.result, "MU5101", "operatingCarrier", "MU")
        self.assertEqual(caught.exception.code, "duplicate_artifact_id")
        # A second retrieval of the same field is a second assertion, and the
        # deterministic id makes the caller say so explicitly.
        second = self.registry.call("search_flight_candidates", candidate_payload(2), WS, TRAVELLER)
        with self.assertRaises(schema_runtime.SchemaError) as caught:
            self.registry.commit(committed["archive"], second, "MU5101", "operatingCarrier", "MU")
        self.assertEqual(caught.exception.code, "duplicate_assertion_id")
        again = self.registry.commit(committed["archive"], second, "MU5101", "operatingCarrier", "MU",
                                     assertion_id="asr_second")
        self.assertEqual(len(again["archive"]["assertions"]), 2)
        self.assertEqual(len(again["archive"]["artifacts"]), 2)

    def test_commit_refuses_a_verified_assertion_without_a_digest(self):
        tampered = json.loads(json.dumps(self.result))
        tampered["trace"].pop("contentSha256")
        with self.assertRaises(ToolError):
            self.registry.commit(empty_archive(), tampered, "MU5101", "operatingCarrier", "MU")

    def test_commit_refuses_an_artefact_the_archive_does_not_hold(self):
        committed = self.registry.commit(empty_archive(), self.result, "MU5101", "operatingCarrier", "MU")
        archive = committed["archive"]
        archive["artifacts"] = []
        with self.assertRaises(schema_runtime.SchemaError) as caught:
            schema_runtime.normalize_archive(archive)
        self.assertEqual(caught.exception.code, "assertion_evidence_unknown")


class TraceTests(unittest.TestCase):
    def test_the_trace_is_bounded_and_records_outcomes(self):
        registry = build(FixtureProvider(), trace_limit=3)
        registry.enable(WS, TRAVELLER, "fixture")
        for day in range(1, 6):
            registry.call("search_flight_candidates", candidate_payload(day), WS, TRAVELLER)
        entries = registry.trace()
        self.assertEqual(len(entries), 3)
        self.assertTrue(all(entry["ok"] for entry in entries))
        self.assertTrue(all(entry["provider"] == "fixture" for entry in entries))
        registry.call("search_everything", {}, WS, TRAVELLER)
        self.assertEqual(len(registry.trace()), 3)


if __name__ == "__main__":
    unittest.main()
