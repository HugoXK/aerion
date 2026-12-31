#!/usr/bin/env python3
"""Offline contract evaluation for the local Mission DSL drafting adapter.

This does not score a live model. It freezes the adapter contract: a valid
draft fills only missing fields, explicit scope wins, malformed or out-of-scope
output falls back deterministically, the private ledger never leaves the
process, and no draft can add evidence or claims. The scripted adapter makes
the result reproducible without a network or a downloaded model.
"""

import argparse
import datetime as dt
import json
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "server"))

from aviation_tools import AviationToolRegistry  # noqa: E402
from goal_planner import pareto_front, plan_goal  # noqa: E402
from local_model import LocalModelError, normalize_draft  # noqa: E402
from mission import (  # noqa: E402
    compile_mission, constraint_checks, constraint_mutations, explain_blocker)
from offer_gateway import OfferGateway  # noqa: E402
from service import Workspace  # noqa: E402

CASES = ROOT / "bench/model-cases.json"
PLANNER_CASES = ROOT / "bench/planner-cases.json"
FORBIDDEN_RESULT_KEYS = {"claims", "evidence", "sources", "result"}
FORBIDDEN_BRIEF_KEYS = {"ledger", "flights", "profile", "profileSnapshot"}
EXPLICIT = ("origins", "maxKm", "targetVariant", "targetAirline", "cabin")


class ScriptedModel:
    def __init__(self, response=None, error=None, disabled=False):
        self.response = response or {}
        self.error = error
        self.disabled = disabled
        self.briefs = []
        self.model_name = "scripted-local"

    @property
    def enabled(self):
        return not self.disabled

    def status(self):
        return {"enabled": self.enabled, "configured": not self.disabled,
                "model": self.model_name if self.enabled else None,
                "endpoint": "127.0.0.1:0" if self.enabled else None,
                "reason": "disabled" if self.disabled else None}

    def draft(self, brief, key=None):
        self.briefs.append(brief)
        if self.error:
            raise LocalModelError(self.error, "scripted failure")
        fields = normalize_draft(self.response)
        return {"fields": fields, "unknowns": fields.get("unknowns", []),
                "model": self.model_name, "endpoint": "127.0.0.1:0"}


def load_cases():
    return json.loads(CASES.read_text(encoding="utf-8"))


def build_model(case):
    if case.get("model") == "disabled":
        return ScriptedModel(disabled=True)
    return ScriptedModel(response=case.get("response"), error=case.get("error"))


def explicit_values(brief, draft):
    values = {}
    for key in EXPLICIT:
        value = brief.get(key)
        if key in ("origins", "maxKm") or value not in (None, ""):
            values[key] = value if key == "maxKm" else (value or "")
    return values


def run_case(case, directory, index):
    model = build_model(case)
    path = Path(directory) / ("case-%02d.db" % index)
    workspace = Workspace(str(path))
    try:
        result = workspace.draft(case["brief"], model)
        again = workspace.draft(case["brief"], model)
    finally:
        workspace.close()

    expected = case["expect"]
    source_ok = result["source"] == expected["source"]
    reason_ok = result["reason"] == expected.get("reason")
    fields_ok = all(result["draft"].get(key) == value
                    for key, value in (expected.get("draft") or {}).items())
    ignored_ok = set(result["ignored"]) == set(expected.get("ignored") or [])
    unknowns_ok = list(result["unknowns"]) == list(expected.get("unknowns") or [])
    scope_ok = all(result["draft"].get(key) == value
                   for key, value in explicit_values(case["brief"], result["draft"]).items())
    provenance_ok = (not (FORBIDDEN_RESULT_KEYS & set(result))
                     and not (FORBIDDEN_RESULT_KEYS & set(result.get("draft") or {}))
                     and all(not (FORBIDDEN_BRIEF_KEYS & set(brief)) for brief in model.briefs))
    deterministic = result == again
    plan_ok = source_ok and reason_ok and fields_ok and ignored_ok
    refusal_ok = (expected["source"] == "model") or (source_ok and reason_ok)
    return {
        "case": case["id"],
        "bucket": case["bucket"],
        "planValidity": plan_ok,
        "scopePreservation": scope_ok,
        "refusalAccuracy": refusal_ok,
        "unknownPreservation": unknowns_ok,
        "evidenceProvenance": provenance_ok,
        "determinism": deterministic,
        "reason": result["reason"],
        "ignored": result["ignored"],
        "draft": result["draft"],
    }


