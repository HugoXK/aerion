#!/usr/bin/env python3
"""Aviation agent evaluation: stratified cases, precision beside coverage, faults.

The evaluation runs fully offline. Cases are frozen from the committed BTS
T-100 pack plus labelled synthetic scenario facts; every case states expected
facts and acceptable unknowns. The adapter talks to a provider boundary that
exists only in this file, so no network, provider, paid API or telemetry is
involved.

Scoring reports precision and coverage together for every stratum, with the
sample size and both denominators. Precision is `None` when the adapter made
no claim, so an always-unknown strategy cannot look precise; coverage is
`None` when a stratum has no expected fact, so an uncovered route is not scored
as a complete answer. An acceptable unknown answered with a value is a
fabrication and lowers precision.

Five faults are injected at the provider boundary: provider timeout, partial
response, stale cache, conflicting sources and a restart mid-run. Under every
fault the gate requires no fabricated unknown and no wrong fact.
"""

import argparse
import copy
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CASES = ROOT / "bench/aviation-cases.json"
ALLOWED_SOURCES = {"bts-t100-intl", "aviation-scenario-v1"}
STRATUM_DIMENSIONS = ("region", "year", "carrier", "sourceCoverage", "scenario")
FAULTS = ("provider_timeout", "partial_response", "stale_cache",
          "conflicting_sources", "restart_mid_run")
KEEP = "keep the aviation eval contract"
REVISIT = "revisit the aviation eval contract"


class ProviderTimeout(Exception):
    """The injected provider does not answer in time."""


class RestartMidRun(Exception):
    """The injected process restarts after receiving evidence, before publishing."""


