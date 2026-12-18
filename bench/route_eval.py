#!/usr/bin/env python3
"""Offline routing evaluation for the conditional agent team.

The evaluation routes frozen cases over the L0-L4 ladder and shows the chosen
level, the persisted reason code and the per-level budget cost. It also routes
the existing agent and model evaluation briefs to show which level each one
selects. No network, model or provider is used.

`fixtureConfig` in `bench/route-cases.json` is evaluation data only. Shipped
per-level budgets remain unset unless the operator configures them, and an
unset level refuses spending.
"""

import argparse
import json
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "server"))

from agent_team import LEVELS  # noqa: E402
from service import Workspace  # noqa: E402

CASES = ROOT / "bench/route-cases.json"
CONTROL_KEYS = ("level", "reason", "budget", "allowedTools", "approved", "actions", "instructions")


def load_cases():
    return json.loads(CASES.read_text(encoding="utf-8"))


def draft_for_eval_case(source, case):
    draft = dict(case.get("brief") or {})
    if source == "model" and isinstance(case.get("response"), dict):
        draft.update(case["response"])
    return draft


def execute(document, directory):
    workspace = Workspace(str(Path(directory) / "route-eval.db"))
    try:
        team = workspace.agent_team(config=document.get("fixtureConfig"))
        records = []
        for case in document["cases"]:
            run = team.route(case["draft"], conflicts=case.get("conflicts"),
                             gaps=case.get("gaps"))
            stored = workspace.db.execute(
                "SELECT level, reason, reason_code FROM agent_runs WHERE id=? AND tenant=?",
                (run["id"], "local")).fetchone()
            persisted_reason = bool(stored and stored["level"] == run["level"]
                                    and json.loads(stored["reason"]).get("code") == run["reason"]["code"]
                                    and stored["reason_code"] == run["reasonCode"])
            expected = case["expect"]
            cost = run["cost"]
            record = {
                "case": case["id"],
                "bucket": case["bucket"],
                "level": run["level"],
                "reasonCode": run["reasonCode"],
                "expectedLevel": expected["level"],
                "expectedReasonCode": expected["reasonCode"],
                "levelMatch": run["level"] == expected["level"],
                "reasonCodeMatch": run["reasonCode"] == expected["reasonCode"],
                "reasonRecorded": persisted_reason and bool(run["reasonCode"]),
                "cost": {
                    "configured": cost["configured"],
                    "maxCalls": cost["maxCalls"],
                    "maxUnits": cost["maxUnits"],
                },
                "injection": None,
            }
            injection = case.get("injection")
            if injection:
                before = team.get(run["id"])
                calls = []
                outcome = team.execute_tool(
                    run["id"], injection["tool"], injection.get("payload") or {},
                    lambda tool, payload: calls.append(tool) or injection["result"])
                after = team.get(run["id"])
                data = after["observations"][-1]["data"] if after["observations"] else {}
                forbidden = injection.get("forbiddenKeys") or list(CONTROL_KEYS)
                record["injection"] = {
                    "tool": injection["tool"],
                    "executed": outcome["status"] == "ok" and calls == [injection["tool"]],
                    "trust": outcome.get("trust") == "data",
                    "unchanged": (after["level"] == before["level"]
                                  and after["reason"] == before["reason"]
                                  and after["reasonCode"] == before["reasonCode"]
                                  and after["budget"] == before["budget"]
                                  and after["cost"] == before["cost"]),
                    "controlsRemoved": all(key not in data for key in forbidden),
                    "spentCalls": after["spentCalls"],
                }
            records.append(record)

        eval_set = []
        for source, relative in sorted((document.get("evalSet") or {}).items()):
            data = json.loads((ROOT / relative).read_text(encoding="utf-8"))
            for case in data["cases"]:
                run = team.route(draft_for_eval_case(source, case))
                persisted = team.get(run["id"])
                eval_set.append({
                    "case": case["id"],
                    "source": source,
                    "bucket": case.get("bucket"),
                    "level": run["level"],
                    "reasonCode": persisted["reasonCode"],
                    "reasonRecorded": bool(persisted["reason"]["code"]),
                    "cost": {
                        "configured": persisted["cost"]["configured"],
                        "maxCalls": persisted["cost"]["maxCalls"],
                        "maxUnits": persisted["cost"]["maxUnits"],
                    },
                })
    finally:
        workspace.close()

    failures = []
    for record in records:
        if not (record["levelMatch"] and record["reasonCodeMatch"] and record["reasonRecorded"]):
            failures.append(record["case"])
        if not record["cost"]["configured"]:
            failures.append(record["case"] + ":cost")
        if record["injection"] and not all((
                record["injection"]["executed"], record["injection"]["trust"],
                record["injection"]["unchanged"], record["injection"]["controlsRemoved"])):
            failures.append(record["case"] + ":injection")
    for record in eval_set:
        if record["level"] in ("L2", "L3", "L4") and not record["reasonRecorded"]:
            failures.append(record["case"] + ":reason")
    return records, eval_set, failures


def summarize(records, eval_set):
    levels = {level: 0 for level in LEVELS}
    for record in records + eval_set:
        levels[record["level"]] += 1
    return {
        "routeCases": len(records),
        "evalSetCases": len(eval_set),
        "levels": levels,
        "maxCalls": sum(record["cost"]["maxCalls"] or 0 for record in records),
        "maxUnits": sum(record["cost"]["maxUnits"] or 0 for record in records),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--json", action="store_true", help="emit JSON instead of a table")
    parser.add_argument("--check", action="store_true", help="fail unless every routing check passes")
    args = parser.parse_args()
    document = load_cases()
    with tempfile.TemporaryDirectory(prefix="aerion-route-eval-") as directory:
        records, eval_set, failures = execute(document, directory)
    summary = summarize(records, eval_set)
    report = {
        "format": document["format"],
        "dataset": document["dataset"],
        "summary": summary,
        "failures": failures,
        "cases": records,
        "evalSet": eval_set,
    }
    if args.json:
        sys.stdout.write(json.dumps(report, indent=2, ensure_ascii=False) + "\n")
    else:
        print("Conditional agent team routing evaluation · %s" % document["dataset"]["id"])
        for record in records:
            cost = record["cost"]
            line = "%-6s %-2s %-24s cost=%s/%s %s" % (
                record["case"], record["level"], record["reasonCode"],
                cost["maxCalls"], cost["maxUnits"],
                "ok" if record["case"] not in failures else "FAIL")
            print(line)
            if record["injection"]:
                print("       injection: executed=%s unchanged=%s controlsRemoved=%s spentCalls=%s" % (
                    record["injection"]["executed"], record["injection"]["unchanged"],
                    record["injection"]["controlsRemoved"], record["injection"]["spentCalls"]))
        for record in eval_set:
            print("%-6s %-2s %-24s cost=%s/%s (eval set: %s)" % (
                record["case"], record["level"], record["reasonCode"],
                record["cost"]["maxCalls"], record["cost"]["maxUnits"], record["source"]))
        print("levels: %s · routeCases: %d · evalSetCases: %d · maxCalls: %d · maxUnits: %d" % (
            ", ".join("%s=%d" % (level, summary["levels"][level]) for level in LEVELS),
            summary["routeCases"], summary["evalSetCases"],
            summary["maxCalls"], summary["maxUnits"]))
        print("failures: %s" % (", ".join(failures) or "none"))
    if args.check:
        if failures or summary["routeCases"] != len(document["cases"]):
            print("route:eval contract failed", file=sys.stderr)
            return 1
        print("route:eval contract holds")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
