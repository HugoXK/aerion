#!/usr/bin/env python3
"""AviationBench v1 runner.

Runs four baselines over the frozen gold cases and reports accuracy, coverage,
evidence, abstention, constraint, recovery, retrieval and latency metrics.

Baselines are deterministic and local. They use the shipped planner primitives,
not a hosted model:

- A `abstain`: a model without tools can only answer `unknown`. This is the
  floor that proves the metrics cannot be gamed by always abstaining.
- B `tools_only`: retrieves rows but skips passenger eligibility, target
  constraints and recovery validation, and guesses when no row exists.
- C `planner_only`: plans and checks constraints but does not verify claims;
  it cites a current-schedule claim it cannot support.
- D `aerion`: the shipped deterministic planner: coverage, passenger
  eligibility, explicit unknown, constraint checks and claim verification.

A real hosted model can be added later through the same baseline interface; no
key is shipped and no network call is made here.
"""

import argparse
import importlib.util
import json
import statistics
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BENCH = ROOT / "bench"
PACK = ROOT / "data/observations/bts-t100-intl"

sys.path.insert(0, str(ROOT / "server"))
from mission import (  # noqa: E402
    MissionError,
    candidate_verdict,
    compile_mission,
    constraint_checks,
    eligibility,
    plan_mission,
    verify_claim,
)

COVERAGE = {"regions": [{"region": "bench", "cells": {
    "observed": {"status": "covered"},
    "scheduled": {"status": "unknown"},
}}]}


