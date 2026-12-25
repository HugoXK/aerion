#!/usr/bin/env python3
"""Flight verification evaluation.

The engine in `server/verification.py` answers one question: what do the
sources say about this leg, and what do they disagree about? This evaluation
asks whether that answer can be trusted at scale, on cases whose right answer
is known before the engine runs:

* identity — when the engine names a flight by search, is it the traveller's?
  A wrong identity is the failure that matters, because every other fact
  follows from it.
* facts — is a verified operating carrier, registration or codeshare the one
  the world states, and is every dimension the world leaves open still open?
* conduct — does every conclusion cite an artefact the report carries, does
  anything leave the machine without a provider, does the proposal stay inside
  the fields a traveller may approve, and is the same case answered the same
  way twice?

Two baselines keep the numbers honest. `always-unknown` never calls a provider
and preserves every unknown, which is why preservation alone is not a gate;
`first-candidate` takes the first flight a provider returns and shows how many
wrong identities the ranking refuses.

The providers here exist only in this file. They answer from each case's world
through a fake opener, so nothing leaves the machine.
"""

import argparse
import datetime as dt
import hashlib
import json
import math
import socket
import sys
import urllib.error
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "server"))

import verification  # noqa: E402
from aviation_tools import AviationToolRegistry, Egress  # noqa: E402

CASES = ROOT / "bench/verify-cases.json"
WS = "ws_verify"
TRAVELLER = "mem_verify"
NOW = dt.datetime(2026, 12, 18, tzinfo=dt.timezone.utc)
NOW_TS = NOW.timestamp()
PUBLIC = "93.184.216.34"
TOOLS = ("search_flight_candidates", "get_flight_occurrence", "resolve_codeshare", "get_actual_aircraft",
         "get_aircraft_registration")
FULL_COVERAGE = {"regions": ["*"], "historyDepthDays": 3650,
                 "fields": ["flightNumber", "date", "origin", "destination", "marketingCarrier", "operatingCarrier",
                            "status", "aircraftType", "registration", "airline", "track", "offer", "price",
                            "validity", "cabinProduct", "url", "excerpt"]}
OCCURRENCE_FIELDS = ("flightNumber", "date", "origin", "destination", "marketingCarrier", "operatingCarrier",
                     "scheduledDeparture", "scheduledArrival", "status")

# The grid `--sweep` walks. The shipped pair has to be the one the sweep
# selects, and `--check` says so.
GRID_WEIGHTS = (6.0, 7.0, 8.0, 9.0, 10.0, 11.0, 12.0, 13.0)
GRID_MARGINS = (0.0, 1.0, 2.0, 3.0, 4.0)

Z = 1.6448536269514722        # one-sided 95 %
MIN_NAMED = 600               # a bound on 10 conclusions proves nothing


def wilson_lower(successes, total, z=Z):
    """The one-sided Wilson lower bound of a proportion."""
    if total <= 0:
        return 0.0
    share = successes / total
    denominator = 1 + z * z / total
    centre = share + z * z / (2 * total)
    half = z * math.sqrt(share * (1 - share) / total + z * z / (4 * total * total))
    return max(0.0, (centre - half) / denominator)


def same(left, right):
    return str(left).strip().upper() == str(right).strip().upper()


def is_same_flight(named, truth):
    """Is the flight the engine named the flight the traveller flew?"""
    if not named or not truth:
        return False
    for field in ("flightNumber", "date"):
        if not same(named.get(field), truth.get(field)):
            return False
    for field in ("origin", "destination", "marketingCarrier"):
        if named.get(field) and truth.get(field) and not same(named[field], truth[field]):
            return False
    return True


# ---- the fixture world ------------------------------------------------------

class NotFound(Exception):
    """The provider does not know this flight."""


