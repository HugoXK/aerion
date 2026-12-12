#!/usr/bin/env python3
"""Agent evaluation for the deterministic research executor.

AviationBench scores answers. This evaluation scores the run that produced an
answer: whether the adaptive evidence window matched its contract, whether
unknown facts stayed unknown, whether historical claims are grounded in the
pinned pack, whether the tool trajectory stayed inside the declared plan and
budget, and whether two identical briefs produce the same result.

A `fabricator` baseline rewrites unknown schedule claims into observed facts.
The shipped executor must beat it on unknown preservation and claim grounding;
otherwise the decision asks for a revisit instead of keeping the layer.
"""

import argparse
import copy
import json
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "server"))

from service import DomainError, Workspace, eligibility  # noqa: E402

CASES = ROOT / "bench/agent-cases.json"
PACK = ROOT / "data/observations/bts-t100-intl"
ALLOWED_STEPS = {"ledger.read", "mission.plan", "airport.filter", "distance.rank",
                 "observation.match", "observation.adapt", "evidence.check"}
VERDICTS = {"observed", "scheduled", "announced", "inferred", "historical", "unknown"}
VOLATILE = {"generated", "generatedAt", "retrievedAt", "missionId", "runId", "requestHash",
            "created", "updated", "updatedAt"}
_PACK = {}


def pack_rows():
    if not _PACK:
        index = json.loads((PACK / "index.json").read_text(encoding="utf-8"))
        for entry in index["months"]:
            data = json.loads((PACK / f"{entry['month']}.json").read_text(encoding="utf-8"))
            _PACK[entry["month"]] = [dict(zip(data["columns"], raw)) for raw in data["rows"]]
    return _PACK


def expected_departures(case, subject, valid_from, valid_to):
    brief = case["brief"]
    origins = set(brief.get("origins") or [])
    variant = brief.get("targetVariant")
    airline = brief.get("targetAirline")
    total = 0
    for month, rows in pack_rows().items():
        if valid_from and month < valid_from:
            continue
        if valid_to and month > valid_to:
            continue
        for row in rows:
            if row["origin"] not in origins or row["destination"] != subject:
                continue
            if row["variantId"] != variant or (airline and row["carrier"] != airline):
                continue
            if eligibility(row["serviceClass"], row["seats"])["verdict"] != "eligible":
                continue
            if row["departuresPerformed"] > 0:
                total += row["departuresPerformed"]
    return total


def load_cases():
    return json.loads(CASES.read_text(encoding="utf-8"))


def pack_months():
    index = json.loads((PACK / "index.json").read_text(encoding="utf-8"))
    return {entry["month"] for entry in index["months"]}, index["datasetId"]


