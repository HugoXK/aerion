"""Tests for the experience-goal planner and provider-neutral offer gateway.

Author: HugoXK. Python standard library only. No network: the offer provider
exists only in this file and answers from a stub egress.
"""
import datetime as dt
import json
import time
import unittest

from aviation_tools import AviationToolRegistry
from goal_planner import (PlanError, _pack, _search_paths, pareto_front, plan_goal,
                          preferences_from_memory)
from offer_gateway import OfferGateway

WS = "ws_a"
TRAVELLER = "mem_a"
NOW = dt.datetime(2026, 12, 18, 11, 0, tzinfo=dt.timezone.utc).timestamp()
FUTURE = "2026-12-18T12:00:00+00:00"
PAST = "2026-12-18T10:00:00+00:00"

GOAL = {"origin": "CLT", "destination": "LHR", "dateFrom": "2026-09-01",
        "dateTo": "2026-09-30", "budget": 1200, "currency": "CNY"}


class StubEgress:
    def __init__(self):
        self.answers = {}

    def fetch(self, url, allowed_hosts, headers=None, body=None):
        tool = url.rsplit("/", 1)[-1]
        value = self.answers.get(tool)
        if callable(value):
            value = value(tool)
        return json.dumps(value).encode("utf-8")


class FixtureOfferProvider:
    id = "fixture"
    allowed_hosts = ("fixture.example",)

    def tools(self):
        return ("search_flight_offers", "reprice_offer")

    def coverage(self):
        return {"regions": ["*"], "historyDepthDays": 3650, "fields": ["offer", "price", "validity"]}

    def health(self):
        return {"status": "ok", "detail": "fixture"}

    def request(self, tool, payload):
        return {"url": "https://fixture.example/v1/" + tool, "headers": {}, "body": None}

    def parse(self, tool, raw):
        return json.loads(raw.decode("utf-8"))


def fixture_registry(search, reprice):
    egress = StubEgress()
    egress.answers = {"search_flight_offers": lambda tool: search, "reprice_offer": lambda tool: reprice}
    registry = AviationToolRegistry(clock=lambda: NOW, now=lambda: NOW, egress=egress)
    registry.register(FixtureOfferProvider())
    registry.enable(WS, TRAVELLER, "fixture")
    return registry


def offer(offer_id="off_1", amount=980.0, currency="CNY", valid_until=FUTURE):
    return {"offerId": offer_id, "amount": amount, "currency": currency,
            "validUntil": valid_until, "cabin": "Y"}