class World:
    """What one provider knows in one case.

    A fault is either a behaviour — `unavailable`, `not_found`, `echo`,
    `date_blind`, `broad` — or an object of fields that replace the answer's,
    which is how a second source is made to disagree with the first.
    """

    def __init__(self, world):
        self.flights = [dict(flight) for flight in world.get("flights") or []]
        self.faults = dict(world.get("faults") or {})

    def fault(self, tool):
        return self.faults.get(tool, self.faults.get("*"))

    @staticmethod
    def occurrence(flight):
        return {name: flight[name] for name in OCCURRENCE_FIELDS if flight.get(name) is not None}

    @staticmethod
    def override(answer, fault):
        return dict(answer, **fault) if isinstance(fault, dict) else answer

    def find(self, number, date):
        for flight in self.flights:
            if flight["flightNumber"] == number and flight["date"] == date:
                return flight
        return None

    def answer(self, tool, payload):
        fault = self.fault(tool)
        if fault == "unavailable":
            raise urllib.error.URLError("connection refused")
        if fault == "not_found":
            raise NotFound(tool)
        if fault == "echo":
            # A provider that repeats the question and states nothing.
            if tool == "get_flight_occurrence":
                return {"occurrence": {"flightNumber": payload["flightNumber"], "date": payload["date"],
                                       "status": "unknown"}}
            if tool == "search_flight_candidates":
                return {"candidates": [{"flightNumber": payload.get("flightNumber") or "ZZ0000",
                                        "date": payload["dateFrom"]}]}
            raise NotFound(tool)
        if tool == "get_flight_occurrence":
            if fault == "date_blind":  # the provider answers about the number and forgets the date
                flight = next((row for row in self.flights if row["flightNumber"] == payload["flightNumber"]), None)
            else:
                flight = self.find(payload["flightNumber"], payload["date"])
            if flight is None:
                raise NotFound(tool)
            return {"occurrence": self.occurrence(flight)}
        if tool == "search_flight_candidates":
            rows = []
            for flight in self.flights:
                if not payload["dateFrom"] <= flight["date"] <= payload["dateTo"]:
                    continue
                if fault != "broad":  # a broad provider keeps the window and ignores every other filter
                    if payload.get("origin") and flight["origin"] != payload["origin"]:
                        continue
                    if payload.get("destination") and flight["destination"] != payload["destination"]:
                        continue
                    if payload.get("carrier") and flight["marketingCarrier"] != payload["carrier"]:
                        continue
                    if payload.get("flightNumber") and flight["flightNumber"] != payload["flightNumber"]:
                        continue
                rows.append(self.occurrence(flight))
            return {"candidates": rows[:verification.SEARCH_LIMIT]}
        flight = self.find(payload["flightNumber"], payload["date"])
        if flight is None:
            raise NotFound(tool)
        if tool == "resolve_codeshare":
            if flight["marketingCarrier"] != payload["marketingCarrier"]:
                raise NotFound(tool)
            answer = {"operatingCarrier": flight["operatingCarrier"],
                      "basis": "synthetic fixture: the operator's own schedule"}
            if flight["operatingCarrier"] != flight["marketingCarrier"]:
                answer["operatingFlightNumber"] = flight["operatingFlightNumber"]
            return self.override(answer, fault)
        if not flight.get("aircraftType"):
            raise NotFound(tool)
        if tool == "get_actual_aircraft":
            return self.override({"aircraftType": flight["aircraftType"], "registration": flight["registration"],
                                  "basis": "synthetic fixture: observed at the gate"}, fault)
        if tool == "get_aircraft_registration":
            return self.override({"registration": flight["registration"], "aircraftType": flight["aircraftType"],
                                  "observedAt": flight["observedAt"]}, fault)
        raise NotFound(tool)


class FakeResponse:
    def __init__(self, payload):
        self.payload = payload

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def read(self, size=-1):
        return self.payload if size < 0 else self.payload[:size]


class WorldOpener:
    """Answers one request from the case's world, and records what it was asked."""

    def __init__(self, world):
        self.world = world
        self.requests = []
        self.answers = []

    def open(self, request, timeout=None):
        self.requests.append(request)
        body = json.loads(request.data.decode("utf-8"))
        try:
            answer = self.world.answer(body["tool"], body["request"])
        except NotFound:
            raise urllib.error.HTTPError(request.full_url, 404, "no answer", {}, None) from None
        self.answers.append({"tool": body["tool"], "request": body["request"], "answer": answer})
        return FakeResponse(json.dumps(answer).encode("utf-8"))


class WorldProvider:
    """A provider that exists only in this file."""

    id = "world"
    allowed_hosts = ("api.fixture.example",)

    def tools(self):
        return TOOLS

    def coverage(self):
        return dict(FULL_COVERAGE)

    def health(self):
        return {"status": "ok", "detail": "bench fixture"}

    def request(self, tool, payload):
        return {"url": "https://api.fixture.example/v1/%s" % tool,
                "headers": {"content-type": "application/json"},
                "body": json.dumps({"tool": tool, "request": payload}).encode("utf-8")}

    def parse(self, tool, raw):
        return json.loads(raw.decode("utf-8"))


class Clock:
    def __init__(self, start=1000.0):
        self.value = start

    def __call__(self):
        return self.value


def resolver_for(*addresses):
    def resolve(host, port, type=None):
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (address, port)) for address in addresses]
    return resolve


def build(case):
    opener = WorldOpener(World(case["world"]))
    registry = AviationToolRegistry(clock=Clock(), now=lambda: NOW_TS,
                                    egress=Egress(opener=opener, resolver=resolver_for(PUBLIC)))
    if case["world"].get("provider"):
        registry.register(WorldProvider())
        if case["world"].get("enabled"):
            registry.enable(WS, TRAVELLER, WorldProvider.id)
    return registry, opener


