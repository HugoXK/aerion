#!/usr/bin/env python3
"""Route evidence regression evaluation: does availability claim more than the evidence says?

Cases are frozen in `bench/route-evidence-cases.json`. Each case is one
candidate with the explicit scoped evidence the node holds for it, the
dataset coverage and what the mission requested, beside the assessment that
is expected and the truth of the case. The evaluation runs fully offline
through `mission.availability_assessment` alone; no network, provider, paid
API or telemetry is involved.

The report names, with its denominator:

- `falsePositiveCurrentServiceClaims`: cases where current service was
  claimed although no valid published schedule operates the pair on the
  requested date;
- `falsePositiveRouteClaims`: cases where a route level was claimed although
  no evidence that can establish a route exists: a reverse leg, another
  airport in the metro area, a stale schedule, another airline, a marketing
  relationship or an operation without passenger service;
- `abstentions`: cases answered with a level that claims no route, and how
  many of them hold a route (`unexpectedAbstentions`);
- `coverage`: the share of cases that hold a route and reached a route level.

`--check` fails on any false positive, any unexpected abstention, any
assessment that differs from its frozen expectation, and any difference from
the shared response in `test/fixtures/agent-result/route-evidence.json`,
which the Atelier and the API tests read. `--write-fixture` rebuilds that
response with the product's own report pipeline.

Author: HugoXK. Python standard library only.
"""

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "server"))

import agent_result  # noqa: E402
import mission as mission_module  # noqa: E402

CASES = ROOT / "bench" / "route-evidence-cases.json"
FIXTURE = ROOT / "test" / "fixtures" / "agent-result" / "route-evidence.json"
REPORT_FORMAT = "aerion-route-evidence-report-v1"
CASES_FORMAT = "aerion-route-evidence-cases-v1"
ROUTE_LEVELS = ("published_schedule", "historical_observation")


def load_cases():
    document = json.loads(CASES.read_text(encoding="utf-8"))
    if document.get("format") != CASES_FORMAT:
        raise SystemExit("unsupported case file: %s" % document.get("format"))
    unstated = [case["id"] for case in document["cases"] if "pairInScope" not in (case.get("coverage") or {})]
    if unstated:
        # The scope is a premise of the assessment; a frozen case must state it.
        raise SystemExit("cases do not state the observation scope (pairInScope): %s" % ", ".join(unstated))
    return document


def assess(case):
    """The assessment the shipped code derives for one case."""
    return mission_module.availability_assessment(
        case["candidate"], scoped=case["scoped"], coverage=case["coverage"], requested=case["requested"])


def evaluate(cases):
    """Score every case against its truth and its frozen expectation."""
    report = {"format": REPORT_FORMAT, "caseFile": CASES.relative_to(ROOT).as_posix(),
              "denominator": len(cases), "falsePositiveCurrentServiceClaims": 0,
              "falsePositiveRouteClaims": 0, "abstentions": 0, "unexpectedAbstentions": 0,
              "routeCases": 0, "routeCasesReached": 0, "expectationMismatches": [], "levels": {}}
    for case in cases:
        assessment = assess(case)
        level, truth = assessment["level"], case["truth"]
        report["levels"][level] = report["levels"].get(level, 0) + 1
        if assessment["currentService"] == "scheduled" and not truth["currentService"]:
            report["falsePositiveCurrentServiceClaims"] += 1
        if level in ROUTE_LEVELS and not truth["route"]:
            report["falsePositiveRouteClaims"] += 1
        if level not in ROUTE_LEVELS:
            report["abstentions"] += 1
            report["unexpectedAbstentions"] += int(bool(truth["route"]))
        if truth["route"]:
            report["routeCases"] += 1
            report["routeCasesReached"] += int(level in ROUTE_LEVELS)
        if any(assessment[key] != value for key, value in case["expected"].items()):
            report["expectationMismatches"].append(case["id"])
    report["coverage"] = (round(report["routeCasesReached"] / report["routeCases"], 4)
                          if report["routeCases"] else None)
    return report


def scope_premise_mismatches(document, cases):
    """Frozen cases whose stated pairInScope differs from the shipped rule on the node's pack."""
    import service  # noqa: E402  (imported here: only this check needs the node module)
    return [case["id"] for case in cases
            if case["coverage"].get("pairInScope") is not service.pair_in_observation_scope(case["candidate"], document["dataset"])]


def passed(report):
    return (report["falsePositiveCurrentServiceClaims"] == 0 and report["falsePositiveRouteClaims"] == 0
            and report["unexpectedAbstentions"] == 0 and not report["expectationMismatches"])