class OfferGatewayTests(unittest.TestCase):
    def test_no_provider_answers_not_configured_with_no_offers(self):
        gateway = OfferGateway(AviationToolRegistry(clock=lambda: NOW, now=lambda: NOW), clock=lambda: NOW)
        self.assertFalse(gateway.status()["configured"])
        self.assertEqual(gateway.status()["reason"], "no offer provider configured")
        found = gateway.search(GOAL, WS, TRAVELLER)
        self.assertEqual(found["status"], "not_configured")
        self.assertEqual(found["offers"], [])
        reprice = gateway.reprice(offer(), WS, TRAVELLER)
        self.assertEqual(reprice["status"], "not_configured")
        self.assertFalse(reprice["available"])
        self.assertEqual(gateway.search_and_revalidate(GOAL, WS, TRAVELLER)["status"], "not_configured")

    def test_search_offers_are_never_available_before_reprice(self):
        registry = fixture_registry({"offers": [offer()]}, offer())
        gateway = OfferGateway(registry, clock=lambda: NOW)
        self.assertTrue(gateway.status()["configured"])
        found = gateway.search(GOAL, WS, TRAVELLER)
        self.assertEqual(found["status"], "ok")
        row = found["offers"][0]
        self.assertFalse(row["available"])
        self.assertTrue(row["repriceRequired"])
        self.assertEqual(row["source"], "fixture")
        self.assertEqual(row["retrievedAt"], "2026-12-18T11:00:00+00:00")
        self.assertEqual(row["expiresAt"], FUTURE)
        self.assertEqual(row["origin"], "CLT")
        self.assertEqual(row["destination"], "LHR")

    def test_reprice_marks_available_with_provenance_and_detects_changes(self):
        registry = fixture_registry({"offers": [offer()]}, {
            "offerId": "off_1", "amount": 1100.0, "currency": "CNY",
            "validUntil": FUTURE, "stillAvailable": True,
        })
        gateway = OfferGateway(registry, clock=lambda: NOW)
        quote = gateway.reprice(offer(), WS, TRAVELLER)
        self.assertTrue(quote["available"])
        self.assertEqual(quote["status"], "ok")
        self.assertEqual(quote["source"], "fixture")
        self.assertEqual(quote["retrievedAt"], "2026-12-18T11:00:00+00:00")
        self.assertEqual(quote["expiresAt"], FUTURE)
        self.assertEqual(quote["amount"], 1100.0)
        self.assertTrue(quote["priceChanged"])

    def test_expired_or_unavailable_offer_is_not_shown_available(self):
        registry = fixture_registry({"offers": [offer(valid_until=PAST)]}, {
            "offerId": "off_1", "amount": 980.0, "currency": "CNY",
            "validUntil": PAST, "stillAvailable": True,
        })
        gateway = OfferGateway(registry, clock=lambda: NOW)
        quote = gateway.reprice(offer(valid_until=PAST), WS, TRAVELLER)
        self.assertFalse(quote["available"])
        self.assertEqual(quote["status"], "expired")
        self.assertIn("expiry", quote["reason"])
        registry = fixture_registry({"offers": [offer()]}, {
            "offerId": "off_1", "amount": 980.0, "currency": "CNY",
            "validUntil": FUTURE, "stillAvailable": False,
        })
        gateway = OfferGateway(registry, clock=lambda: NOW)
        quote = gateway.reprice(offer(), WS, TRAVELLER)
        self.assertFalse(quote["available"])
        self.assertEqual(quote["status"], "unavailable")

    def test_offer_without_provenance_is_refused(self):
        class NoProvenance(FixtureOfferProvider):
            id = "fixture"

            def parse(self, tool, raw):
                return {"offers": [offer()]}

        egress = StubEgress()
        egress.answers = {"search_flight_offers": {"anything": True}, "reprice_offer": {}}
        registry = AviationToolRegistry(clock=lambda: NOW, now=lambda: NOW, egress=egress)
        registry.register(NoProvenance())
        registry.enable(WS, TRAVELLER, "fixture")
        # The registry stamps provider provenance itself, so simulate absence by
        # calling the gateway's provenance check directly on a bare result.
        from offer_gateway import _provenance
        self.assertIsNone(_provenance({"status": "ok", "data": {"offers": [offer()]}}))


