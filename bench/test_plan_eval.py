import unittest

import plan_eval


class PlannerEvalTests(unittest.TestCase):
    def test_all_planner_contract_cases_pass(self):
        document = plan_eval.load_planner_cases()
        reports = [plan_eval.run_planner_case(case) for case in document["cases"]]
        failures = [(row["case"], row["failures"]) for row in reports if not row["ok"]]
        self.assertEqual(failures, [])
        self.assertEqual({row["bucket"] for row in reports},
                         {"local_only", "uncovered_dates", "memory_preferences",
                          "pareto_front", "fixture_offer", "expired_offer"})

    def test_pareto_eval_keeps_more_than_one_candidate(self):
        document = plan_eval.load_planner_cases()
        case = next(item for item in document["cases"] if item["id"] == "PG-04")
        result = plan_eval.run_planner_case(case)
        self.assertTrue(result["ok"])
        self.assertEqual(result["front"], ["a", "c"])


if __name__ == "__main__":
    unittest.main()