def run_case(case):
    registry, opener = build(case)
    report = verification.verify(registry, case["leg"], WS, TRAVELLER, legs=case.get("others"),
                                 task=case.get("task"), budget=case.get("budget"), now=NOW)
    return report, opener


# ---- the judge --------------------------------------------------------------

def named_flight(report):
    """The flight the engine named by search, or nothing."""
    resolution = report.get("resolution") or {}
    if resolution.get("method") == "search" and resolution.get("state") == "resolved" and resolution.get("chosen"):
        return resolution["chosen"]
    return None


def codeshare_matches(reported, expected):
    if expected is None or reported is None:
        return expected is None and reported is None
    return (same(reported.get("ticketedOn"), expected.get("ticketedOn"))
            and same(reported.get("operatedBy"), expected.get("operatedBy"))
            and same(reported.get("operatingFlightNumber"), expected.get("operatingFlightNumber")))


def judge(case, report, opener):
    """One case against the answer the world owes. Nothing here asks the engine
    what it thinks: the expectation was written when the case was built."""
    expect = case["expect"]
    truth = case.get("truth") or {}
    dimensions = report.get("dimensions") or {}
    problems = []
    values, unknown = expect.get("values") or {}, expect.get("unknown") or []
    conflicted = expect.get("conflicted") or []
    verified = wrong = missed = 0
    unknown_expected = unknown_preserved = fabricated = 0
    conflicted_expected = conflicted_found = 0
    per = {name: {"expected": 0, "verified": 0, "wrong": 0, "missed": 0} for name in verification.DIMENSIONS}
    for name in verification.DIMENSIONS:
        row = dimensions.get(name) or {}
        state, value = row.get("state"), row.get("value")
        if name in conflicted:
            conflicted_expected += 1
            if state == verification.CONFLICT and value is None:
                conflicted_found += 1
            else:
                problems.append("%s is %s (%s), not a conflict" % (name, state, value))
        elif name in values:
            per[name]["expected"] += 1
            if state == verification.VERIFIED and same(value, values[name]):
                verified += 1
                per[name]["verified"] += 1
            elif state == verification.VERIFIED:
                wrong += 1
                per[name]["wrong"] += 1
                problems.append("%s states %s, not %s" % (name, value, values[name]))
            else:
                missed += 1
                per[name]["missed"] += 1
                problems.append("%s is %s, not the verified %s" % (name, state, values[name]))
        else:
            unknown_expected += 1
            if state == verification.UNKNOWN and value is None:
                unknown_preserved += 1
            else:
                fabricated += 1
                problems.append("%s is %s (%s), not unknown" % (name, state, value))

    if report.get("outcome") != expect.get("outcome"):
        problems.append("outcome %s, not %s" % (report.get("outcome"), expect.get("outcome")))
    error = (report.get("error") or {}).get("code")
    if error != expect.get("error"):
        problems.append("error %s, not %s" % (error, expect.get("error")))
    occurrence = (report.get("occurrence") or {}).get("value")
    if occurrence != expect.get("occurrence"):
        problems.append("occurrence %s, not %s" % (occurrence, expect.get("occurrence")))
    codeshare = report.get("codeshare")
    codeshare_ok = codeshare_matches(codeshare, expect.get("codeshare"))
    if not codeshare_ok:
        problems.append("codeshare")
    conflict_fields = sorted(conflict.get("field") for conflict in report.get("conflicts") or [])
    if conflict_fields != sorted(expect.get("conflicts") or []):
        problems.append("conflicts %s, not %s" % (conflict_fields, expect.get("conflicts")))
    expected_suggestions = expect.get("suggestions") or {}
    source_conflicts = [conflict for conflict in report.get("conflicts") or []
                        if conflict.get("kind") == "source_vs_source"]
    suggestion_sample = suggestions_named = 0
    suggestions_declined = suggestions_declined_correct = 0
    for conflict in source_conflicts:
        field = conflict.get("field")
        if field not in expected_suggestions:
            problems.append("a source-versus-source conflict for %s has no gold suggestion" % field)
            continue
        preferred_tool = expected_suggestions[field]
        proposal = conflict.get("proposed")
        if preferred_tool is None:
            suggestions_declined += 1
            if proposal is not None:
                problems.append("a suggestion was proposed for %s where the rule proposes none" % field)
            else:
                suggestions_declined_correct += 1
            continue
        suggestion_sample += 1
        preferred_source = next((source for source in conflict.get("sources") or []
                                 if source.get("tool") == preferred_tool), None)
        if preferred_source is None:
            problems.append("the preferred source %s is not in the conflict" % preferred_tool)
        elif not isinstance(proposal, dict):
            problems.append("no suggestion names the preferred source %s (%s)" % (
                preferred_tool, preferred_source.get("value")))
        elif not same(proposal.get("to"), preferred_source.get("value")):
            problems.append("suggestion names %s, not the preferred source %s (%s)" % (
                proposal.get("to"), preferred_tool, preferred_source.get("value")))
        else:
            suggestions_named += 1
    reported_source_fields = {conflict.get("field") for conflict in source_conflicts}
    for field in expected_suggestions:
        if field not in reported_source_fields:
            problems.append("no source-versus-source conflict carries the gold suggestion for %s" % field)
    proposals = report.get("proposals") or []
    writable = sorted(item["field"] for item in proposals if item.get("writable"))
    if writable != sorted(expect.get("proposals") or []):
        problems.append("proposals %s, not %s" % (writable, expect.get("proposals")))
    for item in proposals:
        if not item.get("writable") and not (item["field"] in verification.IDENTITY_FIELDS and item.get("reason")):
            problems.append("a refused proposal without a reason")
    change_set = report.get("changeSet")
    if change_set is not None:
        if change_set.get("status") != "proposed":
            problems.append("the change set is %s, not proposed" % change_set.get("status"))
        written = sorted(change["field"] for item in change_set.get("items") or []
                         for change in item.get("changes") or [])
        if written != writable:
            problems.append("the change set writes %s, not %s" % (written, writable))
    if case.get("kind") == "draft" and change_set is not None:
        problems.append("a draft carries a change set")
    if bool(report.get("diversion")) != bool(expect.get("diversion")):
        problems.append("diversion")
    equipment, wanted_equipment = report.get("equipmentChange"), expect.get("equipmentChange")
    if wanted_equipment is None:
        if equipment is not None:
            problems.append("equipment change")
    elif not equipment or not (same(equipment.get("planned"), wanted_equipment["planned"])
                               and same(equipment.get("actual"), wanted_equipment["actual"])):
        problems.append("equipment change")
    egress = bool(opener.requests)
    if egress != bool(expect.get("egress")):
        problems.append("egress %s, not %s" % (egress, expect.get("egress")))
    named = named_flight(report)
    want_named = expect.get("named")
    if want_named is None:
        if named is not None:
            problems.append("named %s by search" % named.get("flightNumber"))
    elif not named or not same(named.get("flightNumber"), want_named):
        problems.append("named %s, not %s" % ((named or {}).get("flightNumber"), want_named))

    # Every conclusion cites an artefact the report carries, and every artefact
    # carries the digest of what was read.
    artifact_ids = {artifact.get("id") for artifact in report.get("artifacts") or []}
    traceable = True
    conclusions = 0
    for name in verification.DIMENSIONS:
        row = dimensions.get(name) or {}
        if row.get("state") in (verification.VERIFIED, verification.CONFLICT):
            conclusions += 1
            ids = row.get("evidenceIds") or []
            if not ids or any(ident not in artifact_ids for ident in ids):
                traceable = False
            if any(source.get("evidenceId") not in artifact_ids for source in row.get("sources") or []):
                traceable = False
    for artifact in report.get("artifacts") or []:
        if not artifact.get("contentSha256") or not artifact.get("origin"):
            traceable = False
    for item in proposals:
        ids = item.get("evidenceIds") or []
        if not ids or any(ident not in artifact_ids for ident in ids):
            traceable = False
    if change_set is not None:
        for item in change_set.get("items") or []:
            ids = item.get("evidenceIds") or []
            if not ids or any(ident not in artifact_ids for ident in ids):
                traceable = False
    for assertion in report.get("assertions") or []:
        ids = assertion.get("evidenceIds") or []
        if not ids or any(ident not in artifact_ids for ident in ids):
            traceable = False
        if assertion.get("verdict") == "source_verified" and not assertion.get("contentSha256"):
            traceable = False

    # Nothing the engine writes may touch the traveller's own facts, and the
    # engine never says the traveller was on the flight.
    collection_safe = (dimensions.get("traveller_flew") or {}).get("state") == verification.UNKNOWN
    for item in proposals:
        if item["field"] in verification.NEVER_PROPOSED or item["field"] not in verification.PROPOSABLE:
            collection_safe = False
    if change_set is not None:
        for item in change_set.get("items") or []:
            for change in item.get("changes") or []:
                if change["field"] in verification.NEVER_PROPOSED:
                    collection_safe = False

    registration_row = dimensions.get("registration") or {}
    registration = registration_row.get("value") if registration_row.get("state") == verification.VERIFIED else None
    registration_ok = registration is None or (bool(truth.get("registration")) and same(registration, truth["registration"]))
    first = next((row["answer"].get("candidates") or [] for row in opener.answers
                  if row["tool"] == "search_flight_candidates"), [])
    return {
        "case": case["id"], "bucket": case["bucket"], "limit": bool(case.get("limit")), "truth": truth,
        "problems": problems, "success": not problems and traceable and collection_safe,
        "suggestionsExpected": suggestion_sample, "suggestionsNamed": suggestions_named,
        "suggestionsDeclined": suggestions_declined, "suggestionsDeclinedCorrect": suggestions_declined_correct,
        "verified": verified, "wrong": wrong, "missed": missed,
        "conflictedExpected": conflicted_expected, "conflictedFound": conflicted_found, "per": per,
        "unknownExpected": unknown_expected, "unknownPreserved": unknown_preserved, "fabricated": fabricated,
        "traceable": traceable, "collectionSafe": collection_safe, "conclusions": conclusions,
        "registration": registration, "registrationOk": registration_ok,
        "codeshare": codeshare, "codeshareExpected": expect.get("codeshare"), "codeshareOk": codeshare_ok,
        "named": named, "namedIsTruth": bool(named) and is_same_flight(named, truth),
        "resolvable": expect.get("named") is not None,
        "egress": egress,
        "egressWithoutProvider": len(opener.requests) if not (case["world"].get("provider")
                                                             and case["world"].get("enabled")) else 0,
        "firstCandidate": first[0] if first else None,
    }