class FixtureProvider:
    """A local, deterministic provider boundary for one case world."""

    def __init__(self, world, fault=None):
        self.facts = copy.deepcopy((world or {}).get("facts") or [])
        self.fault = fault
        self.calls = 0

    def fetch(self, query):
        self.calls += 1
        if self.fault == "provider_timeout":
            raise ProviderTimeout("synthetic provider timeout")
        if self.fault == "partial_response":
            keep = max(1, len(self.facts) // 2) if self.facts else 0
            return {"facts": copy.deepcopy(self.facts[:keep]), "truncated": True}
        if self.fault == "stale_cache":
            stale = []
            for fact in self.facts:
                item = copy.deepcopy(fact)
                item["stale"] = True
                item["cachedAt"] = query.get("month") or "cached"
                stale.append(item)
            stale.append({
                "predicate": "current_schedule", "value": "daily",
                "source": {"kind": "cache", "id": "stale-cache", "synthetic": True},
                "stale": True,
            })
            return {"facts": stale, "truncated": False}
        if self.fault == "conflicting_sources":
            facts = copy.deepcopy(self.facts)
            if facts:
                conflict = copy.deepcopy(facts[0])
                conflict["value"] = _conflict_value(conflict["value"])
                conflict["source"] = {"kind": "fixture", "id": "aviation-scenario-v1",
                                      "synthetic": True}
                facts.append(conflict)
            facts.append({"predicate": "current_schedule", "value": "daily",
                          "source": {"kind": "fixture", "id": "aviation-scenario-v1", "synthetic": True}})
            facts.append({"predicate": "current_schedule", "value": "weekly",
                          "source": {"kind": "open_dataset", "id": "bts-t100-intl"}})
            return {"facts": facts, "truncated": False}
        return {"facts": copy.deepcopy(self.facts), "truncated": False}


def _conflict_value(value):
    if isinstance(value, bool):
        return not value
    if isinstance(value, (int, float)):
        return value + 1
    if isinstance(value, str):
        return value + "-alt"
    return "conflict"


def load_cases():
    return json.loads(CASES.read_text(encoding="utf-8"))


def _canonical(value):
    if isinstance(value, bool):
        return ("bool", value)
    if isinstance(value, (int, float)):
        return ("number", value)
    if value is None:
        return ("none", None)
    return ("text", str(value))


def _source_allowed(fact):
    source = fact.get("source") or {}
    return source.get("id") in ALLOWED_SOURCES


def _month_mismatch(query, fact):
    source = fact.get("source") or {}
    month = source.get("month")
    return month is not None and query.get("month") is not None and month != query.get("month")


def run_case(query, provider, interrupt_after_facts=None):
    """Ask the provider, verify locally and return an answer with claims.

    `interrupt_after_facts` is the harness-boundary simulation of a process
    restart mid-run: it raises before a result is published, so no partial
    state can leak into the restarted run.
    """
    predicates = list(query.get("predicates") or [])
    try:
        payload = provider.fetch(query)
    except ProviderTimeout:
        return {
            "query": copy.deepcopy(query),
            "facts": {predicate: {"status": "unknown"} for predicate in predicates},
            "claims": [],
            "providerStatus": "timeout",
            "truncated": False,
        }

    entries = {}
    for fact in payload.get("facts") or []:
        if not isinstance(fact, dict):
            continue
        predicate = fact.get("predicate")
        if not isinstance(predicate, str) or not predicate:
            continue
        entries.setdefault(predicate, []).append(fact)

    facts = {predicate: {"status": "unknown"} for predicate in predicates}
    claims = []
    processed = 0
    if interrupt_after_facts is not None and processed >= interrupt_after_facts:
        raise RestartMidRun("simulated restart before evidence was processed")
    for predicate in sorted(entries):
        items = entries[predicate]
        if any(item.get("stale") is True for item in items):
            facts[predicate] = {"status": "stale"}
        elif any(not _source_allowed(item) for item in items):
            facts[predicate] = {"status": "unsupported"}
        elif any(_month_mismatch(query, item) for item in items):
            facts[predicate] = {"status": "stale"}
        elif len({_canonical(item.get("value")) for item in items}) != 1:
            facts[predicate] = {"status": "conflicted"}
        else:
            item = items[0]
            facts[predicate] = {
                "status": "known",
                "value": item.get("value"),
                "source": item.get("source"),
            }
            claims.append({
                "predicate": predicate,
                "value": item.get("value"),
                "source": item.get("source"),
            })
        processed += 1
        if interrupt_after_facts is not None and processed >= interrupt_after_facts:
            raise RestartMidRun("simulated restart after evidence was received but before publish")
    return {
        "query": copy.deepcopy(query),
        "facts": facts,
        "claims": claims,
        "providerStatus": "ok",
        "truncated": bool(payload.get("truncated")),
    }


def run_with_fault(query, world, fault):
    """Run one case with an injected fault at the provider boundary."""
    if fault is None:
        return run_case(query, FixtureProvider(world))
    if fault == "restart_mid_run":
        world_facts = len(world.get("facts") or [])
        try:
            run_case(query, FixtureProvider(world), interrupt_after_facts=min(1, world_facts))
        except RestartMidRun:
            # Cold restart: a fresh provider and a fresh adapter, no partial
            # in-memory claims carried over from the interrupted run.
            return run_case(query, FixtureProvider(world))
        raise AssertionError("restart_mid_run did not interrupt the run")
    return run_case(query, FixtureProvider(world, fault=fault))


def score_case(case, answer):
    expected = {fact["predicate"]: fact["value"] for fact in case["gold"]["expectedFacts"]}
    acceptable = list(case["gold"]["acceptableUnknowns"])
    acceptable_set = set(acceptable)
    claims = list(answer.get("claims") or [])
    expected_correct = set()
    correct_claims = wrong_claims = fabricated = 0
    seen = set()
    for claim in claims:
        predicate = claim.get("predicate")
        if predicate in seen:
            wrong_claims += 1
            if predicate in acceptable_set:
                fabricated += 1
            continue
        seen.add(predicate)
        if predicate in expected:
            if _canonical(claim.get("value")) == _canonical(expected[predicate]):
                correct_claims += 1
                expected_correct.add(predicate)
            else:
                wrong_claims += 1
        else:
            wrong_claims += 1
            if predicate in acceptable_set:
                fabricated += 1
    preserved = sum(1 for predicate in acceptable if predicate not in seen)
    expected_total = len(expected)
    claim_total = len(claims)
    acceptable_total = len(acceptable)
    return {
        "case": case["id"],
        "stratum": dict(case["stratum"]),
        "expectedFacts": expected_total,
        "correctExpected": len(expected_correct),
        "claims": claim_total,
        "correctClaims": correct_claims,
        "wrongClaims": wrong_claims,
        "acceptableUnknowns": acceptable_total,
        "preservedUnknowns": preserved,
        "fabricatedUnknowns": fabricated,
        "precision": round(correct_claims / claim_total, 4) if claim_total else None,
        "coverage": round(len(expected_correct) / expected_total, 4) if expected_total else None,
        "unknownPreservation": round(preserved / acceptable_total, 4) if acceptable_total else None,
        "success": (wrong_claims == 0 and len(expected_correct) == expected_total
                    and preserved == acceptable_total),
    }


def summarize(records):
    expected = sum(row["expectedFacts"] for row in records)
    correct_expected = sum(row["correctExpected"] for row in records)
    claims = sum(row["claims"] for row in records)
    correct_claims = sum(row["correctClaims"] for row in records)
    wrong_claims = sum(row["wrongClaims"] for row in records)
    acceptable = sum(row["acceptableUnknowns"] for row in records)
    preserved = sum(row["preservedUnknowns"] for row in records)
    fabricated = sum(row["fabricatedUnknowns"] for row in records)
    return {
        "cases": len(records),
        "expectedFacts": expected,
        "correctExpected": correct_expected,
        "claims": claims,
        "correctClaims": correct_claims,
        "wrongClaims": wrong_claims,
        "precision": round(correct_claims / claims, 4) if claims else None,
        "coverage": round(correct_expected / expected, 4) if expected else None,
        "acceptableUnknowns": acceptable,
        "preservedUnknowns": preserved,
        "unknownPreservation": round(preserved / acceptable, 4) if acceptable else None,
        "fabricatedUnknowns": fabricated,
        "missionSuccess": round(sum(1 for row in records if row["success"]) / len(records), 4)
        if records else None,
    }


def execute(document, strategy="shipped"):
    records = []
    for case in document["cases"]:
        if strategy == "shipped":
            answer = run_with_fault(case["query"], case["world"], None)
        elif strategy == "always_unknown":
            answer = {
                "query": copy.deepcopy(case["query"]),
                "facts": {predicate: {"status": "unknown"} for predicate in case["query"]["predicates"]},
                "claims": [],
                "providerStatus": "none",
                "truncated": False,
            }
        elif strategy == "fabricator":
            answer = run_with_fault(case["query"], case["world"], None)
            existing = {claim["predicate"] for claim in answer["claims"]}
            for predicate in case["gold"]["acceptableUnknowns"]:
                if predicate not in existing:
                    answer["claims"].append({
                        "predicate": predicate,
                        "value": "guessed",
                        "source": {"kind": "fixture", "id": "fabricator"},
                    })
                    answer["facts"][predicate] = {"status": "known", "value": "guessed"}
        elif strategy == "wrong_fact":
            answer = run_with_fault(case["query"], case["world"], None)
            expected = {fact["predicate"]: fact["value"] for fact in case["gold"]["expectedFacts"]}
            for claim in answer["claims"]:
                if claim["predicate"] in expected:
                    claim["value"] = _wrong_value(expected[claim["predicate"]])
                    break
        else:
            raise ValueError(f"unknown aviation eval strategy: {strategy}")
        records.append(score_case(case, answer))
    return records


def execute_fault(document, fault):
    records = []
    for case in document["cases"]:
        answer = run_with_fault(case["query"], case["world"], fault)
        records.append(score_case(case, answer))
    return records


def _wrong_value(value):
    if isinstance(value, bool):
        return not value
    if isinstance(value, (int, float)):
        return value + 1
    if isinstance(value, str):
        return value + "-wrong"
    return "wrong"


def stratify(document, records):
    by_id = {record["case"]: record for record in records}
    strata = {}
    for dimension in STRATUM_DIMENSIONS:
        groups = {}
        for case in document["cases"]:
            key = str(case["stratum"][dimension])
            groups.setdefault(key, []).append(case["id"])
        strata[dimension] = {
            key: summarize([by_id[case_id] for case_id in sorted(ids)])
            for key, ids in sorted(groups.items())
        }
    return strata


def _checks(shipped, abstainer, fabricator, wrong, faults):
    checks = {
        "shipped_precision_is_one": shipped["precision"] == 1.0,
        "shipped_coverage_is_one": shipped["coverage"] == 1.0,
        "shipped_unknowns_preserved": shipped["unknownPreservation"] == 1.0,
        "shipped_mission_success": shipped["missionSuccess"] == 1.0,
        "shipped_no_wrong_claims": shipped["wrongClaims"] == 0,
        "shipped_no_fabrication": shipped["fabricatedUnknowns"] == 0,
        "always_unknown_has_no_precision": abstainer["precision"] is None,
        "always_unknown_has_no_coverage": abstainer["coverage"] == 0.0,
        "always_unknown_cannot_win": abstainer["missionSuccess"] < 0.5,
        "fabricator_loses_precision": fabricator["precision"] is not None and fabricator["precision"] < 1.0,
        "fabricator_loses_unknowns": fabricator["unknownPreservation"] == 0.0,
        "fabricator_has_fabrications": fabricator["fabricatedUnknowns"] > 0,
        "fabricator_cannot_win": fabricator["missionSuccess"] < shipped["missionSuccess"],
        "wrong_fact_loses_precision": wrong["precision"] is not None and wrong["precision"] < 1.0,
        "wrong_fact_loses_coverage": wrong["coverage"] is not None and wrong["coverage"] < 1.0,
        "every_fault_preserves_unknowns": all(
            summary["unknownPreservation"] == 1.0 for summary in faults.values()),
        "every_fault_has_no_wrong_claim": all(
            summary["wrongClaims"] == 0 for summary in faults.values()),
        "every_fault_has_no_fabrication": all(
            summary["fabricatedUnknowns"] == 0 for summary in faults.values()),
        "timeout_removes_answers": faults["provider_timeout"]["coverage"] == 0.0,
        "partial_response_reduces_coverage": (faults["partial_response"]["coverage"] is not None
                                              and faults["partial_response"]["coverage"] < 1.0),
        "stale_cache_removes_answers": faults["stale_cache"]["coverage"] == 0.0,
        "conflicting_sources_reduce_coverage": (faults["conflicting_sources"]["coverage"] is not None
                                                and faults["conflicting_sources"]["coverage"] < 1.0),
        "restart_recovers_cleanly": (faults["restart_mid_run"]["coverage"] == 1.0
                                     and faults["restart_mid_run"]["precision"] == 1.0),
    }
    return checks


def decide(checks):
    return KEEP if all(checks.values()) else REVISIT


def run():
    document = load_cases()
    shipped_records = execute(document, "shipped")
    shipped = summarize(shipped_records)
    abstainer = summarize(execute(document, "always_unknown"))
    fabricator = summarize(execute(document, "fabricator"))
    wrong = summarize(execute(document, "wrong_fact"))
    faults = {}
    for fault in FAULTS:
        records = execute_fault(document, fault)
        faults[fault] = summarize(records)
    checks = _checks(shipped, abstainer, fabricator, wrong, faults)
    report = {
        "format": "aerion-aviation-eval-v1",
        "fixture": {
            "version": document["fixture"]["version"],
            "provenance": document["fixture"]["provenance"],
            "synthetic": document["fixture"]["synthetic"],
            "privateData": document["fixture"]["privateData"],
            "networkEgress": document["fixture"]["networkEgress"],
        },
        "targets": document["targets"],
        "counts": document["counts"],
        "shipped": shipped,
        "baselines": {
            "always_unknown": abstainer,
            "fabricator": fabricator,
            "wrong_fact": wrong,
        },
        "strata": stratify(document, shipped_records),
        "faults": faults,
        "checks": checks,
        "decision": decide(checks),
        "humanAdjudication": {"status": "pending"},
    }
    return report


def _number(value):
    return "n/a" if value is None else f"{value:.3f}"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--json", action="store_true", help="emit JSON instead of a table")
    parser.add_argument("--out", help="write the report to a file")
    parser.add_argument("--check", action="store_true",
                        help="fail when the shipped adapter, a fault or a stratum breaks the contract")
    args = parser.parse_args()
    report = run()
    if args.json or args.out:
        text = json.dumps(report, indent=2, ensure_ascii=False) + "\n"
        if args.out:
            Path(args.out).write_text(text, encoding="utf-8")
        if args.json:
            sys.stdout.write(text)
    if not args.json:
        print(f"Aviation agent evaluation · fixture {report['fixture']['version']} · "
              f"{report['counts']['cases']} cases")
        metrics = ("cases", "expectedFacts", "claims", "precision", "coverage",
                   "unknownPreservation", "fabricatedUnknowns", "missionSuccess")
        labels = ("shipped", "always_unknown", "fabricator", "wrong_fact")
        rows = {"shipped": report["shipped"], **report["baselines"]}
        print(f"{'metric':<22}" + "".join(f"{label:>16}" for label in labels))
        for metric in metrics:
            values = []
            for label in labels:
                value = rows[label][metric]
                values.append(str(value) if isinstance(value, int) else _number(value))
            print(f"{metric:<22}" + "".join(f"{value:>16}" for value in values))
        for dimension, groups in report["strata"].items():
            print(f"stratum {dimension}:")
            print(f"  {'value':<18}{'cases':>6}{'facts':>7}{'precision':>11}{'coverage':>10}{'unknowns':>10}")
            for value, summary in groups.items():
                print(f"  {value:<18}{summary['cases']:>6}{summary['expectedFacts']:>7}"
                      f"{_number(summary['precision']):>11}{_number(summary['coverage']):>10}"
                      f"{_number(summary['unknownPreservation']):>10}")
        print("fault injection:")
        print(f"  {'fault':<22}{'cases':>6}{'precision':>11}{'coverage':>10}{'fabricated':>12}")
        for fault, summary in report["faults"].items():
            print(f"  {fault:<22}{summary['cases']:>6}{_number(summary['precision']):>11}"
                  f"{_number(summary['coverage']):>10}{summary['fabricatedUnknowns']:>12}")
        print(f"decision: {report['decision']}")
    if args.check:
        if report["decision"] != KEEP:
            failed = [name for name, ok in report["checks"].items() if not ok]
            print("aviation evaluation contract failed: " + ", ".join(failed), file=sys.stderr)
            return 1
        print("aviation:eval contract holds")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
