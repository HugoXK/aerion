#!/usr/bin/env python3
"""Build or check the frozen agent-evaluation cases.

The cases are derived from the committed observation pack, not from the
executor. Each case states an expected adaptive window so a regression in the
research loop shows up as a case failure, not as prose drift.
"""

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "server"))

import service  # noqa: E402

CASES = ROOT / "bench/agent-cases.json"
PACK = ROOT / "data/observations/bts-t100-intl"
RECENT_MONTHS = 6


def _index():
    return json.loads((PACK / "index.json").read_text(encoding="utf-8"))


def _rows(entry, columns):
    data = json.loads((PACK / f"{entry['month']}.json").read_text(encoding="utf-8"))
    assert data["columns"] == columns
    return [dict(zip(columns, raw)) for raw in data["rows"]]


def _eligible_departures(pack, variant, carrier, origin):
    months = {}
    for month, rows in pack.items():
        total = 0
        for row in rows:
            if row["origin"] != origin or row["variantId"] != variant:
                continue
            if carrier and row["carrier"] != carrier:
                continue
            if service.eligibility(row["serviceClass"], row["seats"])["verdict"] != "eligible":
                continue
            if row["departuresPerformed"] <= 0:
                continue
            total += row["departuresPerformed"]
        if total:
            months[month] = total
    return months


def _assert(condition, message):
    if not condition:
        raise SystemExit(f"case contract failed: {message}")


def build():
    index = _index()
    columns = index["columns"]
    months = [entry["month"] for entry in index["months"]]
    pack = {entry["month"]: _rows(entry, columns) for entry in index["months"]}
    recent = set(months[-RECENT_MONTHS:])
    older = set(months[:-RECENT_MONTHS])

    recent_hits = _eligible_departures(pack, "B78X", "BA", "JFK")
    older_hits = _eligible_departures(pack, "B744", None, "JFK")
    _assert(recent_hits and recent & set(recent_hits), "B78X/BA must be observed at JFK inside the recent window")
    _assert(not recent & set(older_hits), "B744 must be absent from the recent window")
    _assert(older & set(older_hits), "B744 must be present outside the recent window")
    _assert(not _eligible_departures(pack, "ZZZZ", None, "JFK"), "ZZZZ must never be observed")
    _assert(all(row["origin"] != "WLG" for rows in pack.values() for row in rows),
            "WLG must never appear as an origin in the pack")

    cases = [
        {
            "id": "AE-01",
            "bucket": "recent_target",
            "brief": {"title": "Recent wide-body target", "origins": ["JFK"], "maxKm": 20000,
                      "targetVariant": "B78X", "targetAirline": "BA"},
            "expect": {"accepted": True, "adaptive": "recent", "stop": "target_evidence",
                       "targetEvidence": True, "originsObserved": True, "attempts": [RECENT_MONTHS]},
        },
        {
            "id": "AE-02",
            "bucket": "older_target",
            "brief": {"title": "Older 747 target", "origins": ["JFK"], "maxKm": 20000,
                      "targetVariant": "B744"},
            "expect": {"accepted": True, "adaptive": "widened", "stop": "target_evidence",
                       "targetEvidence": True, "originsObserved": True,
                       "attempts": [RECENT_MONTHS, len(months)], "firstAttemptEmpty": True},
        },
        {
            "id": "AE-03",
            "bucket": "no_target_evidence",
            "brief": {"title": "Unknown variant", "origins": ["JFK"], "maxKm": 20000,
                      "targetVariant": "ZZZZ"},
            "expect": {"accepted": True, "adaptive": "widened", "stop": "no_target_evidence",
                       "targetEvidence": False, "originsObserved": True,
                       "attempts": [RECENT_MONTHS, len(months)]},
        },
        {
            "id": "AE-04",
            "bucket": "outside_coverage",
            "brief": {"title": "Origin outside the pack", "origins": ["WLG"], "maxKm": 20000,
                      "targetVariant": "ZZZZ"},
            "expect": {"accepted": True, "adaptive": "widened", "stop": "no_target_evidence",
                       "targetEvidence": False, "originsObserved": False,
                       "attempts": [RECENT_MONTHS, len(months)]},
        },
        {
            "id": "AE-05",
            "bucket": "no_target",
            "brief": {"title": "No target set", "origins": ["JFK"], "maxKm": 2000},
            "expect": {"accepted": True, "adaptive": "disabled", "stop": "no_target",
                       "targetEvidence": False, "originsObserved": True, "attempts": [RECENT_MONTHS]},
        },
        {
            "id": "AE-06",
            "bucket": "invalid_origin",
            "brief": {"title": "Unknown airport", "origins": ["ZZZ"], "maxKm": 2000},
            "expect": {"accepted": False, "status": 400},
        },
        {
            "id": "AE-07",
            "bucket": "invalid_cabin",
            "brief": {"title": "Unknown cabin", "origins": ["JFK"], "maxKm": 2000, "cabin": "X"},
            "expect": {"accepted": False, "status": 400},
        },
        {
            "id": "AE-08",
            "bucket": "invalid_policy",
            "brief": {"title": "Zero tool budget", "origins": ["JFK"], "maxKm": 2000,
                      "researchPolicy": {"maxToolCalls": 0}},
            "expect": {"accepted": False, "status": 400},
        },
    ]
    return {
        "format": "aerion-agent-eval-v1",
        "dataset": {"id": index["datasetId"], "month": months[-1], "recentMonths": RECENT_MONTHS,
                    "months": len(months)},
        "observed": {
            "recentTargetDepartures": sum(recent_hits[month] for month in recent if month in recent_hits),
            "olderTargetDepartures": sum(older_hits.values()),
        },
        "cases": cases,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="fail when the frozen cases drifted")
    args = parser.parse_args()
    document = build()
    if args.check:
        frozen = json.loads(CASES.read_text(encoding="utf-8"))
        if frozen != document:
            print("agent cases drifted from the pinned pack", file=sys.stderr)
            return 1
        print(f"agent:eval cases match the pinned pack ({len(document['cases'])} cases)")
        return 0
    CASES.write_text(json.dumps(document, indent=2) + "\n", encoding="utf-8")
    print(f"wrote {CASES.relative_to(ROOT)} ({len(document['cases'])} cases)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