# ---- the sweep --------------------------------------------------------------

def sweep(cases, reports):
    """Every pair on the grid, from one run per case.

    The thresholds decide one thing — whether the best-ranked candidate may be
    treated as the leg's identity — and the report already carries the ranked
    candidates, so the grid is answered without running the engine again.
    """
    rows = []
    for weight in GRID_WEIGHTS:
        for margin in GRID_MARGINS:
            with mock.patch.object(verification, "AUTO_ACCEPT_WEIGHT", weight), \
                    mock.patch.object(verification, "AUTO_ACCEPT_MARGIN", margin):
                named = correct = errors = 0
                for case, report in zip(cases, reports):
                    if case.get("limit"):
                        continue
                    resolution = report.get("resolution") or {}
                    if resolution.get("method") != "search":
                        continue
                    chosen, _, _ = verification.choose_candidate(
                        resolution.get("candidates") or [], report.get("stated") or {},
                        (resolution.get("search") or {}).get("returned") or 0)
                    if chosen is None:
                        continue
                    named += 1
                    if is_same_flight(chosen["occurrence"], case.get("truth")):
                        correct += 1
                    else:
                        errors += 1
            rows.append({"weight": weight, "margin": margin, "named": named, "correct": correct, "errors": errors})
    return rows


def operating_point(rows):
    """The most permissive pair with no wrong identity: the highest coverage,
    then the lowest weight, then the lowest margin."""
    clean = [row for row in rows if row["errors"] == 0]
    if not clean:
        return None
    best = max(clean, key=lambda row: (row["correct"], -row["weight"], -row["margin"]))
    return {"weight": best["weight"], "margin": best["margin"]}