def build_response(cases, document):
    """The report the product would give for these candidates, through its own pipeline.

    Built with the mission, claim and AgentResult code the node ships, so the
    Atelier and the API tests read one response that the planner could have
    produced. Candidates are grouped with the planner's own ranking.
    """
    origins = sorted({case["candidate"]["origin"] for case in cases})
    spec = mission_module.compile_mission({"title": "Route evidence regression", "missionId": "route-evidence",
                                           "origins": origins, "maxKm": 20000})
    airports = {}
    codes = {case["candidate"]["code"] for case in cases} | set(origins)
    for row in json.loads((ROOT / "data" / "airports.json").read_text(encoding="utf-8")):
        if row[0] in codes:
            airports[row[0]] = tuple(row)
    generated, candidates, claims = "2026-12-25T00:00:00.000Z", [], []
    for case in cases:
        candidate = dict(case["candidate"], name=airports[case["candidate"]["code"]][1],
                         country=airports[case["candidate"]["code"]][4],
                         reason="route evidence regression case")
        observation = next((entry for entry in case["scoped"] if entry["kind"] == "historical_observation"), None)
        if observation is not None and observation.get("passenger", True) and case["expected"]["level"] == "historical_observation":
            candidate["observed"] = {"segments": 1, "departuresPerformed": 1, "targetSegments": 0, "targetDepartures": 0,
                                     "firstMonth": observation["window"]["first"], "lastMonth": observation["window"]["last"],
                                     "months": [observation["window"]["last"]], "carriers": observation["operators"], "variants": []}
        candidate["availability"] = assess(case)
        candidate["constraints"] = mission_module.constraint_checks(spec, candidate)
        candidate["verdict"] = mission_module.candidate_verdict(spec, candidate["constraints"])
        candidate["claims"] = mission_module.annotate_claims(
            mission_module.build_claims(spec, candidate, document["dataset"], generated), document["dataset"], generated)
        # One airport can appear in several cases; a claim id is unique in a report.
        for claim in candidate["claims"]:
            claim["id"] = "%s@%s" % (claim["id"], case["id"])
        claims += candidate["claims"]
        candidates.append(candidate)
    candidates = mission_module.rank_by_evidence(candidates)
    plan = {"status": "planned", "steps": [], "reasons": []}
    observations = {"available": True, "dataset": document["dataset"], "months": ["2026-01", "2026-06"],
                    "routes": [], "originsObserved": True}
    return agent_result.build_agent_result(
        spec, "run-route-evidence", "ready", {"title": "Route evidence regression", "origins": origins, "maxKm": 20000},
        candidates, claims, plan, {"regions": []}, [], airports, [], [], observations)


def fixture_matches(response, fixture):
    """The committed fixture carries the same candidates, order and assessments."""
    mine = [(item["code"], item["origin"], item["availability"]) for item in response["candidates"]]
    theirs = [(item["code"], item["origin"], item["availability"]) for item in fixture["candidates"]]
    return mine == theirs


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--check", action="store_true", help="fail when the shipped assessment misses the contract")
    parser.add_argument("--json", action="store_true", help="emit the report as JSON")
    parser.add_argument("--write-fixture", action="store_true", help="rewrite the shared response fixture")
    args = parser.parse_args(argv)
    document = load_cases()
    response = build_response(document["cases"], document)
    if args.write_fixture:
        FIXTURE.write_text(json.dumps(response, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    report = evaluate(document["cases"])
    report["scopePremiseMismatches"] = scope_premise_mismatches(document, document["cases"])
    fixture = json.loads(FIXTURE.read_text(encoding="utf-8")) if FIXTURE.is_file() else None
    report["fixture"] = {"path": FIXTURE.relative_to(ROOT).as_posix(),
                         "matches": bool(fixture is not None and fixture_matches(response, fixture))}
    if args.json:
        print(json.dumps(report, indent=2, ensure_ascii=False))
    else:
        print("Route evidence evaluation v1 · %d cases · false positive current service %d · false positive route %d"
              % (report["denominator"], report["falsePositiveCurrentServiceClaims"], report["falsePositiveRouteClaims"]))
        print("abstentions %d (unexpected %d) · coverage %s · expectation mismatches %d · fixture matches %s"
              % (report["abstentions"], report["unexpectedAbstentions"], report["coverage"],
                 len(report["expectationMismatches"]), report["fixture"]["matches"]))
        print("scope premise mismatches %d · %s" % (len(report["scopePremiseMismatches"]),
                                                    ", ".join(report["scopePremiseMismatches"]) or "none"))
    if args.check and not (passed(report) and report["fixture"]["matches"] and not report["scopePremiseMismatches"]):
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