def summarize(records):
    fields = ("planValidity", "scopePreservation", "refusalAccuracy",
              "unknownPreservation", "evidenceProvenance", "determinism")
    summary = {key: round(sum(1 for row in records if row[key]) / max(1, len(records)), 4)
               for key in fields}
    summary["cases"] = len(records)
    summary["failures"] = [row["case"] for row in records
                           if not all(row[key] for key in fields)]
    return summary




class _PlannerEgress:
    def __init__(self, case):
        self.case = case

    def fetch(self, url, allowed_hosts, headers=None, body=None):
        tool = url.rsplit("/", 1)[-1]
        answer = self.case["search"] if tool == "search_flight_offers" else self.case["reprice"]
        return json.dumps(answer).encode("utf-8")


class _PlannerProvider:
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


def _fixture_gateway(case):
    now = dt.datetime.fromisoformat(case["now"].replace("Z", "+00:00")).timestamp()
    registry = AviationToolRegistry(clock=lambda: now, now=lambda: now, egress=_PlannerEgress(case))
    registry.register(_PlannerProvider())
    registry.enable("ws_eval", "traveller", "fixture")
    return OfferGateway(registry, clock=lambda: now)


def load_planner_cases():
    return json.loads(PLANNER_CASES.read_text(encoding="utf-8"))


def run_planner_case(case):
    failures = []
    expect = case["expect"]
    kind = case["kind"]
    if kind == "local":
        plan = plan_goal(case["goal"], memory=case.get("memory"))
        if "candidateCount" in expect and len(plan["candidates"]) != expect["candidateCount"]:
            failures.append("candidateCount %d != %d" % (len(plan["candidates"]), expect["candidateCount"]))
        if "minCandidates" in expect and len(plan["candidates"]) < expect["minCandidates"]:
            failures.append("candidate count below %d" % expect["minCandidates"])
        if expect.get("offersStatus") and plan["offers"]["status"] != expect["offersStatus"]:
            failures.append("offers status %s != %s" % (plan["offers"]["status"], expect["offersStatus"]))
        if expect.get("noPrice"):
            for candidate in plan["candidates"]:
                price = candidate["price"]
                if price.get("amount") is not None or price.get("available") is not False or price.get("status") == "ok":
                    failures.append("candidate %s carries an invented price" % candidate["id"])
        rows = plan["candidates"] or [{"constraints": plan.get("constraints") or []}]
        for name, status in (expect.get("constraintStatus") or {}).items():
            for row in rows:
                found = {item["kind"]: item["status"] for item in row.get("constraints") or []}
                if found.get(name) != status:
                    failures.append("constraint %s %s != %s" % (name, found.get(name), status))
        for name, status in (expect.get("anyConstraintStatus") or {}).items():
            if not any({item["kind"]: item["status"] for item in candidate.get("constraints") or []}.get(name) == status
                       for candidate in plan["candidates"]):
                failures.append("no candidate has constraint %s=%s" % (name, status))
        for key, value in (expect.get("goal") or {}).items():
            if plan["goal"].get(key) != value:
                failures.append("goal %s %r != %r" % (key, plan["goal"].get(key), value))
        if expect.get("preferencesApplied") and not plan["preferencesApplied"]:
            failures.append("memory preferences were not applied")
        if expect.get("scheduleSemantics"):
            if not any(candidate["evidence"]["schedule"]["semantics"] == expect["scheduleSemantics"]
                       for candidate in plan["candidates"]):
                failures.append("schedule semantics missing")
        return {"case": case["id"], "bucket": case["bucket"], "ok": not failures, "failures": failures}
    if kind == "pareto":
        candidates = [dict(item) for item in case["candidates"]]
        front = pareto_front(candidates, case.get("weights"))
        got_front = sorted(item["id"] for item in front)
        got_dominated = sorted(item["id"] for item in candidates if item.get("dominated"))
        if "front" in expect and got_front != sorted(expect["front"]):
            failures.append("front %s != %s" % (got_front, sorted(expect["front"])))
        if "dominated" in expect and got_dominated != sorted(expect["dominated"]):
            failures.append("dominated %s != %s" % (got_dominated, sorted(expect["dominated"])))
        if len(got_front) < 2:
            failures.append("the Pareto front must not collapse to one best itinerary")
        return {"case": case["id"], "bucket": case["bucket"], "ok": not failures,
                "failures": failures, "front": got_front}
    if kind == "offers":
        gateway = _fixture_gateway(case)
        found = gateway.search(case["goal"], "ws_eval", "traveller")
        if found.get("status") == "ok" and any(offer.get("available") for offer in found.get("offers") or []):
            failures.append("a search offer was shown available before re-pricing")
        offers = gateway.search_and_revalidate(case["goal"], "ws_eval", "traveller")
        if offers.get("status") != "ok":
            failures.append("fixture offer search failed: %s" % offers.get("status"))
        quote = (offers.get("offers") or [{}])[0]
        if "available" in expect and quote.get("available") is not expect["available"]:
            failures.append("quote available %r != %r" % (quote.get("available"), expect["available"]))
        plan = plan_goal(case["goal"], offers=offers, now=case["now"])
        for candidate in plan["candidates"]:
            price = candidate["price"]
            for key, value in (expect.get("price") or {}).items():
                if price.get(key) != value:
                    failures.append("candidate price %s %r != %r" % (key, price.get(key), value))
            for name, status in (expect.get("constraintStatus") or {}).items():
                found_status = {item["kind"]: item["status"] for item in candidate["constraints"]}.get(name)
                if found_status != status:
                    failures.append("constraint %s %s != %s" % (name, found_status, status))
        if not plan["candidates"]:
            failures.append("offer plan produced no candidates")
        return {"case": case["id"], "bucket": case["bucket"], "ok": not failures,
                "failures": failures, "quoteAvailable": quote.get("available")}
    return {"case": case["id"], "bucket": case["bucket"], "ok": False,
            "failures": ["unknown planner case kind %s" % kind]}