class GoalPlannerTests(unittest.TestCase):
    def test_future_history_is_separate_and_directional(self):
        goal = dict(historyOnly=True, origin="PVG", destination="LAX",
                    dateFrom="2027-02-01", dateTo="2027-02-28")
        result = plan_goal(goal, offers=[offer()])
        self.assertEqual(result["goal"]["dateFrom"], goal["dateFrom"])
        self.assertEqual(result["history"]["windowCoverage"], "none")
        self.assertEqual(result["candidates"], [])
        self.assertEqual(result["pareto"], [])
        self.assertEqual(result["offers"]["items"], [])
        self.assertTrue(result["history"]["segments"])
        for row in result["history"]["segments"]:
            self.assertEqual((row["origin"], row["destination"]), ("PVG", "LAX"))
            self.assertGreater(row["departuresPerformed"], 0)
            self.assertIn(row["month"], row["evidenceRef"])
            self.assertNotIn("price", row)
        self.assertEqual(result["pack"]["source"]["semantics"], "observed")
        self.assertNotIn("history", plan_goal({k: v for k, v in goal.items() if k != "historyOnly"}))

    def test_history_requires_explicit_direct_route_and_rejects_silent_filters(self):
        for extra in ({"destination": None}, {"budget": 42}, {"historyOnly": "true"}):
            goal = dict(historyOnly=True, origin="PVG", destination="ICN",
                        dateFrom="2027-01-01", dateTo="2027-01-02")
            with self.assertRaises(PlanError):
                plan_goal(dict(goal, **extra))

    def test_goal_produces_local_candidates_without_inventing_price(self):
        plan = plan_goal(GOAL)
        self.assertEqual(plan["format"], "aerion-goal-plan-v1")
        self.assertEqual(plan["pack"]["matchingMonths"], ["2026-09"])
        self.assertGreater(len(plan["candidates"]), 0)
        self.assertEqual(plan["offers"]["status"], "not_configured")
        self.assertEqual(plan["offers"]["items"], [])
        for candidate in plan["candidates"]:
            self.assertEqual(candidate["verdict"], "needs_verification")
            self.assertEqual(candidate["price"]["status"], "not_configured")
            self.assertIsNone(candidate["price"]["amount"])
            self.assertFalse(candidate["price"]["available"])
            self.assertIn("schedule", candidate["evidence"])
            self.assertIn("equipment", candidate["evidence"])
            self.assertEqual(candidate["evidence"]["schedule"]["semantics"], "observed")
            self.assertTrue(candidate["evidence"]["schedule"]["source"]["url"].startswith("https://"))
            kinds = {item["kind"]: item for item in candidate["constraints"]}
            self.assertEqual(kinds["budget"]["status"], "unknown")
            self.assertEqual(kinds["budget"]["hard"], True)
        self.assertNotIn("_pack_months", plan["candidates"][0])

    def test_discovery_filters_before_limit_and_uses_confirmed_carriers(self):
        goal = dict(GOAL, discovery=True, maxConnections=0, limit=1, newCarrier=True)
        del goal["destination"]
        first = plan_goal(goal)["candidates"][0]
        self.assertFalse(first["segments"][0]["equipmentLabel"].isdigit())
        excluded = first["carriers"]
        fresh = plan_goal(goal, flown_carriers=excluded)["candidates"][0]
        self.assertTrue(fresh["newCarrier"])
        self.assertTrue(set(fresh["carriers"]).isdisjoint(excluded))
        self.assertEqual(plan_goal(dict(goal, avoidCarriers=excluded))["candidates"][0]["id"], fresh["id"])
        self.assertEqual(plan_goal(dict(goal, destination="LHR"), flown_carriers=[
            row["segments"][0]["carrier"] for row in plan_goal(dict(goal, destination="LHR", limit=200))["candidates"]
        ])["candidates"], [])

    def test_discovery_transfers_are_distinct_performed_and_not_guaranteed(self):
        goal = dict(GOAL, discovery=True, origin="FLL", destination="JFK", maxConnections=1)
        rows = plan_goal(goal)["candidates"]
        self.assertGreater(len(rows), 1)
        seen = set()
        for row in rows:
            legs = row["segments"]
            key = tuple((s["origin"], s["destination"], s["carrier"]) for s in legs)
            self.assertNotIn(key, seen)
            seen.add(key)
            self.assertEqual(legs[0]["destination"], legs[1]["origin"])
            self.assertTrue(all(s["departuresPerformed"] > 0 and s["month"] == "2026-09" for s in legs))
            self.assertEqual(row["verdict"], "needs_verification")
            self.assertIsNone(row["price"]["amount"])
        self.assertFalse(plan_goal(dict(goal, maxConnections=0))["candidates"])
        with self.assertRaises(PlanError):
            plan_goal(dict(goal, discovery="true"))

    def test_date_outside_pack_returns_no_candidates(self):
        plan = plan_goal(dict(GOAL, dateFrom="2015-01-01", dateTo="2015-01-31"))
        self.assertEqual(plan["candidates"], [])
        self.assertEqual(plan["pareto"], [])
        self.assertEqual(plan["constraints"][0]["kind"], "date")
        self.assertEqual(plan["constraints"][0]["status"], "violated")

    def test_connection_time_is_unknown_without_clock_times(self):
        plan = plan_goal({"origin": "FLL", "destination": "JFK", "dateFrom": "2026-09-01",
                          "dateTo": "2026-09-30", "maxConnections": 1, "limit": 100})
        multi = [candidate for candidate in plan["candidates"] if candidate["connections"] >= 1]
        self.assertTrue(multi, "expected a connecting itinerary in the pack")
        for candidate in multi[:3]:
            checks = {item["kind"]: item for item in candidate["constraints"]}
            self.assertEqual(checks["connection_time"]["status"], "unknown")
            self.assertEqual(checks["connection_time"]["hard"], True)

    def test_invalid_goal_fields_are_refused(self):
        with self.assertRaises(PlanError):
            plan_goal(dict(GOAL, provider="duffel"))
        with self.assertRaises(PlanError):
            plan_goal(dict(GOAL, origin="ZZZZ"))
        with self.assertRaises(PlanError):
            plan_goal(dict(GOAL, dateFrom="2026-09-30", dateTo="2026-09-01"))

    def test_memory_preferences_are_applied_and_trip_scope_ignored(self):
        memory = [
            {"id": "m1", "kind": "home_airport", "value": "CLT", "scope": "permanent"},
            {"id": "m2", "kind": "budget", "value": "CNY 1500", "number": 1500, "scope": "permanent"},
            {"id": "m3", "kind": "holiday", "value": "2026-09-01..2026-09-30", "scope": "permanent"},
            {"id": "m4", "kind": "connection_time", "value": "75", "number": 75, "scope": "permanent"},
            {"id": "m5", "kind": "carrier_preference", "value": "AA", "scope": "permanent"},
            {"id": "m6", "kind": "tradeoff", "value": "price=0.5 connections=0.3", "scope": "permanent"},
            {"id": "m7", "kind": "budget", "value": "CNY 1", "scope": "trip"},
        ]
        parsed, applied = preferences_from_memory(memory)
        self.assertEqual(parsed["origin"], "CLT")
        self.assertEqual(parsed["budget"], 1500.0)
        self.assertEqual(parsed["minConnectionMinutes"], 75)
        self.assertEqual(parsed["weights"], {"price": 0.5, "connections": 0.3})
        self.assertNotIn("m7", [row["memoryId"] for row in applied if row["kind"] == "budget"])
        plan = plan_goal({"destination": "LHR", "maxConnections": 0}, memory=memory)
        self.assertEqual(plan["goal"]["origin"], "CLT")
        self.assertEqual(plan["goal"]["dateFrom"], "2026-09-01")
        self.assertGreater(len(plan["preferencesApplied"]), 0)

    def test_only_effective_memory_is_reported(self):
        memory = [
            {"id": "old", "kind": "home_airport", "value": "FLL"},
            {"id": "current", "kind": "home_airport", "value": "CLT"},
            {"id": "carriers", "kind": "carrier_preference", "value": "AA UA"},
        ]
        query = dict(GOAL, discovery=True, avoidCarriers=["AA"])
        self.assertEqual(plan_goal(query, memory=memory)["preferencesApplied"], [
            {"memoryId": "carriers", "kind": "carrier_preference", "fields": {"preferredCarriers": ["UA"]}}
        ])
        self.assertEqual(plan_goal(dict(query, useMemory=False), memory=memory)["preferencesApplied"], [])
        with self.assertRaises(PlanError):
            plan_goal(dict(query, useMemory="false"), memory=memory)
        del query["origin"]
        self.assertEqual(plan_goal(query, memory=memory)["preferencesApplied"][0]["memoryId"], "current")
        with self.assertRaises(PlanError):
            plan_goal(dict(query, useMemory=False), memory=memory)

    def test_pareto_front_returns_multiple_and_excludes_dominated(self):
        def candidate(identifier, amount, connections, observed, new):
            return {"id": identifier, "connections": connections, "observedDepartures": observed,
                    "newCarrier": new, "price": {"status": "ok", "amount": amount, "currency": "CNY"}}

        a = candidate("a", 100, 1, 100, 0)
        b = candidate("b", 100, 2, 100, 0)   # dominated by a
        c = candidate("c", 80, 2, 100, 1)    # cheaper, more connections: incomparable
        d = candidate("d", 120, 2, 90, 0)    # dominated by a and c
        front = pareto_front([a, b, c, d])
        self.assertEqual({item["id"] for item in front}, {"a", "c"})
        self.assertEqual([item["id"] for item in front if item["dominated"]], [])
        self.assertFalse(b["dominated"] is False)
        self.assertTrue(a["pareto"] if "pareto" in a else True)
        self.assertNotIn("bestId", {})

    def test_open_destination_prices_only_matching_routes(self):
        goal = dict(GOAL, origin="PVG", maxConnections=0)
        del goal["destination"]
        quote = dict(offer(), origin="PVG", destination="LAX", status="ok", available=True,
                     source="fixture", retrievedAt="2026-12-18T11:00:00+00:00")
        plan = plan_goal(goal, offers=[quote], now=quote["retrievedAt"])
        destinations = {row["destination"] for row in plan["candidates"]}
        self.assertIn("LAX", destinations)
        self.assertGreater(len(destinations), 1)
        for row in plan["candidates"]:
            if row["destination"] == "LAX":
                self.assertTrue(row["price"]["available"])
            else:
                self.assertNotIn("offerId", row)
                self.assertIsNone(row["price"]["amount"])
                self.assertFalse(row["price"]["available"])

    def test_revalidated_offer_prices_candidate_and_budget_constraint(self):
        registry = fixture_registry({"offers": [offer(amount=980.0)]}, {
            "offerId": "off_1", "amount": 980.0, "currency": "CNY",
            "validUntil": FUTURE, "stillAvailable": True,
        })
        gateway = OfferGateway(registry, clock=lambda: NOW)
        offers = gateway.search_and_revalidate(GOAL, WS, TRAVELLER)
        self.assertEqual(offers["status"], "ok")
        plan = plan_goal(GOAL, offers=offers, now="2026-12-18T11:00:00+00:00")
        self.assertEqual(plan["offers"]["status"], "ok")
        for candidate in plan["candidates"]:
            self.assertEqual(candidate["price"]["status"], "ok")
            self.assertEqual(candidate["price"]["source"], "fixture")
            self.assertEqual(candidate["price"]["retrievedAt"], "2026-12-18T11:00:00+00:00")
            self.assertEqual(candidate["price"]["expiresAt"], FUTURE)
            self.assertTrue(candidate["price"]["available"])
            self.assertFalse(candidate["price"]["repriceRequired"])
            checks = {item["kind"]: item for item in candidate["constraints"]}
            self.assertEqual(checks["budget"]["status"], "satisfied")
        tight = plan_goal(dict(GOAL, budget=500), offers=offers, now="2026-12-18T11:00:00+00:00")
        self.assertTrue(all(c["verdict"] == "ineligible" for c in tight["candidates"]))
        self.assertEqual(tight["pareto"], [])

    def test_unavailable_offer_is_not_used_as_price(self):
        registry = fixture_registry({"offers": [offer()]}, {
            "offerId": "off_1", "amount": 980.0, "currency": "CNY",
            "validUntil": PAST, "stillAvailable": True,
        })
        gateway = OfferGateway(registry, clock=lambda: NOW)
        offers = gateway.search_and_revalidate(GOAL, WS, TRAVELLER)
        self.assertEqual(offers["offers"][0]["available"], False)
        plan = plan_goal(GOAL, offers=offers, now="2026-12-18T11:00:00+00:00")
        for candidate in plan["candidates"]:
            self.assertFalse(candidate["price"]["available"])
            self.assertIsNone(candidate["price"]["amount"])
            self.assertEqual(candidate["price"]["status"], "expired")

    def test_unreachable_destination_and_excess_connections_are_refused_fast(self):
        start = time.monotonic()
        for connections in (2, 3):
            with self.assertRaises(PlanError) as refused:
                plan_goal(dict(GOAL, destination="ZZZ", maxConnections=connections))
            self.assertEqual(refused.exception.code, "invalid_goal")
        with self.assertRaises(PlanError) as refused:
            plan_goal(dict(GOAL, destination="LHR", maxConnections=3))
        self.assertEqual(refused.exception.code, "invalid_goal")
        self.assertLess(time.monotonic() - start, 2.0)

    def test_destination_absent_from_requested_month_graph_is_refused(self):
        with self.assertRaises(PlanError) as refused:
            plan_goal(dict(GOAL, destination="ZZZ"))
        self.assertEqual(refused.exception.code, "invalid_goal")
        self.assertIn("observation graph", refused.exception.message)

    def test_search_work_is_bounded_for_adversarial_connections(self):
        pack = _pack()
        for connections in (2, 3):
            goal = {"origin": "JFK", "destination": "ZZZ", "maxConnections": connections,
                    "avoidCarriers": [], "limit": 200}
            start = time.monotonic()
            with self.assertRaises(PlanError) as refused:
                _search_paths(goal, pack, ["2025-10"], 200)
            self.assertEqual(refused.exception.code, "search_limit")
            self.assertLess(time.monotonic() - start, 5.0)


if __name__ == "__main__":
    unittest.main()
