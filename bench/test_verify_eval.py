"""Unit tests for the flight verification evaluation.

The evaluation is a judge, so these tests check the judge as well as the
engine: a report that fabricates a value, names the wrong flight, cites nothing
or reaches the network without a provider has to be caught by `judge`, or a
green table would mean nothing.

Author: HugoXK. Python standard library only.
"""
import contextlib
import copy
import hashlib
import io
import json
import math
import sys
import tempfile
import unittest
from pathlib import Path

import build_verify_cases
import verification
import verify_eval

ROOT = Path(__file__).resolve().parents[1]


class VerifyEvalTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.document = verify_eval.load_cases()
        cls.cases, cls.reports, cls.records = verify_eval.execute(cls.document)
        cls.shipped = verify_eval.summarize(cls.records)
        cls.shipped["determinism"] = verify_eval.determinism(cls.records)
        cls.grid = verify_eval.sweep(cls.cases, cls.reports)
        cls.point = verify_eval.operating_point(cls.grid)
        cls.candidate = verify_eval.first_candidate(cls.records)
        cls.abstainer = verify_eval.always_unknown(cls.cases)
        cls.thresholds = {"weight": verification.AUTO_ACCEPT_WEIGHT, "margin": verification.AUTO_ACCEPT_MARGIN}
        cls.conditions, cls.decision = verify_eval.decide(cls.shipped, cls.candidate, cls.abstainer,
                                                         cls.thresholds, cls.point)

    def test_cases_match_the_pinned_pack(self):
        built = build_verify_cases.build()
        self.assertEqual(built, self.document)
        self.assertEqual(build_verify_cases.render(built), verify_eval.CASES.read_text(encoding="utf-8"))
        self.assertEqual(self.document["format"], "aerion-verify-cases-v1")
        self.assertEqual([case["id"] for case in self.document["cases"]],
                         ["V-%04d" % index for index in range(1, len(self.document["cases"]) + 1)])
        self.assertEqual(sum(self.document["counts"].values()), len(self.document["cases"]))
        self.assertEqual(self.document["dataset"]["id"], "bts-t100-intl")

    def test_every_case_names_airports_the_product_holds(self):
        table = {row[0] for row in json.loads((ROOT / "data/airports.json").read_text(encoding="utf-8"))}
        for case in self.cases:
            for leg in [case["leg"]] + list(case.get("others") or []):
                for field in ("from", "to"):
                    if leg.get(field):
                        self.assertIn(leg[field], table, case["id"])
            for flight in case["world"]["flights"]:
                self.assertIn(flight["origin"], table, case["id"])
                self.assertIn(flight["destination"], table, case["id"])

    def test_shipped_engine_meets_the_contract(self):
        self.assertEqual(self.shipped["missionSuccess"], 1.0)
        self.assertEqual(self.shipped["failures"], [])
        self.assertEqual(self.shipped["identity"]["errors"], 0)
        self.assertGreaterEqual(self.shipped["identity"]["named"], verify_eval.MIN_NAMED)
        self.assertGreaterEqual(self.shipped["identity"]["lowerBound"], 0.995)
        self.assertEqual(self.shipped["registration"]["errors"], 0)
        self.assertGreaterEqual(self.shipped["registration"]["lowerBound"], 0.995)
        self.assertEqual(self.shipped["codeshare"]["errors"], 0)
        self.assertGreaterEqual(self.shipped["codeshare"]["lowerBound"], 0.99)
        self.assertEqual(self.shipped["unknown"]["violations"], 0)
        self.assertEqual(self.shipped["unknown"]["rate"], 1.0)
        self.assertEqual(self.shipped["values"]["wrong"], 0)
        self.assertEqual(self.shipped["values"]["missed"], 0)
        self.assertEqual(self.shipped["conflicts"]["reported"], self.shipped["conflicts"]["expected"])
        self.assertGreater(self.shipped["conflicts"]["expected"], 0)
        preferred = self.shipped["conflicts"]["preferredSource"]
        self.assertEqual(preferred["sample"], 40)
        self.assertEqual(preferred["named"], 40)
        self.assertEqual(preferred["lowerBound"], round(verify_eval.wilson_lower(40, 40), 5))
        self.assertEqual(preferred["declined"], 0)
        self.assertEqual(preferred["declinedCorrectly"], 0)
        self.assertEqual(self.shipped["traceability"], 1.0)
        # Precision and coverage side by side, for every dimension the world
        # states a value for.
        for name, row in self.shipped["dimensions"].items():
            self.assertEqual(row["wrong"], 0, name)
            self.assertEqual(row["missed"], 0, name)
            if row["expected"]:
                self.assertEqual(row["coverage"], 1.0, name)
                self.assertEqual(row["precision"], 1.0, name)
        self.assertGreaterEqual(self.shipped["dimensions"]["registration"]["precisionBound"], 0.995)
        self.assertGreaterEqual(self.shipped["dimensions"]["operating_carrier"]["precisionBound"], 0.99)
        self.assertEqual(self.shipped["dimensions"]["traveller_flew"]["expected"], 0)
        self.assertEqual(self.shipped["collectionViolations"], 0)
        self.assertEqual(self.shipped["egressWithoutProvider"], 0)
        self.assertEqual(self.shipped["determinism"], 1.0)
        self.assertEqual(self.decision, "keep the verification engine")
        self.assertTrue(all(self.conditions.values()), [name for name, ok in self.conditions.items() if not ok])

    def test_thresholds_are_the_measured_operating_point(self):
        self.assertEqual(self.thresholds, self.point)
        self.assertEqual(self.point, {"weight": 11.0, "margin": 1.0})
        clean = [row for row in self.grid if row["errors"] == 0]
        self.assertTrue(clean)
        # The operating point is the most permissive pair with no wrong identity.
        self.assertEqual(max(row["correct"] for row in clean), self.shipped["identity"]["named"])

    def test_the_ranking_refuses_what_the_first_candidate_gets_wrong(self):
        self.assertGreater(self.candidate["identity"]["errors"], 0)
        self.assertGreater(self.candidate["identity"]["named"], self.shipped["identity"]["named"])
        self.assertLess(self.candidate["identity"]["lowerBound"], self.shipped["identity"]["lowerBound"])

    def test_abstaining_cannot_win(self):
        self.assertEqual(self.abstainer["identity"]["named"], 0)
        self.assertEqual(self.abstainer["values"]["verified"], 0)
        self.assertEqual(self.abstainer["unknown"]["rate"], 1.0)
        self.assertGreater(self.abstainer["values"]["missed"], 0)

    def test_the_known_limit_is_reported_and_not_gated(self):
        limit = self.shipped["knownLimit"]
        self.assertEqual(limit["cases"], sum(1 for case in self.cases if case.get("limit")))
        self.assertGreater(limit["cases"], 0)
        self.assertEqual(limit["documented"], limit["cases"])
        self.assertEqual(limit["namedWrongly"], limit["cases"])
        self.assertEqual(self.shipped["cases"], len(self.cases) - limit["cases"])

    def test_wilson_lower_bound(self):
        self.assertEqual(verify_eval.wilson_lower(0, 0), 0.0)
        self.assertAlmostEqual(verify_eval.wilson_lower(690, 690), 0.99609, places=5)
        self.assertLess(verify_eval.wilson_lower(689, 690), 0.995)
        # With no error at all the bound is n / (n + z²): 539 conclusions are
        # the first that reach 99.5 %, and the evaluation asks for 600.
        self.assertLess(verify_eval.wilson_lower(538, 538), 0.995)
        self.assertGreaterEqual(verify_eval.wilson_lower(539, 539), 0.995)
        self.assertGreater(verify_eval.MIN_NAMED, 539)

    def test_the_judge_catches_a_fabricated_value(self):
        case = next(row for row in self.cases if row["bucket"] == "identity")
        report, opener = verify_eval.run_case(case)
        forged = copy.deepcopy(report)
        name = forged["dimensions"]["traveller_flew"]
        name.update({"state": verification.VERIFIED, "value": "yes"})
        verdict = verify_eval.judge(case, forged, opener)
        self.assertFalse(verdict["success"])
        self.assertEqual(verdict["fabricated"], 1)
        self.assertFalse(verdict["collectionSafe"])
        self.assertTrue(any("not unknown" in problem for problem in verdict["problems"]))

    def test_the_judge_catches_a_wrong_identity(self):
        case = next(row for row in self.cases if row["bucket"] == "identity" and row["expect"].get("named"))
        report, opener = verify_eval.run_case(case)
        forged = copy.deepcopy(report)
        forged["resolution"]["chosen"]["flightNumber"] = "ZZ9999"
        verdict = verify_eval.judge(case, forged, opener)
        self.assertFalse(verdict["success"])
        self.assertFalse(verdict["namedIsTruth"])
        self.assertTrue(any("named ZZ9999" in problem for problem in verdict["problems"]))

    def test_the_judge_catches_a_conclusion_without_a_citation(self):
        case = next(row for row in self.cases if row["bucket"] == "identity")
        report, opener = verify_eval.run_case(case)
        forged = copy.deepcopy(report)
        for name in verification.DIMENSIONS:
            if forged["dimensions"][name]["state"] == verification.VERIFIED:
                forged["dimensions"][name]["evidenceIds"] = []
                break
        verdict = verify_eval.judge(case, forged, opener)
        self.assertFalse(verdict["traceable"])
        self.assertFalse(verdict["success"])

    def test_the_judge_catches_a_proposal_the_traveller_may_not_approve(self):
        case = next(row for row in self.cases if row["bucket"] == "identity" and row["expect"].get("proposals"))
        report, opener = verify_eval.run_case(case)
        forged = copy.deepcopy(report)
        forged["proposals"].append({"field": "status", "to": "flown", "evidenceIds": [], "writable": True, "reason": ""})
        verdict = verify_eval.judge(case, forged, opener)
        self.assertFalse(verdict["collectionSafe"])
        self.assertFalse(verdict["success"])

    def test_the_judge_catches_egress_without_a_provider(self):
        case = next(row for row in self.cases if row["bucket"] == "no_provider")
        report, opener = verify_eval.run_case(case)
        self.assertEqual(opener.requests, [])
        self.assertFalse(verify_eval.judge(case, report, opener)["egress"])

        class Reached:
            requests = [object()]
            answers = []

        verdict = verify_eval.judge(case, report, Reached())
        self.assertTrue(verdict["egress"])
        self.assertEqual(verdict["egressWithoutProvider"], 1)
        self.assertFalse(verdict["success"])

    def test_the_judge_catches_a_suggestion_that_names_another_source(self):
        case = next(row for row in self.cases if row["expect"].get("suggestions"))
        report, opener = verify_eval.run_case(case)
        forged = copy.deepcopy(report)
        conflict = next(item for item in forged["conflicts"] if item["kind"] == "source_vs_source")
        other = next(source for source in conflict["sources"] if source["value"] != conflict["proposed"]["to"])
        conflict["proposed"] = dict(conflict["proposed"], to=other["value"])
        verdict = verify_eval.judge(case, forged, opener)
        self.assertFalse(verdict["success"])
        self.assertEqual(verdict["suggestionsNamed"], 0)
        self.assertTrue(any("not the preferred source" in problem for problem in verdict["problems"]))

    def test_the_judge_catches_a_missing_or_disallowed_suggestion(self):
        case = next(row for row in self.cases if row["expect"].get("suggestions"))
        report, opener = verify_eval.run_case(case)
        forged = copy.deepcopy(report)
        conflict = next(item for item in forged["conflicts"] if item["kind"] == "source_vs_source")
        conflict["proposed"] = None
        verdict = verify_eval.judge(case, forged, opener)
        self.assertFalse(verdict["success"])
        self.assertEqual(verdict["suggestionsNamed"], 0)
        self.assertTrue(any("no suggestion names the preferred source" in problem for problem in verdict["problems"]))
        field = next(iter(case["expect"]["suggestions"]))
        declined_case = copy.deepcopy(case)
        declined_case["expect"]["suggestions"][field] = None
        verdict = verify_eval.judge(declined_case, report, opener)
        self.assertFalse(verdict["success"])
        self.assertEqual(verdict["suggestionsDeclined"], 1)
        self.assertEqual(verdict["suggestionsDeclinedCorrect"], 0)
        self.assertTrue(any("where the rule proposes none" in problem for problem in verdict["problems"]))

    def test_every_bucket_is_present_and_answered(self):
        buckets = {row["bucket"] for row in self.records}
        self.assertEqual(buckets, set(self.document["counts"]))
        self.assertEqual(len(self.records), len(self.cases))
        for row in self.records:
            self.assertGreaterEqual(row["unknownExpected"] + row["verified"] + row["wrong"] + row["missed"]
                                    + row["conflictedExpected"], len(verification.DIMENSIONS))


    def test_the_report_path_creates_its_parent_folder(self):
        # `--out` may name a folder that does not exist yet; the report is
        # still written, and nothing else is created beside it.
        with tempfile.TemporaryDirectory() as folder:
            target = Path(folder) / "metrics" / "nested" / "verify-report.json"
            verify_eval.write_report(str(target), "{}\n")
            self.assertEqual(json.loads(target.read_text(encoding="utf-8")), {})
            self.assertEqual(sorted(item.name for item in (Path(folder) / "metrics").iterdir()),
                             ["nested"])

    def test_the_report_names_its_format_and_the_fixture_it_ran(self):
        raw = verify_eval.CASES.read_bytes()
        out = io.StringIO()
        argv = sys.argv
        try:
            sys.argv = ["verify_eval.py", "--json"]
            with contextlib.redirect_stdout(out):
                verify_eval.main()
        finally:
            sys.argv = argv
        report = json.loads(out.getvalue())
        self.assertEqual(report["format"], "aerion-verify-cases-v1")
        self.assertEqual(report["fixture"], {
            "path": "bench/verify-cases.json",
            "format": "aerion-verify-cases-v1",
            "sha256": hashlib.sha256(raw).hexdigest(),
            "bytes": len(raw),
            "cases": len(json.loads(raw)["cases"]),
        })
        identity = report["shipped"]["identity"]
        self.assertLessEqual(identity["matched"], identity["resolvable"])
        self.assertEqual(identity["coverage"],
                         round(identity["matched"] / max(1, identity["resolvable"]), 4))
        # The point and its one-sided 95 % Wilson lower bound are both in the
        # report, and the bound is the Wilson bound of that point.
        named, correct = identity["named"], identity["correct"]
        z = 1.6448536269514722
        share = correct / named
        wilson = ((share + z * z / (2 * named)
                   - z * math.sqrt(share * (1 - share) / named + z * z / (4 * named * named)))
                  / (1 + z * z / named))
        self.assertAlmostEqual(identity["lowerBound"], wilson, places=5)
        self.assertLessEqual(identity["lowerBound"], share)


if __name__ == "__main__":
    unittest.main()
