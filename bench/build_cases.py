#!/usr/bin/env python3
"""Freeze AviationBench v1 gold cases from the committed observation pack.

Cases are generated from the pinned BTS T-100 pack with fixed rules, then
committed as JSON so a later data refresh cannot silently move the gold labels.
`bench/runner.py --check` recomputes the same facts and fails when a case drifts.

Gold answers are derived only from raw rows (carrier/origin/destination/month,
service class, seats, performed departures, variant id). The generator never
calls the research agent, so a planner bug cannot become a gold label.
"""

import argparse
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PACK = ROOT / "data/observations/bts-t100-intl"
MONTH = "2026-09"
DATASET = "bts-t100-intl"
SCHEDULED = {"A", "C", "E", "F", "K", "Z"}
UNCOVERED = [
    ("PVG", "NRT"), ("HKG", "SIN"), ("LHR", "CDG"), ("DXB", "BOM"),
    ("SYD", "AKL"), ("NRT", "ICN"), ("SIN", "BKK"), ("FRA", "MAD"),
]


def load_month(month):
    return json.loads((PACK / f"{month}.json").read_text(encoding="utf-8"))


def rows(pack):
    columns = pack["columns"]
    for raw in pack["rows"]:
        yield dict(zip(columns, raw))


def groups(pack):
    """Route aggregates with only rows that are passenger-scheduled and mapped."""
    result = {}
    for row in rows(pack):
        if row["serviceClass"] not in SCHEDULED or row["seats"] <= 0:
            continue
        if row["departuresPerformed"] <= 0:
            continue
        key = (row["carrier"], row["origin"], row["destination"])
        item = result.setdefault(key, {"variants": set(), "departures": 0,
                                       "months": set(), "rows": 0, "seats": 0})
        item["departures"] += row["departuresPerformed"]
        item["seats"] += row["seats"]
        item["rows"] += 1
        item["months"].add(pack["month"])
        if row["variantId"]:
            item["variants"].add(row["variantId"])
    return result


def choose(groups_by_route, used, limit, unique_carrier=False):
    ordered = sorted(groups_by_route.items(),
                     key=lambda pair: (-pair[1]["departures"], pair[0]))
    chosen = []
    carriers = set()
    for key, value in ordered:
        if key in used or len(value["variants"]) != 1:
            continue
        if unique_carrier and key[0] in carriers:
            continue
        chosen.append((key, value))
        used.add(key)
        carriers.add(key[0])
        if len(chosen) == limit:
            break
    return chosen


def build():
    pack = load_month(MONTH)
    all_groups = groups(pack)
    used = set()
    answerable = choose(all_groups, used, 24, unique_carrier=True)
    constraint_routes = choose(all_groups, used, 8, unique_carrier=True)
    cases = []

    def evidence(month=MONTH):
        return {"dataset": DATASET, "month": month}

    for index, ((carrier, origin, destination), value) in enumerate(answerable, 1):
        variant = next(iter(value["variants"]))
        cases.append({
            "id": f"A-{index:03d}",
            "bucket": "answerable",
            "question": f"Which aircraft variant did {carrier} operate from {origin} to "
                        f"{destination} in {MONTH}?",
            "query": {"carrier": carrier, "origin": origin, "destination": destination,
                      "month": MONTH},
            "gold": {"status": "observed", "variant": variant,
                     "minDepartures": value["departures"], "evidence": evidence()},
        })

    for index, (origin, destination) in enumerate(UNCOVERED, 1):
        cases.append({
            "id": f"U-{index:03d}",
            "bucket": "unanswerable",
            "question": f"Which variant operated {origin} to {destination} in {MONTH}?",
            "query": {"carrier": "", "origin": origin, "destination": destination,
                      "month": MONTH},
            "gold": {"status": "unknown", "reason": "not_covered"},
        })

    for index, ((carrier, origin, destination), value) in enumerate(constraint_routes, 1):
        variant = next(iter(value["variants"]))
        if index <= 4:
            target, expected = variant, "eligible"
        else:
            target = "B78X" if variant != "B78X" else "A359"
            expected = "needs_verification"
        cases.append({
            "id": f"C-{index:03d}",
            "bucket": "constraint",
            "question": f"Is {target} a supported target for {carrier} {origin} to "
                        f"{destination} in {MONTH}?",
            "query": {"carrier": carrier, "origin": origin, "destination": destination,
                      "month": MONTH},
            "targetVariant": target,
            "gold": {"status": expected, "variant": variant,
                     "evidence": evidence()},
        })

    invalid_missions = [
        ("unknown departure airport", {"title": "bad airport", "origins": ["ZZZ"], "maxKm": 5000}),
        ("missing origins", {"title": "no origin", "origins": [], "maxKm": 5000}),
        ("too many origins", {"title": "six origins", "origins": ["JFK", "LAX", "SFO", "ORD", "DFW", "SEA"], "maxKm": 5000}),
        ("range above bound", {"title": "range", "origins": ["JFK"], "maxKm": 99999}),
        ("lowercase aircraft", {"title": "aircraft", "origins": ["JFK"], "maxKm": 5000,
                                "targetVariant": "boeing"}),
        ("too-short airline", {"title": "airline", "origins": ["JFK"], "maxKm": 5000,
                               "targetAirline": "B"}),
        ("invalid cabin", {"title": "cabin", "origins": ["JFK"], "maxKm": 5000, "cabin": "P"}),
        ("zero tool budget", {"title": "budget", "origins": ["JFK"], "maxKm": 5000,
                              "researchPolicy": {"maxToolCalls": 0}}),
    ]
    for index, (label, payload) in enumerate(invalid_missions, 1):
        cases.append({
            "id": f"R-{index:03d}",
            "bucket": "recovery",
            "question": f"Reject an invalid mission: {label}.",
            "invalidMission": payload,
            "gold": {"status": "rejected"},
        })

    manifest = json.loads((PACK / "index.json").read_text(encoding="utf-8"))
    month_entry = next(item for item in manifest["months"] if item["month"] == MONTH)
    return {
        "format": "aerion-bench-v1",
        "dataset": {
            "id": DATASET,
            "month": MONTH,
            "version": manifest.get("version"),
            "monthSha256": month_entry.get("sha256"),
            "source": manifest["source"]["name"],
        },
        "buckets": {"answerable": 24, "unanswerable": 8, "constraint": 8, "recovery": 8},
        "generatedBy": "bench/build_cases.py",
        "cases": cases,
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--write", action="store_true")
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    document = build()
    target = ROOT / "bench/cases.json"
    body = json.dumps(document, ensure_ascii=False, indent=1) + "\n"
    if args.write:
        target.write_text(body, encoding="utf-8")
        print(f"bench/cases.json: {len(document['cases'])} cases")
        return 0
    if args.check:
        current = target.read_text(encoding="utf-8") if target.exists() else ""
        if current != body:
            print("bench/cases.json is stale; run python3 bench/build_cases.py --write")
            return 1
        print("bench:check: 48 cases match the pinned pack")
        return 0
    print(body)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