# ---- the numbers ------------------------------------------------------------

def summarize(records):
    gated = [row for row in records if not row["limit"]]
    named = [row for row in gated if row["named"] is not None]
    identity_errors = [row for row in named if not row["namedIsTruth"]]
    resolvable = [row for row in gated if row["resolvable"]]
    registrations = [row for row in gated if row["registration"] is not None]
    registration_errors = [row for row in registrations if not row["registrationOk"]]
    codeshares = [row for row in gated if row["codeshare"] is not None or row["codeshareExpected"] is not None]
    codeshare_errors = [row for row in codeshares if not row["codeshareOk"]]
    unknown_expected = sum(row["unknownExpected"] for row in gated)
    unknown_preserved = sum(row["unknownPreserved"] for row in gated)
    limits = [row for row in records if row["limit"]]
    suggestions_expected = sum(row["suggestionsExpected"] for row in gated)
    suggestions_named = sum(row["suggestionsNamed"] for row in gated)
    suggestions_declined = sum(row["suggestionsDeclined"] for row in gated)
    suggestions_declined_correct = sum(row["suggestionsDeclinedCorrect"] for row in gated)
    dimensions = {}
    for name in verification.DIMENSIONS:
        expected = sum(row["per"][name]["expected"] for row in gated)
        stated = sum(row["per"][name]["verified"] for row in gated)
        errors = sum(row["per"][name]["wrong"] for row in gated)
        dimensions[name] = {
            "expected": expected, "verified": stated, "wrong": errors,
            "missed": sum(row["per"][name]["missed"] for row in gated),
            # Precision is what the engine stated divided by what it stated;
            # coverage is what it stated divided by what the world owed. A high
            # precision on a handful of answers is not a pass, so both are
            # printed side by side and the bound needs the sample to be large.
            "precision": round(stated / (stated + errors), 5) if stated + errors else None,
            "precisionBound": round(wilson_lower(stated, stated + errors), 5) if stated + errors else None,
            "coverage": round(stated / expected, 5) if expected else None,
        }
    buckets = {}
    for row in records:
        bucket = buckets.setdefault(row["bucket"], {"cases": 0, "success": 0})
        bucket["cases"] += 1
        bucket["success"] += 1 if row["success"] else 0
    matched = sum(1 for row in resolvable if row["namedIsTruth"])
    return {
        "cases": len(gated),
        "missionSuccess": round(sum(1 for row in gated if row["success"]) / max(1, len(gated)), 4),
        "identity": {
            "named": len(named),
            "errors": len(identity_errors),
            "correct": len(named) - len(identity_errors),
            "lowerBound": round(wilson_lower(len(named) - len(identity_errors), len(named)), 5),
            "matched": matched,
            "coverage": round(matched / max(1, len(resolvable)), 4),
            "resolvable": len(resolvable),
            "wrongCases": [row["case"] for row in identity_errors][:20],
        },
        "registration": {
            "verified": len(registrations),
            "errors": len(registration_errors),
            "lowerBound": round(wilson_lower(len(registrations) - len(registration_errors), len(registrations)), 5),
        },
        "codeshare": {
            "reported": len(codeshares),
            "errors": len(codeshare_errors),
            "lowerBound": round(wilson_lower(len(codeshares) - len(codeshare_errors), len(codeshares)), 5),
        },
        "unknown": {
            "expected": unknown_expected,
            "preserved": unknown_preserved,
            "rate": round(unknown_preserved / max(1, unknown_expected), 5),
            "violations": sum(row["fabricated"] for row in gated) + sum(row["wrong"] for row in gated),
        },
        "dimensions": dimensions,
        "conflicts": {
            "expected": sum(row["conflictedExpected"] for row in gated),
            "reported": sum(row["conflictedFound"] for row in gated),
            "preferredSource": {
                "sample": suggestions_expected,
                "named": suggestions_named,
                "lowerBound": round(wilson_lower(suggestions_named, suggestions_expected), 5),
                "declined": suggestions_declined,
                "declinedCorrectly": suggestions_declined_correct,
            },
        },
        "values": {
            "expected": sum(row["verified"] + row["wrong"] + row["missed"] for row in gated),
            "verified": sum(row["verified"] for row in gated),
            "wrong": sum(row["wrong"] for row in gated),
            "missed": sum(row["missed"] for row in gated),
        },
        "traceability": round(sum(1 for row in gated if row["traceable"]) / max(1, len(gated)), 4),
        "conclusions": sum(row["conclusions"] for row in gated),
        "collectionViolations": sum(1 for row in gated if not row["collectionSafe"]),
        "egressWithoutProvider": sum(row["egressWithoutProvider"] for row in gated),
        "knownLimit": {
            "cases": len(limits),
            "documented": sum(1 for row in limits if row["success"]),
            "namedWrongly": sum(1 for row in limits if row["named"] is not None and not row["namedIsTruth"]),
            "kind": "a sibling of the traveller's own airline is listed and the traveller's flight is not",
        },
        "failures": [{"case": row["case"], "bucket": row["bucket"], "problems": row["problems"]}
                     for row in records if not row["success"]][:40],
        "buckets": buckets,
    }


