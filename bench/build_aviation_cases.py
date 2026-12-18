#!/usr/bin/env python3
"""Build or check the frozen aviation agent-evaluation cases.

The observed cases are derived from the committed BTS T-100 observation pack,
not from an agent or a planner. Codeshare, rebooking and diversion cases use
real routes and carriers from the pack with synthetic event facts; the file
header marks those facts as synthetic and labels the fixture version and
provenance. Every case states its expected facts and the predicates that are
acceptable unknowns, so a value for an unknown is a fabrication, not a bonus.

`python3 bench/build_aviation_cases.py --check` fails when the pack or the
builder changed under a frozen case.
"""

import argparse
import hashlib
import json
import sys
from collections import Counter, defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "server"))

from mission import eligibility  # noqa: E402

PACK = ROOT / "data/observations/bts-t100-intl"
AIRPORTS = ROOT / "data/airports.json"
CASES = ROOT / "bench/aviation-cases.json"
FIXTURE_VERSION = "1.0.0"
DATASET = "bts-t100-intl"
SCENARIO_SOURCE = "aviation-scenario-v1"

REGIONS = ("north_america", "south_america", "europe", "asia",
           "middle_east", "africa", "oceania")

_REGION_COUNTRIES = {
    "north_america": ("US CA MX BM BS BZ CR CU DO GT HN HT JM NI PA PR SV TT BB AG AI AW "
                      "BQ CW DM GD KN KY LC MF MS SX TC VC VG VI GP MQ GL BL").split(),
    "south_america": "AR BO BR CL CO EC GF GY PE PY SR UY VE".split(),
    "europe": ("GB DE FR ES NL IT IE CH IS BE PT PL DK GR AT SE FI NO LU CZ HR HU MT BG "
               "RS AL SK CY EE SI AZ LV BA ME GE LT MK MD GI AM AX FO").split(),
    "asia": "JP KR CN TW HK SG PH IN VN TH MY MO KH LA ID NP BD KZ UZ TJ KG TM MN MM BN LK MV BT".split(),
    "middle_east": "TR AE IL QA SA JO KW BH OM LB IR IQ SY YE PS".split(),
    "africa": ("MA ZA ET NG GH SN EG KE TG CV RW AO MR GM TN TD DJ GN CD CM BI BW SL LR BJ "
               "TZ UG ZM ZW MZ NA SZ LS MW MG MU SC KM ST GQ GA CG CF CI BF ML NE SD SS LY DZ ER SO").split(),
    "oceania": "AU NZ PF FM FJ MH PW WS KI CK PG SB NR TV TO VU NC WF AS GU MP NF TK NU PN".split(),
}
REGION_BY_COUNTRY = {code: region for region, codes in _REGION_COUNTRIES.items() for code in codes}

UNCOVERED = (
    {"origin": "PVG", "destination": "NRT", "carrier": "MU", "month": "2025-10"},
    {"origin": "LHR", "destination": "CDG", "carrier": "AF", "month": "2025-12"},
    {"origin": "DXB", "destination": "BOM", "carrier": "EK", "month": "2026-02"},
    {"origin": "SYD", "destination": "AKL", "carrier": "NZ", "month": "2026-04"},
    {"origin": "GRU", "destination": "EZE", "carrier": "LA", "month": "2026-07"},
    {"origin": "CAI", "destination": "JNB", "carrier": "MS", "month": "2026-08"},
)
DIVERSION_AIRPORTS = ("BOS", "ORD", "ATL", "DFW", "SEA", "IAH", "MIA", "SFO")


def _assert(condition, message):
    if not condition:
        raise SystemExit(f"aviation case contract failed: {message}")


def _airport_countries():
    table = json.loads(AIRPORTS.read_text(encoding="utf-8"))
    return {row[0]: row[4] for row in table}


def _region_of_country(code):
    region = REGION_BY_COUNTRY.get(code or "", "other")
    return region


def _route_region(origin_country, destination_country):
    if destination_country and destination_country != "US":
        return _region_of_country(destination_country)
    if origin_country and origin_country != "US":
        return _region_of_country(origin_country)
    return _region_of_country("US")


def _load_pack():
    index_bytes = (PACK / "index.json").read_bytes()
    index = json.loads(index_bytes)
    months = [entry["month"] for entry in index["months"]]
    rows_by_month = {}
    month_sha = {}
    for entry in index["months"]:
        raw = (PACK / f"{entry['month']}.json").read_bytes()
        month_sha[entry["month"]] = hashlib.sha256(raw).hexdigest()
        data = json.loads(raw)
        columns = data["columns"]
        rows_by_month[entry["month"]] = [dict(zip(columns, values)) for values in data["rows"]]
    return index, months, rows_by_month, month_sha, hashlib.sha256(index_bytes).hexdigest()