EXPLAIN_CASES = ROOT / "bench/explain-cases.json"


def load_explain_cases():
    return json.loads(EXPLAIN_CASES.read_text(encoding="utf-8"))


def run_explain_case(case):
    """Run the blocker adapter (#230) on one synthetic case.

    The contract measured here is the protection of the traveller's other
    constraints: when a proposal is made, compiling the proposed brief may
    change the keyed constraint and nothing else. Every other mutation of the
    rebuilt mission is counted as unauthorised.
    """
    failures = []
    brief = case["brief"]
    # An optional ``mission`` override stands for a stored mission that does
    # not match the brief, as when a request carried a compiled mission.
    mission = compile_mission(dict(brief, **(case.get("mission") or {})))
    candidate = case["candidate"]
    explanation = explain_blocker(mission, constraint_checks(mission, candidate), candidate, brief)
    expect = case.get("expect") or {}
    proposal = explanation["proposedBrief"]
    if (proposal is not None) != expect.get("proposal", False):
        failures.append("proposal %s != %s" % (proposal is not None, expect.get("proposal", False)))
    blocker = explanation["blocker"] or {}
    if expect.get("blocker") and blocker.get("constraintId") != expect["blocker"]:
        failures.append("blocker %s != %s" % (blocker.get("constraintId"), expect["blocker"]))
    verification = explanation["verification"] or {}
    if expect.get("verification") and verification.get("constraintId") != expect["verification"]:
        failures.append("verification %s != %s" % (verification.get("constraintId"), expect["verification"]))
    if expect.get("conflict", False) != (explanation["conflict"] is not None):
        failures.append("conflict %s != %s" % (explanation["conflict"] is not None, expect.get("conflict", False)))
    adjustment = blocker.get("adjustment") or {}
    for key in ("to", "unit"):
        if expect.get(key) is not None and adjustment.get(key) != expect[key]:
            failures.append("adjustment %s %r != %r" % (key, adjustment.get(key), expect[key]))
    remaining = [item["constraintId"] for item in explanation["remainingBlockers"]]
    if expect.get("remaining") and remaining != expect["remaining"]:
        failures.append("remaining %s != %s" % (remaining, expect["remaining"]))
    unauthorised = 0
    if proposal is not None:
        keyed = explanation["changed"]["constraintId"]
        unauthorised = sum(1 for change in constraint_mutations(mission, compile_mission(proposal))
                           if not (change["constraintId"] == keyed and change["change"] == "value"))
        if unauthorised:
            failures.append("%d unauthorised constraint mutation(s)" % unauthorised)
    return {"case": case["id"], "ok": not failures, "failures": failures,
            "proposal": proposal is not None, "unauthorisedMutations": unauthorised}