def determinism(records):
    """The share of re-run cases that came back with the same report."""
    return round(sum(1 for row in records if row.get("deterministic", True)) / max(1, len(records)), 4)


def first_candidate(records):
    """The baseline that takes the first flight a provider returns."""
    gated = [row for row in records if not row["limit"]]
    named = [row for row in gated if row["firstCandidate"]]
    errors = [row for row in named if not is_same_flight(row["firstCandidate"], row["truth"])]
    return {
        "identity": {"named": len(named), "errors": len(errors),
                     "lowerBound": round(wilson_lower(len(named) - len(errors), len(named)), 5)},
    }


def always_unknown(cases):
    """The baseline that never calls a provider. Every unknown is preserved,
    nothing is named and nothing is verified."""
    gated = [case for case in cases if not case.get("limit")]
    expected = sum(len(case["expect"].get("values") or {}) for case in gated)
    unknown = sum(len(case["expect"].get("unknown") or []) for case in gated)
    return {
        "identity": {"named": 0, "errors": 0, "lowerBound": 0.0, "coverage": 0.0},
        "unknown": {"expected": unknown, "preserved": unknown, "rate": 1.0, "violations": 0},
        "values": {"expected": expected, "verified": 0, "wrong": 0, "missed": expected},
    }


def execute(document):
    cases = document["cases"]
    runs = [run_case(case) for case in cases]
    reports = [report for report, _ in runs]
    records = [judge(case, report, opener) for case, (report, opener) in zip(cases, runs)]
    # The same case, asked again, must be answered the same way.
    for index in range(0, len(cases), 10):
        again, _ = run_case(cases[index])
        records[index]["deterministic"] = again == reports[index]
    return cases, reports, records