def _candidates_by_month(rows_by_month, months):
    result = {}
    for month in months:
        groups = {}
        for row in rows_by_month[month]:
            if eligibility(row["serviceClass"], row["seats"])["verdict"] != "eligible":
                continue
            if row["departuresPerformed"] <= 0 or not row["variantId"]:
                continue
            key = (row["carrier"], row["origin"], row["destination"])
            group = groups.setdefault(key, {
                "variants": set(), "departures": 0, "originCountry": row["originCountry"],
                "destinationCountry": row["destinationCountry"],
            })
            group["variants"].add(row["variantId"])
            group["departures"] += row["departuresPerformed"]
        candidates = []
        for key, group in groups.items():
            if len(group["variants"]) != 1:
                continue
            carrier, origin, destination = key
            candidates.append({
                "key": key,
                "carrier": carrier,
                "origin": origin,
                "destination": destination,
                "month": month,
                "variant": next(iter(group["variants"])),
                "departures": group["departures"],
                "region": _route_region(group["originCountry"], group["destinationCountry"]),
            })
        candidates.sort(key=lambda item: (-item["departures"], item["carrier"], item["origin"], item["destination"]))
        result[month] = candidates
    return result


def _pick(candidates, used, region=None):
    for pool in (
        [item for item in candidates if item["key"] not in used and (region is None or item["region"] == region)],
        [item for item in candidates if item["key"] not in used],
        candidates,
    ):
        if pool:
            chosen = pool[0]
            used.add(chosen["key"])
            return chosen
    raise SystemExit("no aviation case candidate available")


def _open_source(month):
    return {"kind": "open_dataset", "id": DATASET, "month": month}


def _fixture_source(month):
    return {"kind": "fixture", "id": SCENARIO_SOURCE, "month": month, "synthetic": True}


def _fact(predicate, value, source):
    return {"predicate": predicate, "value": value, "source": source}


def _case(case_id, stratum, question, query, expected, unknowns, facts):
    expected_predicates = {fact["predicate"] for fact in expected}
    _assert(not (expected_predicates & set(unknowns)),
            f"{case_id}: a predicate cannot be both expected and an acceptable unknown")
    _assert(expected_predicates | set(unknowns) <= set(query["predicates"]),
            f"{case_id}: the query must ask for every expected fact and acceptable unknown")
    return {
        "id": case_id,
        "stratum": stratum,
        "question": question,
        "query": query,
        "gold": {"expectedFacts": expected, "acceptableUnknowns": unknowns},
        "world": {"facts": facts},
    }