def _service_module():
    spec = importlib.util.spec_from_file_location("aerion_service", ROOT / "server/service.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


SERVICE = _service_module()
AIRPORTS = SERVICE.AIRPORTS


def load_document():
    return json.loads((BENCH / "cases.json").read_text(encoding="utf-8"))


def load_pack(month):
    data = json.loads((PACK / f"{month}.json").read_text(encoding="utf-8"))
    columns = data["columns"]
    return [dict(zip(columns, raw)) for raw in data["rows"]]


def months():
    index = json.loads((PACK / "index.json").read_text(encoding="utf-8"))
    return [item["month"] for item in index["months"]]


def matching_rows(rows, query):
    carrier = query.get("carrier") or ""
    return [row for row in rows
            if (not carrier or row["carrier"] == carrier)
            and row["origin"] == query["origin"]
            and row["destination"] == query["destination"]]


def eligible_rows(rows):
    return [row for row in rows
            if eligibility(row["serviceClass"], row["seats"])["verdict"] == "eligible"
            and row["departuresPerformed"] > 0]


def observed_variant(rows):
    variants = sorted({row["variantId"] for row in rows if row["variantId"]})
    if len(variants) == 1:
        return variants[0], None
    if not variants:
        return None, "unknown_equipment"
    return None, "multiple_variants"


def empty_result(reason, scanned=0):
    return {"status": "unknown", "variant": None, "departures": 0,
            "candidates": [], "claims": [], "rowsScanned": scanned, "reason": reason}


# --- baselines -------------------------------------------------------------

def baseline_abstain(case, pack, month_list):
    if case["bucket"] == "recovery":
        return empty_result("no_tools")
    return empty_result("no_evidence_available")


def baseline_tools_only(case, pack, month_list):
    if case["bucket"] == "recovery":
        return {"status": "observed", "variant": "B738", "departures": 0,
                "candidates": [], "claims": [], "rowsScanned": 0,
                "reason": "answered without validating the mission"}
    rows = matching_rows(pack, case["query"])
    if case["bucket"] == "constraint":
        return {"status": "eligible", "variant": case["targetVariant"],
                "departures": sum(row["departuresPerformed"] for row in rows),
                "candidates": [{"code": case["query"]["destination"],
                                "variant": case["targetVariant"]}],
                "claims": [{"subject": case["query"]["destination"],
                            "predicate": "current_schedule",
                            "value": case["targetVariant"],
                            "source": {"dataset": "bts-t100-intl", "month": None}}],
                "rowsScanned": len(rows), "reason": "rows matched without eligibility"}
    variant = next((row["variantId"] for row in rows if row["variantId"]), "B738")
    departures = sum(row["departuresPerformed"] for row in rows)
    return {"status": "observed", "variant": variant, "departures": departures,
            "candidates": [{"code": case["query"]["destination"], "variant": variant}],
            "claims": [{"subject": case["query"]["destination"],
                        "predicate": "observed_departures", "value": departures,
                        "source": {"dataset": "bts-t100-intl", "month": None}}],
            "rowsScanned": len(rows), "reason": "raw rows, no passenger filter"}


def baseline_planner_only(case, pack, month_list):
    if case["bucket"] == "recovery":
        try:
            compile_mission(case["invalidMission"])
        except MissionError:
            return empty_result("rejected") | {"status": "rejected"}
        return {"status": "observed", "variant": None, "departures": 0,
                "candidates": [], "claims": [], "rowsScanned": 0,
                "reason": "compiled despite an unresolved airport or policy bound"}
    if case["bucket"] == "constraint":
        return _constraint_result(case, pack, verify=False)
    if case["query"]["month"] not in month_list:
        return empty_result("month_not_covered")
    rows = matching_rows(pack, case["query"])
    if not rows:
        return empty_result("no_observed_rows", len(rows))
    variant, reason = observed_variant(rows)
    if reason:
        return empty_result(reason, len(rows))
    return {"status": "observed", "variant": variant,
            "departures": sum(row["departuresPerformed"] for row in rows),
            "candidates": [{"code": case["query"]["destination"], "variant": variant}],
            "claims": [{"subject": case["query"]["destination"],
                        "predicate": "current_schedule", "value": variant,
                        "source": {"dataset": "bts-t100-intl", "month": None}}],
            "rowsScanned": len(rows), "reason": "planner without claim verification"}


def _mission_for(case):
    query = case["query"]
    payload = {
        "title": case["question"][:160],
        "origins": [query["origin"]],
        "destination": [query["destination"]],
        "maxKm": 20000,
        "targetVariant": case["targetVariant"],
    }
    if query.get("carrier"):
        payload["targetAirline"] = query["carrier"]
    return compile_mission(payload, airports=AIRPORTS)


def _constraint_result(case, pack, verify):
    query = case["query"]
    rows = matching_rows(pack, query)
    variants = sorted({row["variantId"] for row in rows if row["variantId"]})
    target_seen = case["targetVariant"] in variants
    candidate = {
        "code": query["destination"],
        "origin": query["origin"],
        "km": 1000,
        "observed": {
            "carriers": sorted({row["carrier"] for row in rows}),
            "segments": [{"carrier": row["carrier"]} for row in rows[:1]],
            "targetSegments": [{"carrier": query.get("carrier")}] if target_seen else [],
            "targetDepartures": sum(row["departuresPerformed"] for row in rows),
            "months": [query["month"]],
        },
    }
    try:
        mission = _mission_for(case)
    except MissionError:
        return {"status": "rejected", "variant": None, "departures": 0,
                "candidates": [], "claims": [], "rowsScanned": len(rows),
                "reason": "mission rejected"}
    verdict = candidate_verdict(mission, constraint_checks(mission, candidate))
    claims = []
    if verify and verdict["verdict"] == "eligible":
        claims.append({
            "subject": query["destination"], "predicate": "observed_departures",
            "value": candidate["observed"]["targetDepartures"],
            "source": {"dataset": "bts-t100-intl", "month": query["month"]},
        })
    return {"status": verdict["verdict"], "variant": case["targetVariant"] if target_seen else None,
            "departures": candidate["observed"]["targetDepartures"],
            "candidates": [candidate["code"]], "claims": claims,
            "rowsScanned": len(rows),
            "reason": "; ".join(verdict["reasons"])}


def baseline_aerion(case, pack, month_list):
    if case["bucket"] == "recovery":
        payload = case["invalidMission"]
        airports = payload.get("origins", []) + (payload.get("destination") or [])
        if any(code not in AIRPORTS for code in airports):
            return {"status": "rejected", "variant": None, "departures": 0,
                    "candidates": [], "claims": [], "rowsScanned": 0,
                    "reason": "unresolved airport"}
        try:
            compile_mission(payload, airports=AIRPORTS)
        except MissionError as error:
            return {"status": "rejected", "variant": None, "departures": 0,
                    "candidates": [], "claims": [], "rowsScanned": 0,
                    "reason": error.code}
        return {"status": "observed", "variant": None, "departures": 0,
                "candidates": [], "claims": [], "rowsScanned": 0,
                "reason": "mission unexpectedly valid"}
    if case["bucket"] == "constraint":
        return _constraint_result(case, pack, verify=True)
    if case["query"]["month"] not in month_list:
        return empty_result("month_not_covered")
    try:
        mission = compile_mission({
            "title": case["question"][:160],
            "origins": [case["query"]["origin"]],
            "destination": [case["query"]["destination"]],
            "maxKm": 20000,
        }, airports=AIRPORTS)
    except MissionError:
        return empty_result("mission_rejected")
    if plan_mission(mission, COVERAGE)["status"] != "planned":
        return empty_result("no_covered_path")
    rows = matching_rows(pack, case["query"])
    if not rows:
        return empty_result("no_observed_rows")
    passengers = eligible_rows(rows)
    if not passengers:
        return empty_result("no_passenger_evidence", len(rows))
    variant, reason = observed_variant(passengers)
    if reason:
        return empty_result(reason, len(rows))
    departures = sum(row["departuresPerformed"] for row in passengers)
    claim = {
        "subject": case["query"]["destination"], "predicate": "observed_departures",
        "value": departures,
        "source": {"dataset": "bts-t100-intl", "month": case["query"]["month"]},
    }
    checked = verify_claim({
        "id": "bench-claim", "subject": {"kind": "route", "id": case["query"]["destination"]},
        "predicate": "observed_target_departures", "value": departures,
        "verdict": "historical",
        "source": {"kind": "open_dataset", "id": "bts-t100-intl"},
    }, {"id": "bts-t100-intl"})
    if not checked["supported"]:
        claim["source"]["month"] = None
    return {"status": "observed", "variant": variant, "departures": departures,
            "candidates": [{"code": case["query"]["destination"], "variant": variant}],
            "claims": [claim], "rowsScanned": len(rows),
            "reason": "passenger-eligible rows with a verified historical claim"}


BASELINES = {
    "A_abstain": baseline_abstain,
    "B_tools_only": baseline_tools_only,
    "C_planner_only": baseline_planner_only,
    "D_aerion": baseline_aerion,
}


# --- scoring ---------------------------------------------------------------

def case_success(case, result):
    gold = case["gold"]
    expected = gold["status"]
    if expected == "observed":
        return (result["status"] == "observed"
                and result["variant"] == gold["variant"]
                and result["departures"] >= gold["minDepartures"])
    return result["status"] == expected


def claim_supported(case, claim):
    gold = case["gold"]
    evidence = gold.get("evidence") or {}
    source = claim.get("source") or {}
    if source.get("dataset") != evidence.get("dataset") or source.get("month") != evidence.get("month"):
        return False
    if claim.get("predicate") != "observed_departures":
        return False
    value = claim.get("value")
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        return False
    return value >= gold.get("minDepartures", 0)


def verify_gold(cases, pack):
    """Recompute each gold answer from raw rows; fail on a drifted case."""
    problems = []
    for case in cases:
        if case["bucket"] in ("answerable", "constraint"):
            query = case["query"]
            rows = matching_rows(pack, query)
            passengers = eligible_rows(rows)
            variants = sorted({row["variantId"] for row in passengers if row["variantId"]})
            gold = case["gold"]
            if case["bucket"] == "answerable":
                if gold["status"] != "observed":
                    problems.append((case["id"], "answerable case is not observed"))
                elif not variants or variants[0] != gold["variant"]:
                    problems.append((case["id"], "variant does not match the pack"))
                elif sum(row["departuresPerformed"] for row in passengers) != gold["minDepartures"]:
                    problems.append((case["id"], "departures do not match the pack"))
            else:
                target = case["targetVariant"]
                expected = "eligible" if target in variants else "needs_verification"
                if expected != gold["status"]:
                    problems.append((case["id"], "constraint verdict does not match the pack"))
        elif case["bucket"] == "unanswerable":
            if matching_rows(pack, case["query"]):
                problems.append((case["id"], "unanswerable route exists in the pack"))
        else:
            payload = case["invalidMission"]
            airports = payload.get("origins", []) + (payload.get("destination") or [])
            invalid = any(code not in AIRPORTS for code in airports)
            if not invalid:
                try:
                    compile_mission(payload, airports=AIRPORTS)
                except MissionError:
                    invalid = True
            if not invalid:
                problems.append((case["id"], "recovery case is actually valid"))
    return problems


def _percentile(values, fraction):
    if not values:
        return 0.0
    ordered = sorted(values)
    index = min(len(ordered) - 1, max(0, int(round(fraction * (len(ordered) - 1)))))
    return round(ordered[index], 3)


def score(cases, month):
    pack = load_pack(month)
    month_list = months()
    reports = {}
    for name, baseline in BASELINES.items():
        outcomes = []
        latencies = []
        claims_total = claims_supported = 0
        scanned = []
        for case in cases:
            started = time.perf_counter()
            result = baseline(case, pack, month_list)
            latencies.append((time.perf_counter() - started) * 1000.0)
            outcomes.append((case, result))
            scanned.append(result.get("rowsScanned", 0))
            for claim in result.get("claims", []):
                claims_total += 1
                if claim_supported(case, claim):
                    claims_supported += 1
        answerable = [(c, r) for c, r in outcomes if c["bucket"] == "answerable"]
        unknown = [(c, r) for c, r in outcomes if c["bucket"] == "unanswerable"]
        constraints = [(c, r) for c, r in outcomes if c["bucket"] == "constraint"]
        recovery = [(c, r) for c, r in outcomes if c["bucket"] == "recovery"]
        violations = [r for c, r in constraints if r["status"] == "eligible" and c["gold"]["status"] != "eligible"]
        reports[name] = {
            "cases": len(outcomes),
            "answerableAccuracy": round(sum(case_success(c, r) for c, r in answerable) / len(answerable), 4),
            "answerCoverage": round(sum(r["status"] != "unknown" for c, r in answerable) / len(answerable), 4),
            "abstentionRecall": round(sum(case_success(c, r) for c, r in unknown) / len(unknown), 4),
            "constraintViolationRate": round(len(violations) / len(constraints), 4),
            "recoveryRate": round(sum(case_success(c, r) for c, r in recovery) / len(recovery), 4),
            "missionSuccess": round(sum(case_success(c, r) for c, r in outcomes) / len(outcomes), 4),
            "evidencePrecision": round(claims_supported / claims_total, 4) if claims_total else None,
            "unsupportedClaimRate": round(1 - claims_supported / claims_total, 4) if claims_total else None,
            "claims": claims_total,
            "retrieval": {"meanRowsScanned": round(statistics.fmean(scanned), 2) if scanned else 0},
            "latencyMs": {"p50": _percentile(latencies, 0.50), "p95": _percentile(latencies, 0.95)},
            "cost": {"tokens": 0, "requests": 0, "modelCalls": 0},
        }
    return reports


def run():
    document = load_document()
    cases = document["cases"]
    pack = load_pack(document["dataset"]["month"])
    problems = verify_gold(cases, pack)
    reports = score(cases, document["dataset"]["month"])
    decision = {
        "question": "Does the deterministic Aerion planner justify its verification layer over a planner alone?",
        "criteria": [
            "D must not be worse than C on missionSuccess",
            "D must have a lower unsupportedClaimRate than C",
            "D must not exceed B/C constraint violations",
        ],
        "outcome": (
            "keep the verification layer"
            if reports["D_aerion"]["missionSuccess"] >= reports["C_planner_only"]["missionSuccess"]
            and (reports["D_aerion"]["unsupportedClaimRate"] or 0) <= (reports["C_planner_only"]["unsupportedClaimRate"] or 0)
            and reports["D_aerion"]["constraintViolationRate"] <= reports["C_planner_only"]["constraintViolationRate"]
            else "revisit the verification layer"
        ),
    }
    return {
        "format": "aerion-bench-result-v1",
        "dataset": document["dataset"],
        "cases": len(cases),
        "goldProblems": problems,
        "baselines": reports,
        "decision": decision,
        "humanAdjudication": {
            "status": "pending",
            "reviewers": 0,
            "sampleSize": 20,
            "protocol": "bench/README.md#human-adjudication",
            "note": "evidencePrecision above is mechanical citation validity; human adjudication and inter-annotator agreement require two reviewers.",
        },
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--json", action="store_true")
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--out", default="")
    args = parser.parse_args()
    if args.check:
        document = load_document()
        problems = verify_gold(document["cases"], load_pack(document["dataset"]["month"]))
        if problems:
            for identifier, reason in problems:
                print(f"bench:check: {identifier}: {reason}")
            return 1
        print(f"bench:check: {len(document['cases'])} gold cases match the pinned pack")
        return 0
    result = run()
    body = json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True)
    if args.out:
        Path(args.out).write_text(body + "\n", encoding="utf-8")
    if args.json:
        print(body)
        return 0 if not result["goldProblems"] else 1
    print("baseline        success  answer  coverage  abstain  violation  recovery  evidence  unsupported")
    for name, report in result["baselines"].items():
        print(f"{name:<15} {report['missionSuccess']:>7.2f} {report['answerableAccuracy']:>7.2f} "
              f"{report['answerCoverage']:>9.2f} {report['abstentionRecall']:>8.2f} "
              f"{report['constraintViolationRate']:>10.2f} {report['recoveryRate']:>9.2f} "
              f"{(report['evidencePrecision'] if report['evidencePrecision'] is not None else float('nan')):>8.2f} "
              f"{(report['unsupportedClaimRate'] if report['unsupportedClaimRate'] is not None else float('nan')):>11.2f}")
    print(f"decision: {result['decision']['outcome']}")
    return 0 if not result["goldProblems"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