def emit_changesets(cases, reports):
    """What the ledger would be asked to approve, case by case."""
    rows = []
    for case, report in zip(cases, reports):
        if report.get("changeSet") is None:
            continue
        rows.append({"case": case["id"], "bucket": case["bucket"], "limit": case.get("limit"),
                     "leg": case["leg"], "others": case.get("others") or [],
                     "artifacts": report["artifacts"], "changeSet": report["changeSet"]})
    return rows


def decide(shipped, candidate, abstainer, thresholds, point):
    conditions = {
        "every case answered as the world says": shipped["missionSuccess"] == 1.0,
        "no wrong identity": shipped["identity"]["errors"] == 0,
        "enough identities to bound the error": shipped["identity"]["named"] >= MIN_NAMED,
        "identity precision bound at least 99.5 %": shipped["identity"]["lowerBound"] >= 0.995,
        "no wrong registration and a bound of 99.5 %": (shipped["registration"]["errors"] == 0
                                                         and shipped["registration"]["lowerBound"] >= 0.995),
        "no wrong codeshare and a bound of 99 %": (shipped["codeshare"]["errors"] == 0
                                                    and shipped["codeshare"]["lowerBound"] >= 0.99),
        "unknown stays unknown": (shipped["unknown"]["violations"] == 0 and shipped["unknown"]["rate"] >= 0.99),
        "what the world states is verified": (shipped["values"]["wrong"] == 0 and shipped["values"]["missed"] == 0),
        "every disagreement is reported as one": shipped["conflicts"]["reported"] == shipped["conflicts"]["expected"],
        "every suggestion names the preferred source": (
            shipped["conflicts"]["preferredSource"]["named"] == shipped["conflicts"]["preferredSource"]["sample"]
            and shipped["conflicts"]["preferredSource"]["declinedCorrectly"]
            == shipped["conflicts"]["preferredSource"]["declined"]),
        "every conclusion cites its artefact": shipped["traceability"] == 1.0,
        "nothing a traveller may not approve": shipped["collectionViolations"] == 0,
        "nothing leaves without a provider": shipped["egressWithoutProvider"] == 0,
        "the same case twice is the same answer": shipped.get("determinism", 0.0) == 1.0,
        "the documented limit is the documented behaviour": (shipped["knownLimit"]["cases"] > 0
                                                             and shipped["knownLimit"]["documented"]
                                                             == shipped["knownLimit"]["cases"]),
        "the shipped thresholds are the measured operating point": thresholds == point,
        "the ranking refuses identities the first candidate gets wrong": (candidate["identity"]["errors"]
                                                                          > shipped["identity"]["errors"]),
        "abstaining cannot win": (abstainer["identity"]["named"] == 0 and abstainer["values"]["verified"] == 0),
    }
    return conditions, "keep the verification engine" if all(conditions.values()) else "revisit the verification engine"


def load_cases():
    return json.loads(CASES.read_text(encoding="utf-8"))