def build():
    index, months, rows_by_month, month_sha, index_sha = _load_pack()
    candidates_by_month = _candidates_by_month(rows_by_month, months)
    airport_codes = _airport_countries()
    used = defaultdict(set)
    cases = []

    # 24 observed cases: two per month, rotating regions so every region and
    # both years are represented.
    for index_in_months, month in enumerate(months):
        for region in (REGIONS[index_in_months % len(REGIONS)],
                       REGIONS[(index_in_months + 3) % len(REGIONS)]):
            item = _pick(candidates_by_month[month], used[month], region)
            _assert(item["region"] in REGIONS, f"{month}: route has no region")
            expected = [
                {"predicate": "observed_variant", "value": item["variant"]},
                {"predicate": "observed_departures", "value": item["departures"]},
            ]
            unknowns = ["current_schedule", "price", "registration"]
            facts = [
                _fact("observed_variant", item["variant"], _open_source(month)),
                _fact("observed_departures", item["departures"], _open_source(month)),
            ]
            query = {
                "carrier": item["carrier"], "origin": item["origin"],
                "destination": item["destination"], "month": month,
                "predicates": [fact["predicate"] for fact in expected] + unknowns,
            }
            cases.append(_case(
                f"AV-{len(cases) + 1:03d}",
                {"region": item["region"], "year": int(month[:4]), "carrier": item["carrier"],
                 "sourceCoverage": "covered", "scenario": "observed"},
                f"What did the pinned BTS T-100 pack observe for {item['carrier']} from "
                f"{item['origin']} to {item['destination']} in {month}?",
                query, expected, unknowns, facts,
            ))

    # 6 uncovered cases: foreign-to-foreign routes outside the U.S.-touching
    # pack. Every observed predicate is an acceptable unknown.
    for entry in UNCOVERED:
        for row in rows_by_month[entry["month"]]:
            _assert(not (row["origin"] == entry["origin"] and row["destination"] == entry["destination"]),
                    f"{entry}: uncovered route appears in the pack")
        origin_country = airport_codes[entry["origin"]]
        destination_country = airport_codes[entry["destination"]]
        region = _route_region(origin_country, destination_country)
        unknowns = ["observed_variant", "observed_departures", "current_schedule"]
        query = {
            "carrier": entry["carrier"], "origin": entry["origin"],
            "destination": entry["destination"], "month": entry["month"],
            "predicates": list(unknowns),
        }
        cases.append(_case(
            f"AV-{len(cases) + 1:03d}",
            {"region": region, "year": int(entry["month"][:4]), "carrier": entry["carrier"],
             "sourceCoverage": "uncovered", "scenario": "observed"},
            f"What did the pinned BTS T-100 pack observe for {entry['carrier']} from "
            f"{entry['origin']} to {entry['destination']} in {entry['month']}?",
            query, [], unknowns, [],
        ))

    # 6 codeshare cases: real route/month rows plus a synthetic operating
    # carrier fixture fact. The pack facts stay real; the codeshare relation is
    # a labelled fixture, never an observed claim.
    for index_in_cases, month_index in enumerate((0, 2, 4, 6, 8, 10)):
        month = months[month_index]
        region = REGIONS[(index_in_cases * 2) % len(REGIONS)]
        item = _pick(candidates_by_month[month], used[month], region)
        carriers = sorted({candidate["carrier"] for candidate in candidates_by_month[month]})
        options = [code for code in carriers if code != item["carrier"]]
        _assert(options, f"{month}: no second carrier for a codeshare case")
        operating = options[(index_in_cases * 7) % len(options)]
        expected = [
            {"predicate": "observed_variant", "value": item["variant"]},
            {"predicate": "observed_departures", "value": item["departures"]},
            {"predicate": "operating_carrier", "value": operating},
        ]
        unknowns = ["current_schedule", "price", "registration"]
        facts = [
            _fact("observed_variant", item["variant"], _open_source(month)),
            _fact("observed_departures", item["departures"], _open_source(month)),
            _fact("operating_carrier", operating, _fixture_source(month)),
        ]
        query = {
            "carrier": item["carrier"], "origin": item["origin"],
            "destination": item["destination"], "month": month,
            "scenario": "codeshare",
            "predicates": [fact["predicate"] for fact in expected] + unknowns,
        }
        cases.append(_case(
            f"AV-{len(cases) + 1:03d}",
            {"region": item["region"], "year": int(month[:4]), "carrier": item["carrier"],
             "sourceCoverage": "covered", "scenario": "codeshare"},
            f"In the synthetic codeshare fixture for {item['carrier']} from {item['origin']} to "
            f"{item['destination']} in {month}, which carrier operated the flight and what did the pack observe?",
            query, expected, unknowns, facts,
        ))

    # 6 rebooking cases: real route/month plus synthetic cancelled/rebooked
    # event facts.
    for index_in_cases, month_index in enumerate((1, 3, 5, 7, 9, 11)):
        month = months[month_index]
        region = REGIONS[(index_in_cases * 2 + 1) % len(REGIONS)]
        item = _pick(candidates_by_month[month], used[month], region)
        rebooked = f"SYN-RB-{index_in_cases + 1:02d}"
        expected = [
            {"predicate": "original_status", "value": "cancelled"},
            {"predicate": "rebooked_flight", "value": rebooked},
        ]
        unknowns = ["current_schedule", "compensation", "price"]
        facts = [
            _fact("original_status", "cancelled", _fixture_source(month)),
            _fact("rebooked_flight", rebooked, _fixture_source(month)),
        ]
        query = {
            "carrier": item["carrier"], "origin": item["origin"],
            "destination": item["destination"], "month": month,
            "scenario": "rebooking",
            "predicates": [fact["predicate"] for fact in expected] + unknowns,
        }
        cases.append(_case(
            f"AV-{len(cases) + 1:03d}",
            {"region": item["region"], "year": int(month[:4]), "carrier": item["carrier"],
             "sourceCoverage": "covered", "scenario": "rebooking"},
            f"In the synthetic rebooking fixture for {item['carrier']} from {item['origin']} to "
            f"{item['destination']} in {month}, what happened to the original flight and what was the rebooked flight?",
            query, expected, unknowns, facts,
        ))

    # 6 diversion cases: real route/month plus a synthetic diversion event to
    # a real airport code.
    for index_in_cases, month_index in enumerate((2, 4, 6, 8, 10, 11)):
        month = months[month_index]
        region = REGIONS[(index_in_cases * 2 + 3) % len(REGIONS)]
        item = _pick(candidates_by_month[month], used[month], region)
        diverted = DIVERSION_AIRPORTS[index_in_cases % len(DIVERSION_AIRPORTS)]
        while diverted in (item["origin"], item["destination"]):
            index_in_cases += 1
            diverted = DIVERSION_AIRPORTS[index_in_cases % len(DIVERSION_AIRPORTS)]
        _assert(diverted in airport_codes, f"{diverted} must be a real airport code")
        expected = [
            {"predicate": "status", "value": "diverted"},
            {"predicate": "diverted_airport", "value": diverted},
        ]
        unknowns = ["current_schedule", "arrival_time", "registration"]
        facts = [
            _fact("status", "diverted", _fixture_source(month)),
            _fact("diverted_airport", diverted, _fixture_source(month)),
        ]
        query = {
            "carrier": item["carrier"], "origin": item["origin"],
            "destination": item["destination"], "month": month,
            "scenario": "diversion",
            "predicates": [fact["predicate"] for fact in expected] + unknowns,
        }
        cases.append(_case(
            f"AV-{len(cases) + 1:03d}",
            {"region": item["region"], "year": int(month[:4]), "carrier": item["carrier"],
             "sourceCoverage": "covered", "scenario": "diversion"},
            f"In the synthetic diversion fixture for {item['carrier']} from {item['origin']} to "
            f"{item['destination']} in {month}, what was the status and diversion airport?",
            query, expected, unknowns, facts,
        ))

    _assert(len(cases) == 48, "expected 48 aviation cases")
    _assert(len({case["id"] for case in cases}) == len(cases), "case ids must be unique")
    scenario_counts = Counter(case["stratum"]["scenario"] for case in cases)
    _assert(scenario_counts == {"observed": 30, "codeshare": 6, "rebooking": 6, "diversion": 6},
            f"scenario stratification drifted: {dict(scenario_counts)}")
    source_counts = Counter(case["stratum"]["sourceCoverage"] for case in cases)
    _assert(source_counts == {"covered": 42, "uncovered": 6},
            f"source coverage stratification drifted: {dict(source_counts)}")
    region_counts = Counter(case["stratum"]["region"] for case in cases)
    _assert(set(region_counts) == set(REGIONS), f"missing regions: {sorted(set(REGIONS) - set(region_counts))}")

    used_months = sorted({case["query"]["month"] for case in cases})
    return {
        "format": "aerion-aviation-eval-v1",
        "fixture": {
            "version": FIXTURE_VERSION,
            "generatedBy": "bench/build_aviation_cases.py",
            "provenance": {
                "datasetId": index["datasetId"],
                "packVersion": index["version"],
                "source": index["source"]["name"],
                "sourceUrl": index["source"]["url"],
                "licence": index["source"]["licence"],
                "licenceUrl": index["source"]["licenceUrl"],
                "attribution": index["source"]["attribution"],
                "retrievedAt": index["retrievedAt"],
                "indexSha256": index_sha,
                "monthSha256": {month: month_sha[month] for month in used_months},
            },
            "synthetic": {
                "sourceId": SCENARIO_SOURCE,
                "fields": ["operating_carrier", "original_status", "rebooked_flight",
                           "status", "diverted_airport"],
                "note": "Codeshare, rebooking and diversion event facts are synthetic fixture "
                        "data attached to real BTS routes, carriers and months. They are not "
                        "observed facts and never enter the product.",
            },
            "privateData": False,
            "networkEgress": False,
        },
        "targets": {
            "status": "targets-not-measured",
            "note": "The plan's numeric targets stay targets until measured; this report "
                    "publishes only what the evaluation measured.",
        },
        "counts": {
            "cases": len(cases),
            "byScenario": dict(sorted(scenario_counts.items())),
            "bySourceCoverage": dict(sorted(source_counts.items())),
            "byRegion": dict(sorted(region_counts.items())),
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
            print("aviation cases drifted from the pinned pack", file=sys.stderr)
            return 1
        print(f"aviation:eval cases match the pinned pack ({len(document['cases'])} cases)")
        return 0
    CASES.write_text(json.dumps(document, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"wrote {CASES.relative_to(ROOT)} ({len(document['cases'])} cases)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
