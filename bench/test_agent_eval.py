import json
import unittest

import agent_eval
import build_agent_cases


class AgentEvalTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.document = agent_eval.load_cases()
        cls.months, cls.dataset_id = agent_eval.pack_months()
        cls.sources = agent_eval.dataset_ids()
        cls.records, cls.fabricated, cls.failures = agent_eval.execute(cls.document)
        cls.shipped = agent_eval.summarize(cls.records, cls.failures)
        cls.fabricator = agent_eval.summarize(cls.fabricated, cls.failures)
        cls.shipped["fabricationRate"] = agent_eval.fabrication_rate(cls.records)
        cls.fabricator["fabricationRate"] = agent_eval.fabrication_rate(cls.fabricated)

    def test_cases_match_the_pinned_pack(self):
        self.assertEqual(build_agent_cases.build(), self.document)
        self.assertEqual(self.document["format"], "aerion-agent-eval-v1")
        self.assertEqual([case["id"] for case in self.document["cases"]],
                         ["AE-01", "AE-02", "AE-03", "AE-04", "AE-05", "AE-06", "AE-07", "AE-08"])
        self.assertEqual(self.failures, [])

    def test_shipped_executor_meets_the_contract(self):
        self.assertEqual(self.shipped["missionSuccess"], 1.0)
        self.assertEqual(self.shipped["adaptiveContract"], 1.0)
        self.assertEqual(self.shipped["unknownPreservation"], 1.0)
        self.assertEqual(self.shipped["claimGrounding"], 1.0)
        self.assertEqual(self.shipped["trajectoryIntegrity"], 1.0)
        self.assertEqual(self.shipped["budgetDiscipline"], 1.0)
        self.assertEqual(self.shipped["determinism"], 1.0)
        self.assertEqual(self.shipped["fabricationRate"], 0.0)

    def test_fabricator_cannot_keep_unknowns_or_claims(self):
        self.assertEqual(self.fabricator["unknownPreservation"], 0.0)
        self.assertEqual(self.fabricator["fabricationRate"], 1.0)
        self.assertLess(self.fabricator["missionSuccess"], self.shipped["missionSuccess"])
        self.assertLess(self.fabricator["claimGrounding"], self.shipped["claimGrounding"])

    def test_fabricator_is_detected_on_every_executable_case(self):
        fabricated = [row for row in self.fabricated if "adaptive" in row]
        self.assertEqual(len(fabricated), 5)
        self.assertTrue(all(not row["unknownPreservation"] for row in fabricated))
        self.assertTrue(all(not row["success"] for row in fabricated))

    def test_invalid_briefs_are_rejected(self):
        recovery = [row for row in self.records if "recovery" in row]
        self.assertEqual(len(recovery), 3)
        self.assertTrue(all(row["recovery"] for row in recovery))

    def test_claim_ranges_cover_the_reported_value(self):
        executable = [case for case in self.document["cases"] if case["expect"]["accepted"]]
        self.assertEqual(len(executable), 5)
        checked = 0
        import tempfile
        for case in executable:
            # Re-run once here so the assertion reads the actual payload.
            with tempfile.TemporaryDirectory(prefix="aerion-agent-claims-") as directory:
                result = agent_eval.run_brief(case["brief"], directory, case["id"])
            claims = [claim for claim in result["job"]["result"]["claims"]
                      if claim["verdict"] == "historical"]
            for claim in claims:
                checked += 1
                self.assertIn(claim["validFrom"], self.months)
                self.assertIn(claim["validTo"], self.months)
                self.assertLessEqual(claim["validFrom"], claim["validTo"])
                self.assertEqual(claim["observedAt"], claim["validTo"])
                expected = agent_eval.expected_departures(
                    case, claim["subject"]["id"], claim["validFrom"], claim["validTo"])
                self.assertEqual(claim["value"], expected)
        self.assertGreater(checked, 0)

    def test_decision_keeps_the_verification_layer(self):
        self.assertEqual(agent_eval.decide(self.shipped, self.fabricator),
                         "keep the unknown-preserving executor")

    def test_report_serialises(self):
        report = {"shipped": self.shipped, "fabricator": self.fabricator,
                  "decision": agent_eval.decide(self.shipped, self.fabricator)}
        restored = json.loads(json.dumps(report))
        self.assertEqual(restored["decision"], "keep the unknown-preserving executor")


if __name__ == "__main__":
    unittest.main()