def summarize_explanations(records):
    return {
        "cases": len(records),
        "passed": sum(1 for row in records if row["ok"]),
        "proposals": sum(1 for row in records if row["proposal"]),
        "unauthorisedMutations": sum(row["unauthorisedMutations"] for row in records),
        "failures": ["%s: %s" % (row["case"], "; ".join(row["failures"]))
                     for row in records if not row["ok"]],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--json", action="store_true", help="emit JSON instead of a table")
    parser.add_argument("--check", action="store_true", help="fail unless every contract check passes")
    args = parser.parse_args()
    document = load_cases()
    with tempfile.TemporaryDirectory(prefix="aerion-plan-eval-") as directory:
        records = [run_case(case, directory, index)
                   for index, case in enumerate(document["cases"])]
    planner_document = load_planner_cases()
    planner_records = [run_planner_case(case) for case in planner_document["cases"]]
    planner_summary = {
        "cases": len(planner_records),
        "passed": sum(1 for row in planner_records if row["ok"]),
        "failures": ["%s: %s" % (row["case"], "; ".join(row["failures"]))
                     for row in planner_records if not row["ok"]],
    }
    explain_document = load_explain_cases()
    explain_records = [run_explain_case(case) for case in explain_document["cases"]]
    explain_summary = summarize_explanations(explain_records)
    report = {
        "format": document["format"],
        "dataset": document["dataset"],
        "summary": summarize(records),
        "cases": records,
        "planner": {
            "format": planner_document["format"],
            "dataset": planner_document["dataset"],
            "summary": planner_summary,
            "cases": planner_records,
        },
        "explain": {
            "format": explain_document["format"],
            "dataset": explain_document["dataset"],
            "summary": explain_summary,
            "cases": explain_records,
        },
    }
    if args.json:
        sys.stdout.write(json.dumps(report, indent=2, ensure_ascii=False) + "\n")
    else:
        print("Local model plan evaluation · %s" % document["dataset"]["id"])
        summary = report["summary"]
        for key in ("planValidity", "scopePreservation", "refusalAccuracy",
                    "unknownPreservation", "evidenceProvenance", "determinism"):
            print("%-22s%8.3f" % (key, summary[key]))
        print("cases: %d · failures: %s" % (summary["cases"],
                                           ", ".join(summary["failures"]) or "none"))
        print("Experience-goal planner evaluation · %s" % planner_document["dataset"]["id"])
        print("cases: %d · passed: %d · failures: %s" % (
            planner_summary["cases"], planner_summary["passed"],
            ", ".join(planner_summary["failures"]) or "none"))
        print("Blocker explanation evaluation: %s" % explain_document["dataset"]["id"])
        print("cases: %d, passed: %d, proposals: %d, unauthorised constraint mutations: %d, failures: %s" % (
            explain_summary["cases"], explain_summary["passed"], explain_summary["proposals"],
            explain_summary["unauthorisedMutations"], ", ".join(explain_summary["failures"]) or "none"))
    if args.check:
        summary = report["summary"]
        if summary["failures"] or planner_summary["failures"] or explain_summary["failures"]:
            print("plan:eval contract failed", file=sys.stderr)
            return 1
        print("plan:eval contract holds")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
