#!/usr/bin/env python3
"""Offline contract evaluation for the local Mission DSL drafting adapter.

This does not score a live model. It freezes the adapter contract: a valid
draft fills only missing fields, explicit scope wins, malformed or out-of-scope
output falls back deterministically, the private ledger never leaves the
process, and no draft can add evidence or claims. The scripted adapter makes
the result reproducible without a network or a downloaded model.
"""

import argparse
import json
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "server"))

from local_model import LocalModelError, normalize_draft  # noqa: E402
from service import Workspace  # noqa: E402

CASES = ROOT / "bench/model-cases.json"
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


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--json", action="store_true", help="emit JSON instead of a table")
    parser.add_argument("--check", action="store_true", help="fail unless every contract check passes")
    args = parser.parse_args()
    document = load_cases()
    with tempfile.TemporaryDirectory(prefix="aerion-plan-eval-") as directory:
        records = [run_case(case, directory, index)
                   for index, case in enumerate(document["cases"])]
    report = {
        "format": document["format"],
        "dataset": document["dataset"],
        "summary": summarize(records),
        "cases": records,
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
    if args.check:
        summary = report["summary"]
        if summary["failures"]:
            print("plan:eval contract failed", file=sys.stderr)
            return 1
        print("plan:eval contract holds")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
