"""HTTP tests for the local experience-goal planner route: a real loopback node.

Author: HugoXK. Python standard library only.
"""
import time
import unittest

from test_tool_routes import Node

GOAL = {"origin": "CLT", "destination": "LHR", "dateFrom": "2026-09-01",
        "dateTo": "2026-09-30", "budget": 1200, "currency": "CNY"}


class PlannerRouteTests(unittest.TestCase):
    def setUp(self):
        self.node = Node(self)
        self.token = self.node.local_token()

    def test_plan_needs_the_local_token(self):
        response = self.node.call("POST", "/api/plan", body={"goal": GOAL})
        self.assertEqual(response.status, 401)

    def test_plan_returns_local_candidates_and_no_offers_without_a_provider(self):
        response = self.node.call("POST", "/api/plan", body={"goal": GOAL}, token=self.token)
        self.assertEqual(response.status, 200)
        payload = response.json()
        self.assertEqual(payload["format"], "aerion-goal-plan-v1")
        self.assertEqual(payload["offers"]["status"], "not_configured")
        self.assertEqual(payload["offers"]["items"], [])
        self.assertIn("local-data-only", payload["offers"]["reason"])
        self.assertGreater(len(payload["candidates"]), 0)
        self.assertGreater(len(payload["pareto"]), 0)
        for candidate in payload["candidates"]:
            self.assertEqual(candidate["price"]["status"], "not_configured")
            self.assertIsNone(candidate["price"]["amount"])
            self.assertFalse(candidate["price"]["available"])
            self.assertIn("observed", candidate["evidence"]["schedule"]["semantics"])
            self.assertEqual(candidate["verdict"], "needs_verification")
        self.assertIn("bts-t100-intl", payload["pack"]["datasetId"])

    def test_plan_refuses_unknown_fields_and_missing_dates(self):
        response = self.node.call("POST", "/api/plan", body={"goal": dict(GOAL, provider="duffel")},
                                  token=self.token)
        self.assertEqual(response.status, 400)
        response = self.node.call("POST", "/api/plan", body={"goal": {"origin": "CLT", "destination": "LHR"}},
                                  token=self.token)
        self.assertEqual(response.status, 400)

    def test_direct_history_explains_geography_and_partial_overlap(self):
        goal = dict(historyOnly=True, origin="PVG", destination="ICN",
                    dateFrom="2026-09-15", dateTo="2026-10-15")
        response = self.node.call("POST", "/api/plan", body={"goal": goal}, token=self.token)
        self.assertEqual(response.status, 200, response.raw)
        result = response.json()
        self.assertEqual(result["history"]["status"], "outside_us_scope")
        self.assertEqual(result["history"]["windowCoverage"], "partial")
        self.assertEqual(result["pack"]["matchingMonths"], ["2026-09"])
        self.assertEqual(result["history"]["segments"], [])
        self.assertEqual(result["candidates"], [])

    def test_plan_does_not_invent_schedule_for_uncovered_dates(self):
        response = self.node.call("POST", "/api/plan",
                                  body={"goal": dict(GOAL, dateFrom="2015-01-01", dateTo="2015-01-31")},
                                  token=self.token)
        self.assertEqual(response.status, 200)
        payload = response.json()
        self.assertEqual(payload["candidates"], [])
        self.assertEqual(payload["pareto"], [])
        self.assertEqual(payload["constraints"][0]["kind"], "date")
        self.assertEqual(payload["constraints"][0]["status"], "violated")

    def test_plan_refuses_unreachable_destinations_and_excess_connections_fast(self):
        start = time.monotonic()
        goals = (dict(GOAL, destination="ZZZ"),
                 dict(GOAL, maxConnections=2),
                 dict(GOAL, destination="ZZZ", maxConnections=3))
        for goal in goals:
            response = self.node.call("POST", "/api/plan", body={"goal": goal}, token=self.token)
            self.assertEqual(response.status, 400)
        self.assertLess(time.monotonic() - start, 3.0)


if __name__ == "__main__":
    unittest.main()