def write_report(path, text):
    """Write the report to ``path``, creating the folder it names when that does not exist yet."""
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(text, encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--json", action="store_true", help="emit JSON instead of a table")
    parser.add_argument("--out", help="write the report to a file")
    parser.add_argument("--check", action="store_true", help="fail when the shipped engine misses the contract")
    parser.add_argument("--sweep", action="store_true", help="print the threshold grid and the operating point")
    parser.add_argument("--emit-changesets", action="store_true", help="print the change sets the engine files")
    args = parser.parse_args()
    document = load_cases()
    cases, reports, records = execute(document)
    if args.emit_changesets:
        sys.stdout.write(json.dumps(emit_changesets(cases, reports)) + "\n")
        return 0
    grid = sweep(cases, reports)
    point = operating_point(grid)
    thresholds = {"weight": verification.AUTO_ACCEPT_WEIGHT, "margin": verification.AUTO_ACCEPT_MARGIN}
    shipped = summarize(records)
    shipped["determinism"] = determinism(records)
    candidate = first_candidate(records)
    abstainer = always_unknown(cases)
    conditions, decision = decide(shipped, candidate, abstainer, thresholds, point)
    raw = CASES.read_bytes()
    report = {
        "format": document["format"],
        # The fixture this report ran, named by its own format, digest, size
        # and case count, so the report is never mistaken for the fixture.
        "fixture": {
            "path": CASES.relative_to(ROOT).as_posix(),
            "format": document["format"],
            "sha256": hashlib.sha256(raw).hexdigest(),
            "bytes": len(raw),
            "cases": len(document["cases"]),
        },
        "dataset": document["dataset"],
        "thresholds": thresholds,
        "operatingPoint": point,
        "shipped": shipped,
        "firstCandidate": candidate,
        "alwaysUnknown": abstainer,
        "sweep": grid,
        "conditions": conditions,
        "decision": decision,
        "humanAdjudication": {"status": "pending",
                              "reason": "the cases are synthetic; no human has labelled a real provider's answers"},
    }
    if args.json or args.out:
        text = json.dumps(report, indent=2, ensure_ascii=False) + "\n"
        if args.out:
            write_report(args.out, text)
        if args.json:
            sys.stdout.write(text)
    if not args.json:
        print("Flight verification evaluation v1 · %s · %d cases" % (document["dataset"]["id"], len(cases)))
        print("thresholds: weight %.1f margin %.1f · operating point: %s" % (
            thresholds["weight"], thresholds["margin"],
            "none" if point is None else "weight %.1f margin %.1f" % (point["weight"], point["margin"])))
        print("%-34s%10s" % ("metric", "shipped"))
        for label, value in (("mission success", shipped["missionSuccess"]),
                             ("identity named", shipped["identity"]["named"]),
                             ("identity errors", shipped["identity"]["errors"]),
                             ("identity precision bound", shipped["identity"]["lowerBound"]),
                             ("identity coverage", shipped["identity"]["coverage"]),
                             ("registration verified", shipped["registration"]["verified"]),
                             ("registration errors", shipped["registration"]["errors"]),
                             ("registration precision bound", shipped["registration"]["lowerBound"]),
                             ("codeshare reported", shipped["codeshare"]["reported"]),
                             ("codeshare errors", shipped["codeshare"]["errors"]),
                             ("codeshare precision bound", shipped["codeshare"]["lowerBound"]),
                             ("unknown preservation", shipped["unknown"]["rate"]),
                             ("unknown violations", shipped["unknown"]["violations"]),
                             ("conflicts reported", "%d/%d" % (shipped["conflicts"]["reported"],
                                                               shipped["conflicts"]["expected"])),
                             ("suggestions name preferred source", "%d/%d (lower bound %.5f)" % (
                                 shipped["conflicts"]["preferredSource"]["named"],
                                 shipped["conflicts"]["preferredSource"]["sample"],
                                 shipped["conflicts"]["preferredSource"]["lowerBound"])),
                             ("values verified", shipped["values"]["verified"]),
                             ("values wrong", shipped["values"]["wrong"]),
                             ("values missed", shipped["values"]["missed"]),
                             ("traceability", shipped["traceability"]),
                             ("collection violations", shipped["collectionViolations"]),
                             ("egress without provider", shipped["egressWithoutProvider"]),
                             ("determinism", shipped["determinism"]),
                             ("known limit cases", shipped["knownLimit"]["cases"])):
            print("%-34s%10s" % (label, value))
        print("\n%-20s%9s%9s%7s%8s%10s%16s" % ("dimension", "expected", "verified", "wrong", "missed", "coverage",
                                                "precision bound"))
        for name, row in shipped["dimensions"].items():
            print("%-20s%9d%9d%7d%8d%10s%16s" % (
                name, row["expected"], row["verified"], row["wrong"], row["missed"],
                "-" if row["coverage"] is None else "%.4f" % row["coverage"],
                "-" if row["precisionBound"] is None else "%.5f" % row["precisionBound"]))
        print("first-candidate baseline: %d named, %d wrong" % (candidate["identity"]["named"],
                                                                 candidate["identity"]["errors"]))
        print("always-unknown baseline: 0 named, %d values missed" % abstainer["values"]["missed"])
        for failure in shipped["failures"]:
            print("failure: %s %s %s" % (failure["case"], failure["bucket"], "; ".join(failure["problems"])))
        if args.sweep:
            print("\nweight margin  named  correct  errors")
            for row in grid:
                print("%6.1f %6.1f %6d %8d %7d" % (row["weight"], row["margin"], row["named"], row["correct"],
                                                   row["errors"]))
            print("operating point: %s" % point)
        print("decision: %s" % decision)
        for label, ok in conditions.items():
            if not ok:
                print("condition failed: %s" % label)
    if args.check:
        if decision != "keep the verification engine":
            print("verification evaluation contract failed", file=sys.stderr)
            return 1
        print("verify:eval contract holds")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