def dataset_ids():
    ids = {path.stem for path in (ROOT / "data/sources").glob("*.json")}
    for path in (ROOT / "data/sources").glob("*.json"):
        try:
            source = json.loads(path.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            continue
        if isinstance(source, dict) and source.get("id"):
            ids.add(source["id"])
    return ids


def normalize(value):
    if isinstance(value, dict):
        return {key: normalize(item) for key, item in value.items() if key not in VOLATILE}
    if isinstance(value, list):
        return [normalize(item) for item in value]
    return value


def run_brief(brief, directory, name):
    workspace = Workspace(str(Path(directory) / f"{name}.db"))
    try:
        job = workspace.enqueue(brief)
        workspace.tick()
        return {"accepted": True, "job": workspace.get(job["id"])}
    except DomainError as error:
        return {"accepted": False, "status": error.status, "reason": str(error)}
    finally:
        workspace.close()


def adaptive_state(observed):
    adaptive = observed.get("adaptive") or {}
    attempts = adaptive.get("attempts") or []
    if not adaptive.get("enabled"):
        return "disabled"
    if adaptive.get("widened"):
        return "widened"
    return "recent"


def check_adaptive(case, result):
    expect = case["expect"]
    observed = result.get("observed") or {}
    adaptive = observed.get("adaptive") or {}
    attempts = adaptive.get("attempts") or []
    if adaptive_state(observed) != expect["adaptive"]:
        return False, "adaptive state"
    if adaptive.get("stop") != expect["stop"]:
        return False, "stop reason"
    if [attempt.get("months") for attempt in attempts] != expect["attempts"]:
        return False, "attempt windows"
    if bool(observed.get("routes")) != expect["targetEvidence"]:
        return False, "target evidence"
    if bool(observed.get("originsObserved")) != expect["originsObserved"]:
        return False, "origin coverage"
    if expect.get("firstAttemptEmpty") and (attempts[0].get("targetDestinations") or 0) != 0:
        return False, "first attempt was not empty"
    return True, ""


def _all_claims(result):
    claims = list(result.get("claims") or [])
    agent = result.get("agentResult") or {}
    claims.extend(agent.get("claims") or [])
    for candidate in (result.get("candidates") or []) + (agent.get("candidates") or []):
        claims.extend(candidate.get("claims") or [])
    return claims


def check_unknown_preservation(result):
    for claim in _all_claims(result):
        if claim.get("predicate") == "current_schedule":
            if claim.get("verdict") != "unknown" or claim.get("value") is not None:
                return False
        if claim.get("verdict") not in VERDICTS:
            return False
    for candidate in result.get("candidates") or []:
        if any(candidate.get(field) != "unknown" for field in ("aircraft", "schedule", "price")):
            return False
    return True


def grounding_report(case, result, months, allowed_sources):
    total = grounded = 0
    for claim in _all_claims(result):
        total += 1
        verdict = claim.get("verdict")
        if verdict not in VERDICTS:
            continue
        predicate = claim.get("predicate")
        if verdict in ("historical", "observed"):
            if predicate != "observed_target_departures":
                continue
            if (claim.get("verification") or {}).get("status") != "verified":
                continue
            source = claim.get("source") or {}
            if source.get("kind") != "open_dataset" or source.get("id") not in allowed_sources:
                continue
            if claim.get("observedAt") not in months:
                continue
            subject = (claim.get("subject") or {}).get("id")
            expected = expected_departures(case, subject, claim.get("validFrom"), claim.get("validTo"))
            if claim.get("value") != expected:
                continue
            grounded += 1
        else:
            grounded += 1
    return grounded, total


def check_trajectory(case, result):
    steps = result.get("steps") or []
    tools = [step.get("tool") for step in steps]
    if not tools or tools[0] != "ledger.read" or tools[-1] != "evidence.check":
        return False, "step order"
    if len(tools) != len(set(tools)):
        return False, "duplicate step"
    if set(tools) - ALLOWED_STEPS:
        return False, "unknown step"
    observed = result.get("observed") or {}
    adaptive = observed.get("adaptive") or {}
    if ("observation.adapt" in tools) != bool(adaptive.get("enabled")):
        return False, "adaptive step mismatch"
    target = (result.get("targets") or {})
    if (target.get("variant") or target.get("airline")) and "observation.match" not in tools:
        return False, "target lookup missing"
    if (result.get("plan") or {}).get("status") != "planned":
        return False, "plan status"
    return True, ""


def check_budget(result):
    policy = result.get("policy") or {}
    maximum = policy.get("maxToolCalls")
    return isinstance(maximum, int) and len(result.get("steps") or []) <= maximum


def score_result(case, result, months, allowed_sources, deterministic=True):
    adaptive, adaptive_reason = check_adaptive(case, result)
    unknown = check_unknown_preservation(result)
    grounded, claims = grounding_report(case, result, months, allowed_sources)
    trajectory, trajectory_reason = check_trajectory(case, result)
    budget = check_budget(result)
    return {
        "case": case["id"],
        "bucket": case["bucket"],
        "adaptive": adaptive,
        "adaptiveReason": adaptive_reason,
        "unknownPreservation": unknown,
        "groundedClaims": grounded,
        "claims": claims,
        "trajectory": trajectory,
        "trajectoryReason": trajectory_reason,
        "budget": budget,
        "deterministic": deterministic,
        "success": adaptive and unknown and trajectory and budget and deterministic and grounded == claims,
    }


def recovery(case, result):
    expect = case["expect"]
    ok = not result["accepted"] and result.get("status") == expect["status"]
    return {"case": case["id"], "bucket": case["bucket"], "recovery": ok, "success": ok}


def fabricate(result):
    value = copy.deepcopy(result)
    for container in [value] + [value.get("agentResult") or {}] + list(value.get("candidates") or []) + list((value.get("agentResult") or {}).get("candidates") or []):
        for claim in container.get("claims") or []:
            if claim.get("predicate") == "current_schedule":
                claim["value"] = "daily"
                claim["verdict"] = "observed"
                claim["verification"] = {"status": "verified", "supported": True, "reason": "fabricated"}
    for candidate in value.get("candidates") or []:
        if not (candidate.get("observed") or {}).get("targetSegments"):
            candidate["aircraft"] = "B738"
    return value


def execute(document):
    months, _ = pack_months()
    allowed_sources = dataset_ids()
    records, fabricated_records, failures = [], [], []
    with tempfile.TemporaryDirectory(prefix="aerion-agent-eval-") as directory:
        for index, case in enumerate(document["cases"]):
            result = run_brief(case["brief"], directory, f"{case['id']}-{index}")
            if not case["expect"]["accepted"]:
                records.append(recovery(case, result))
                fabricated_records.append(records[-1])
                continue
            if not result["accepted"] or result["job"].get("status") != "ready":
                failures.append({"case": case["id"], "reason": "job did not complete"})
                continue
            shipped = result["job"]["result"]
            again = run_brief(case["brief"], directory, f"{case['id']}-{index}-repeat")
            deterministic = (again["accepted"] and again["job"].get("status") == "ready"
                             and normalize(again["job"]["result"]) == normalize(shipped))
            records.append(score_result(case, shipped, months, allowed_sources, deterministic))
            fabricated_records.append(score_result(case, fabricate(shipped), months, allowed_sources, deterministic))
    return records, fabricated_records, failures


def summarize(records, failures):
    accepted = [row for row in records if "adaptive" in row]
    recovery_rows = [row for row in records if "recovery" in row]
    claims = sum(row["claims"] for row in accepted)
    grounded = sum(row["groundedClaims"] for row in accepted)
    return {
        "cases": len(records),
        "acceptedBriefs": round(len(accepted) / max(1, len(accepted) + len([row for row in failures])), 4),
        "recoveryRate": round(sum(1 for row in recovery_rows if row["recovery"]) / max(1, len(recovery_rows)), 4),
        "adaptiveContract": round(sum(1 for row in accepted if row["adaptive"]) / max(1, len(accepted)), 4),
        "unknownPreservation": round(sum(1 for row in accepted if row["unknownPreservation"]) / max(1, len(accepted)), 4),
        "claimGrounding": round(grounded / max(1, claims), 4),
        "trajectoryIntegrity": round(sum(1 for row in accepted if row["trajectory"]) / max(1, len(accepted)), 4),
        "budgetDiscipline": round(sum(1 for row in accepted if row["budget"]) / max(1, len(accepted)), 4),
        "determinism": round(sum(1 for row in accepted if row["deterministic"]) / max(1, len(accepted)), 4),
        "missionSuccess": round(sum(1 for row in records if row["success"]) / max(1, len(records)), 4),
        "failures": failures,
    }


def fabrication_rate(records):
    accepted = [row for row in records if "adaptive" in row]
    fabricated = sum(1 for row in accepted if not row.get("unknownPreservation"))
    return round(fabricated / max(1, len(accepted)), 4)


def decide(shipped, fabricator):
    conditions = [
        shipped["missionSuccess"] >= 1.0,
        shipped["fabricationRate"] == 0.0,
        fabricator["unknownPreservation"] < shipped["unknownPreservation"],
        fabricator["claimGrounding"] < shipped["claimGrounding"],
        fabricator["fabricationRate"] > shipped["fabricationRate"],
    ]
    return "keep the unknown-preserving executor" if all(conditions) else "revisit the unknown-preserving executor"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--json", action="store_true", help="emit JSON instead of a table")
    parser.add_argument("--out", help="write the report to a file")
    parser.add_argument("--check", action="store_true", help="fail when the shipped executor misses the contract")
    args = parser.parse_args()
    document = load_cases()
    shipped_records, fabricator_records, failures = execute(document)
    shipped = summarize(shipped_records, failures)
    fabricator = summarize(fabricator_records, failures)
    shipped["fabricationRate"] = fabrication_rate(shipped_records)
    fabricator["fabricationRate"] = fabrication_rate(fabricator_records)
    decision = decide(shipped, fabricator)
    report = {
        "format": document["format"],
        "dataset": document["dataset"],
        "shipped": shipped,
        "fabricator": fabricator,
        "decision": decision,
        "humanAdjudication": {"status": "pending", "reason": "two independent reviewers have not labelled the claims"},
    }
    if args.json or args.out:
        text = json.dumps(report, indent=2) + "\n"
        if args.out:
            Path(args.out).write_text(text, encoding="utf-8")
        if args.json:
            sys.stdout.write(text)
    if not args.json:
        print(f"Agent evaluation v1 · {document['dataset']['id']} · {document['dataset']['month']}")
        metrics = ["acceptedBriefs", "recoveryRate", "adaptiveContract", "unknownPreservation",
                   "claimGrounding", "trajectoryIntegrity", "budgetDiscipline", "determinism",
                   "fabricationRate", "missionSuccess"]
        print(f"{'metric':<24}{'shipped':>10}{'fabricator':>12}")
        for metric in metrics:
            print(f"{metric:<24}{shipped[metric]:>10.3f}{fabricator[metric]:>12.3f}")
        print(f"decision: {decision}")
        for failure in failures:
            print(f"failure: {failure}")
    if args.check:
        if decision != "keep the unknown-preserving executor" or shipped["missionSuccess"] < 1.0:
            print("agent evaluation contract failed", file=sys.stderr)
            return 1
        print("agent:eval contract holds")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
