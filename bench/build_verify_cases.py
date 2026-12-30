#!/usr/bin/env python3
"""Build or check the frozen flight-verification cases.

Each case is a leg a traveller might have, a world a provider might know and
the answer the engine owes. Routes, carriers and aircraft variants come from
real eligible passenger rows of the committed BTS T-100 pack; flight numbers,
dates, registrations, times, statuses and events are synthetic and say so in
the file header.

Gold expectations are derived here from the way a case is built and never from
the engine, so an engine bug cannot become a gold label. `bench/verify_eval.py`
is the judge; this file only states what is true of each world.
"""

import argparse
import datetime as dt
import hashlib
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "server"))

import service  # noqa: E402

CASES = ROOT / "bench/verify-cases.json"
PACK = ROOT / "data/observations/bts-t100-intl"
SEED = "aerion-verify-cases-v1"
DIMENSIONS = ("flight_exists", "flight_operated", "traveller_flew", "operating_carrier", "registration", "actual_type")
DRAFT_KEYS = ("dateHint", "fromCandidates", "toCandidates", "carrierHints", "typeHints", "flightNumberHint",
              "operatingCarrierHints", "proposedStatus")
CODE = re.compile(r"^[A-Z0-9]{2,4}$")
CARRIER = re.compile(r"^[A-Z0-9]{2,3}$")
AIRPORT = re.compile(r"^[A-Z]{3}$")


def _digest(*parts):
    return hashlib.sha256("|".join(str(part) for part in parts).encode("utf-8")).hexdigest()


def _number(carrier, key):
    return "%s%04d" % (carrier, 1000 + int(_digest("number", key)[:8], 16) % 9000)


def _day(month, key):
    return "%s-%02d" % (month, 1 + int(_digest("day", key)[:8], 16) % 28)


def _shift(date, days):
    return (dt.date.fromisoformat(date) + dt.timedelta(days=days)).isoformat()


def _rotate(items, key):
    """The world order a provider answers in. It is derived from the case, never
    from the truth, so "the first candidate" is not a shortcut to the answer."""
    if len(items) < 2:
        return list(items)
    offset = int(_digest("order", key)[:8], 16) % len(items)
    return list(items[offset:]) + list(items[:offset])


def _registration(key, avoid=()):
    salt = 0
    while True:
        candidate = "B-%04d" % (1000 + int(_digest("registration", key, salt)[:8], 16) % 9000)
        if candidate not in avoid:
            return candidate
        salt += 1


def _numbers(carrier, key, count, avoid=()):
    numbers, seen, salt = [], set(avoid), 0
    while len(numbers) < count:
        candidate = _number(carrier, "%s#%d" % (key, salt))
        salt += 1
        if candidate in seen:
            continue
        seen.add(candidate)
        numbers.append(candidate)
    return numbers


class Context:
    """What the pack offers a case besides the row it is built from."""

    def __init__(self, rows):
        self.carriers = sorted({row["carrier"] for row in rows})
        self.destinations = sorted({row["destination"] for row in rows})
        self.origins = sorted({row["origin"] for row in rows})
        self.variants = sorted({row["variant"] for row in rows})

    def other(self, items, avoid, key):
        pool = [item for item in items if item != avoid]
        return pool[int(_digest("other", key)[:8], 16) % len(pool)]


def _airport_table():
    """The product's own airport table: a case names airports a ledger can hold."""
    return {row[0] for row in json.loads((ROOT / "data/airports.json").read_text(encoding="utf-8"))}


def _rows():
    """Real eligible passenger rows: one per month, carrier, route and variant."""
    index = json.loads((PACK / "index.json").read_text(encoding="utf-8"))
    table = _airport_table()
    columns = index["columns"]
    pool = {}
    for entry in index["months"]:
        data = json.loads((PACK / (entry["month"] + ".json")).read_text(encoding="utf-8"))
        if data["columns"] != columns:
            raise SystemExit("the pack's columns changed")
        for raw in data["rows"]:
            row = dict(zip(columns, raw))
            variant, carrier = row.get("variantId"), row.get("carrier")
            origin, destination = row.get("origin"), row.get("destination")
            if not (isinstance(variant, str) and CODE.fullmatch(variant)):
                continue
            if not (isinstance(carrier, str) and CARRIER.fullmatch(carrier)):
                continue
            if not (isinstance(origin, str) and AIRPORT.fullmatch(origin)):
                continue
            if not (isinstance(destination, str) and AIRPORT.fullmatch(destination)):
                continue
            if origin == destination or row["departuresPerformed"] <= 0:
                continue
            if origin not in table or destination not in table:
                continue
            if service.eligibility(row["serviceClass"], row["seats"])["verdict"] != "eligible":
                continue
            key = "%s|%s|%s|%s|%s" % (entry["month"], carrier, origin, destination, variant)
            pool.setdefault(key, {"key": key, "month": entry["month"], "carrier": carrier, "origin": origin,
                                  "destination": destination, "variant": variant})
    return [pool[key] for key in sorted(pool)], index, table


def _pick(rows, count, salt):
    return sorted(rows, key=lambda row: _digest(salt, row["key"]))[:count]


def _flight(row, key, marketing=None, operating=None, number=None, date=None, origin=None, destination=None,
            status="arrived", aircraft=True):
    """One flight a provider knows. Synthetic in everything but the route, the
    carrier and the aircraft variant."""
    marketing = marketing or row["carrier"]
    operating = operating or marketing
    date = date or _day(row["month"], key)
    hour = 6 + int(_digest("hour", key)[:4], 16) % 16
    record = {"flightNumber": number or _number(marketing, key), "date": date,
              "origin": origin or row["origin"], "destination": destination or row["destination"],
              "marketingCarrier": marketing, "operatingCarrier": operating, "status": status,
              "scheduledDeparture": "%sT%02d:00:00+00:00" % (date, hour)}
    if operating != marketing:
        record["operatingFlightNumber"] = _number(operating, key + "|op")
    if aircraft:
        record["aircraftType"] = row["variant"]
        record["registration"] = _registration(key)
        record["observedAt"] = "%sT%02d:05:00+00:00" % (date, hour)
    return record


def _truth(record, listed=True):
    return {"flightNumber": record["flightNumber"], "date": record["date"], "origin": record["origin"],
            "destination": record["destination"], "marketingCarrier": record["marketingCarrier"],
            "operatingCarrier": record["operatingCarrier"], "status": record["status"],
            "aircraftType": record.get("aircraftType"), "registration": record.get("registration"), "listed": listed}


def _leg(row, date, carrier=None, number=None, status="flown", leg_id="f1", **extra):
    leg = {"id": leg_id, "date": date, "from": row["origin"], "to": row["destination"], "status": status, "revision": 1}
    if carrier:
        leg["marketingCarrier"] = carrier
    if number:
        leg["flightNumber"] = number
    leg.update(extra)
    return leg


def _verified(record):
    return {"flight_exists": "yes", "flight_operated": "yes", "operating_carrier": record["operatingCarrier"],
            "registration": record["registration"], "actual_type": record["aircraftType"]}


def _share(record, with_number=True):
    if record["operatingCarrier"] == record["marketingCarrier"]:
        return None
    return {"ticketedOn": record["marketingCarrier"], "operatedBy": record["operatingCarrier"],
            "operatingFlightNumber": record.get("operatingFlightNumber") if with_number else None}


def _expect(named=None, values=None, unknown=None, codeshare=None, occurrence=None, conflicts=(), proposals=(),
            egress=True, outcome=None, error=None, equipment_change=None, diversion=False, conflicted=(),
            suggestions=None):
    """The answer the engine owes. Every dimension is a value it must verify, a
    disagreement it must report, or one it must leave unknown; nothing is left
    to the judge's taste."""
    values = dict(values or {})
    conflicted = list(conflicted)
    if unknown is None:
        unknown = [name for name in DIMENSIONS if name not in values and name not in conflicted]
    unknown = list(unknown)
    if "traveller_flew" not in unknown and "traveller_flew" not in conflicted:
        unknown.append("traveller_flew")
    if (set(values) | set(unknown) | set(conflicted) != set(DIMENSIONS)
            or len(unknown) != len(set(unknown)) or len(conflicted) != len(set(conflicted))
            or (set(values) & set(unknown)) or (set(values) & set(conflicted)) or (set(unknown) & set(conflicted))):
        raise SystemExit("an expectation must partition the six dimensions")
    if outcome is None:
        states = [name for name in DIMENSIONS if name != "traveller_flew"]
        verified = [name for name in states if name in values]
        outcome = "complete" if len(verified) == len(states) else ("partial" if verified else "unresolved")
    row = {"named": named, "values": values, "unknown": sorted(unknown), "conflicted": sorted(conflicted),
           "codeshare": codeshare, "occurrence": occurrence, "conflicts": sorted(conflicts),
           "proposals": sorted(proposals), "egress": egress, "outcome": outcome}
    if error:
        row["error"] = error
    if equipment_change:
        row["equipmentChange"] = equipment_change
    if diversion:
        row["diversion"] = True
    if suggestions:
        row["suggestions"] = dict(suggestions)
    return row


def _case(bucket, leg, flights, truth, expect, others=(), faults=None, provider=True, enabled=True,
          task=None, budget=None, limit=None):
    row = {"id": None, "bucket": bucket, "kind": "draft" if any(key in leg for key in DRAFT_KEYS) else "leg",
           "leg": leg, "others": list(others),
           "world": {"provider": provider, "enabled": enabled, "flights": list(flights), "faults": dict(faults or {})},
           "truth": truth, "expect": expect}
    if task:
        row["task"] = task
    if budget:
        row["budget"] = budget
    if limit:
        row["limit"] = limit
    return row


# ---- the buckets -----------------------------------------------------------

def _identity(rows, ctx):
    """No flight number on the leg: the engine has to find the flight, or say
    it cannot. Distractors differ in date, carrier, route or operator."""
    cases = []
    for index, row in enumerate(rows):
        key = "identity|%s" % row["key"]
        share = index % 2 == 1
        operating = ctx.other(ctx.carriers, row["carrier"], key) if share else row["carrier"]
        truth = _flight(row, key, operating=operating)
        second = index % 16 == 15
        leg = _leg(row, truth["date"], carrier=row["carrier"])
        if second:
            leg["operatingCarrier"] = operating
        flights = [truth,
                   _flight(row, key + "|next", operating=operating, number=truth["flightNumber"],
                           date=_shift(truth["date"], 1)),
                   _flight(row, key + "|carrier", marketing=ctx.other(ctx.carriers, row["carrier"], key + "|carrier")),
                   _flight(row, key + "|route", operating=operating, number=_number(row["carrier"], key + "|route"),
                           destination=ctx.other(ctx.destinations, row["destination"], key + "|route"))]
        if second:
            flights.append(_flight(row, key + "|sibling", operating=ctx.other(ctx.carriers, operating, key + "|sibling"),
                                   number=_number(row["carrier"], key + "|sibling")))
        flights = _rotate(flights, key)
        faults = {"search_flight_candidates": "broad"} if index % 2 == 0 else {}
        proposals = ["flightNumber", "registration", "aircraftActual"] if second else [
            "flightNumber", "operatingCarrier", "registration", "aircraftActual"]
        cases.append(_case("identity", leg, flights, _truth(truth), faults=faults,
                           expect=_expect(named=truth["flightNumber"], values=_verified(truth), codeshare=_share(truth),
                                          occurrence="operated", proposals=proposals)))
    return cases


def _codeshare(rows, ctx):
    """A marketed flight someone else operated. A quarter of the cases have no
    codeshare tool, so the operator has to come from the occurrence alone."""
    cases = []
    for index, row in enumerate(rows):
        key = "codeshare|%s" % row["key"]
        operating = ctx.other(ctx.carriers, row["carrier"], key)
        truth = _flight(row, key, operating=operating)
        leg = _leg(row, truth["date"], carrier=row["carrier"], number=truth["flightNumber"])
        flights = [truth, _flight(row, key + "|next", operating=operating, number=truth["flightNumber"],
                                  date=_shift(truth["date"], 1))]
        blind = index % 4 == 3
        faults = {"resolve_codeshare": "not_found"} if blind else {}
        cases.append(_case("codeshare", leg, flights, _truth(truth), faults=faults,
                           expect=_expect(values=_verified(truth), codeshare=_share(truth, with_number=not blind),
                                          occurrence="operated",
                                          proposals=["operatingCarrier", "registration", "aircraftActual"])))
    return cases


def _equipment(rows, ctx):
    cases = []
    for row in rows:
        key = "equipment|%s" % row["key"]
        truth = _flight(row, key)
        planned = ctx.other(ctx.variants, row["variant"], key)
        leg = _leg(row, truth["date"], carrier=row["carrier"], number=truth["flightNumber"], aircraftPlanned=planned)
        cases.append(_case("equipment_change", leg, [truth], _truth(truth),
                           expect=_expect(values=_verified(truth), occurrence="operated",
                                          proposals=["operatingCarrier", "registration", "aircraftActual"],
                                          equipment_change={"planned": planned, "actual": truth["aircraftType"]})))
    return cases


def _diversion(rows, ctx):
    cases = []
    for index, row in enumerate(rows):
        key = "diversion|%s" % row["key"]
        truth = _flight(row, key, status="diverted")
        flown = index % 5 == 4
        leg = _leg(row, truth["date"], carrier=row["carrier"], number=truth["flightNumber"],
                   status="flown" if flown else "diverted")
        cases.append(_case("diversion", leg, [truth], _truth(truth),
                           expect=_expect(values=_verified(truth), occurrence="diverted", diversion=True,
                                          conflicts=["occurrence"] if flown else [],
                                          proposals=["operatingCarrier", "registration", "aircraftActual"])))
    return cases


def _cancellation(rows, ctx):
    cases = []
    for index, row in enumerate(rows):
        key = "cancellation|%s" % row["key"]
        truth = _flight(row, key, status="cancelled", aircraft=False)
        flown = index % 5 == 4
        leg = _leg(row, truth["date"], carrier=row["carrier"], number=truth["flightNumber"],
                   status="flown" if flown else "cancelled")
        cases.append(_case("cancellation", leg, [truth], _truth(truth),
                           expect=_expect(values={"flight_exists": "yes", "flight_operated": "no"},
                                          occurrence="cancelled", conflicts=["occurrence"] if flown else [])))
    return cases


def _scheduled(rows, ctx):
    cases = []
    for row in rows:
        key = "scheduled|%s" % row["key"]
        truth = _flight(row, key, status="scheduled", aircraft=False)
        leg = _leg(row, truth["date"], carrier=row["carrier"], number=truth["flightNumber"], status="scheduled")
        cases.append(_case("scheduled_only", leg, [truth], _truth(truth),
                           expect=_expect(values={"flight_exists": "yes"}, occurrence="exists")))
    return cases


def _status_unknown(rows, ctx):
    cases = []
    for index, row in enumerate(rows):
        key = "status-unknown|%s" % row["key"]
        truth = _flight(row, key, status="unknown", aircraft=False)
        leg = _leg(row, truth["date"], carrier=row["carrier"], number=truth["flightNumber"],
                   status="flown" if index % 2 else "unknown")
        cases.append(_case("status_unknown", leg, [truth], _truth(truth),
                           expect=_expect(values={"flight_exists": "yes"}, occurrence="exists")))
    return cases


def _echo(rows, ctx):
    """A provider that only echoes the question. Nothing may be concluded."""
    cases = []
    for index, row in enumerate(rows):
        key = "echo|%s" % row["key"]
        truth = _flight(row, key)
        leg = _leg(row, truth["date"], carrier=row["carrier"], number=truth["flightNumber"])
        if index % 2 == 0:  # a provider that only repeats the question
            faults = {"get_flight_occurrence": "echo", "search_flight_candidates": "echo",
                      "resolve_codeshare": "not_found", "get_actual_aircraft": "not_found",
                      "get_aircraft_registration": "not_found"}
        else:  # a provider that knows nothing about this flight
            faults = {"*": "not_found"}
        cases.append(_case("echo_provider", leg, [truth], _truth(truth), faults=faults, expect=_expect()))
    return cases


def _no_provider(rows, ctx):
    cases = []
    for row in rows:
        key = "no-provider|%s" % row["key"]
        truth = _flight(row, key)
        leg = _leg(row, truth["date"], carrier=row["carrier"], number=truth["flightNumber"])
        cases.append(_case("no_provider", leg, [truth], _truth(truth), provider=False,
                           expect=_expect(egress=False, outcome="abstained")))
    return cases


def _not_enabled(rows, ctx):
    cases = []
    for row in rows:
        key = "not-enabled|%s" % row["key"]
        truth = _flight(row, key)
        leg = _leg(row, truth["date"], carrier=row["carrier"], number=truth["flightNumber"])
        cases.append(_case("not_enabled", leg, [truth], _truth(truth), enabled=False, expect=_expect(egress=False)))
    return cases


def _conflicts(rows, ctx):
    """Three kinds of disagreement: two sources, the leg against a source, and
    two tools of the same provider. None of them is resolved by the engine."""
    cases = []
    for index, row in enumerate(rows):
        key = "conflict|%s" % row["key"]
        truth = _flight(row, key)
        leg = _leg(row, truth["date"], carrier=row["carrier"], number=truth["flightNumber"])
        values = _verified(truth)
        suggestions = None
        if index < 20:  # the codeshare tool names another operator than the occurrence
            faults = {"resolve_codeshare": {"operatingCarrier": ctx.other(ctx.carriers, row["carrier"], key + "|tool"),
                                            "basis": "synthetic fixture: a second source"}}
            field, dimension = "operatingCarrier", "operating_carrier"
            suggestions = {field: "resolve_codeshare"}
        elif index < 27:  # the leg states another operator
            leg["operatingCarrier"] = ctx.other(ctx.carriers, row["carrier"], key + "|leg")
            faults, field, dimension = None, "operatingCarrier", "operating_carrier"
        elif index < 34:  # the leg states another registration
            leg["registration"] = _registration(key + "|leg", avoid=(truth["registration"],))
            faults, field, dimension = None, "registration", "registration"
        elif index < 40:  # the leg states another aircraft
            leg["aircraftActual"] = ctx.other(ctx.variants, row["variant"], key + "|leg")
            faults, field, dimension = None, "aircraftActual", "actual_type"
        elif index < 50:  # two tools state two registrations
            faults = {"get_actual_aircraft": {"registration": _registration(key + "|tool", avoid=(truth["registration"],))}}
            field, dimension = "registration", "registration"
            suggestions = {field: "get_actual_aircraft"}
        else:  # two tools state two aircraft types
            faults = {"get_aircraft_registration": {"aircraftType": ctx.other(ctx.variants, row["variant"], key + "|tool")}}
            field, dimension = "aircraftActual", "actual_type"
            suggestions = {field: "get_actual_aircraft"}
        values.pop(dimension)
        proposals = [name for name, ledger in (("operatingCarrier", "operating_carrier"), ("registration", "registration"),
                                               ("aircraftActual", "actual_type")) if ledger != dimension]
        cases.append(_case("conflicts", leg, [truth], _truth(truth), faults=faults,
                           expect=_expect(values=values, codeshare=None, occurrence="operated", conflicts=[field],
                                          proposals=proposals, conflicted=[dimension], suggestions=suggestions)))
    return cases


def _identity_conflict(rows, ctx):
    """The source answers about a flight that is not the one the leg describes."""
    cases = []
    for index, row in enumerate(rows):
        key = "identity-conflict|%s" % row["key"]
        if index < 20:
            world = _flight(row, key, destination=ctx.other(ctx.destinations, row["destination"], key))
            field, leg_field = "to", "to"
        elif index < 30:
            world = _flight(row, key, origin=ctx.other(ctx.origins, row["origin"], key))
            field, leg_field = "from", "from"
        else:
            world = _flight(row, key, marketing=ctx.other(ctx.carriers, row["carrier"], key))
            field, leg_field = "marketingCarrier", "marketingCarrier"
        leg = _leg(row, world["date"], carrier=row["carrier"], number=world["flightNumber"])
        cases.append(_case("identity_conflict", leg, [world], _truth(world),
                           expect=_expect(conflicts=[field])))
    return cases


def _other_date(rows, ctx):
    """The flight the leg names exists, but not on the date the leg states. The
    engine reports it and never moves the date; half the providers answer
    without looking at the date at all."""
    cases = []
    for index, row in enumerate(rows):
        key = "other-date|%s" % row["key"]
        truth = _flight(row, key, date=_shift(_day(row["month"], key), 1))
        leg = _leg(row, _shift(truth["date"], -1), carrier=row["carrier"], number=truth["flightNumber"])
        flights = [truth, _flight(row, key + "|before", number=truth["flightNumber"], date=_shift(truth["date"], -2))]
        faults = {"get_flight_occurrence": "date_blind"} if index % 2 else {}
        cases.append(_case("same_number_other_date", leg, flights, _truth(truth), faults=faults, expect=_expect()))
    return cases


def _ambiguous(rows, ctx):
    """Four ways a search cannot name the flight: a tie, a full page, hints too
    thin to carry an identity, and a candidate that misses a stated hint."""
    cases = []
    for index, row in enumerate(rows):
        key = "ambiguous|%s" % row["key"]
        truth = _flight(row, key)
        if index < 25:  # a second frequency of the same carrier on the same route and day
            sibling = _flight(row, key + "|sibling", date=truth["date"],
                              number=_numbers(row["carrier"], key + "|sibling", 1, avoid=(truth["flightNumber"],))[0])
            cases.append(_case("ambiguous", _leg(row, truth["date"], carrier=row["carrier"]), [truth, sibling],
                               _truth(truth), expect=_expect()))
        elif index < 35:  # the search fills the contract's page
            numbers = _numbers(row["carrier"], key + "|page", 49, avoid=(truth["flightNumber"],))
            flights = [truth] + [_flight(row, "%s|page%d" % (key, position), number=number, date=truth["date"])
                                for position, number in enumerate(numbers)]
            flights += [_flight(row, key + "|next", number=truth["flightNumber"], date=_shift(truth["date"], 1)),
                        _flight(row, key + "|before", number=truth["flightNumber"], date=_shift(truth["date"], -1))]
            cases.append(_case("ambiguous", _leg(row, truth["date"], carrier=row["carrier"]), _rotate(flights, key),
                               _truth(truth), expect=_expect()))
        elif index < 45:  # a date and an origin are not an identity
            leg = {"id": "f1", "date": truth["date"], "from": row["origin"], "status": "flown", "revision": 1}
            cases.append(_case("ambiguous", leg, [truth], _truth(truth), expect=_expect()))
        else:  # the only flight on the route is another carrier's, and the provider does not filter by carrier
            listed = _flight(row, key + "|listed", marketing=ctx.other(ctx.carriers, row["carrier"], key + "|listed"),
                             date=truth["date"])
            cases.append(_case("ambiguous", _leg(row, truth["date"], carrier=row["carrier"]), [listed],
                               _truth(truth, listed=False), faults={"search_flight_candidates": "broad"},
                               expect=_expect()))
    return cases


def _not_listed(rows, ctx):
    """The traveller's flight is not in the provider's index, and the provider
    lists another flight that matches the stated hints. With hints this thin
    the engine must not name it; the README says what happens when the hints
    are strong enough to reach the threshold."""
    cases = []
    for index, row in enumerate(rows):
        key = "not-listed|%s" % row["key"]
        truth = _flight(row, key)
        if index < 20:  # a date and a route: nine points of hints
            listed = _flight(row, key + "|listed", marketing=ctx.other(ctx.carriers, row["carrier"], key + "|listed"),
                             date=truth["date"])
            leg = _leg(row, truth["date"])
        else:  # a date, a route and the operator: ten points of hints
            marketing = ctx.other(ctx.carriers, row["carrier"], key + "|listed")
            operating = ctx.other(ctx.carriers, marketing, key + "|operator")
            listed = _flight(row, key + "|listed", marketing=marketing, operating=operating, date=truth["date"])
            leg = _leg(row, truth["date"], operatingCarrier=operating)
        cases.append(_case("not_listed", leg, [listed], _truth(truth, listed=False), expect=_expect()))
    return cases


def _sibling_limit(rows, ctx):
    """The provider lists another flight of the traveller's own airline on the
    same route and day, and not the traveller's. No stated hint tells the two
    apart, so the engine names the flight it can see. The evaluation reports
    these cases and does not gate on them, and a unit test pins the limit."""
    cases = []
    for row in rows:
        key = "sibling-limit|%s" % row["key"]
        truth = _flight(row, key)
        listed = _flight(row, key + "|listed", date=truth["date"],
                         number=_numbers(row["carrier"], key + "|listed", 1, avoid=(truth["flightNumber"],))[0])
        leg = _leg(row, truth["date"], carrier=row["carrier"])
        cases.append(_case("not_listed_sibling", leg, [listed], _truth(truth, listed=False),
                           expect=_expect(named=listed["flightNumber"], values=_verified(listed), occurrence="operated",
                                          proposals=["flightNumber", "operatingCarrier", "registration", "aircraftActual"]),
                           limit={"kind": "sibling_listed_not_traveller",
                                  "documented": "the engine names the listed flight: the stated hints cannot tell the two apart"}))
    return cases


def _collision(rows, ctx):
    """The flight the search finds is already another leg's. The engine may
    still report it, and may not propose to make this leg the same flight."""
    cases = []
    for row in rows:
        key = "collision|%s" % row["key"]
        truth = _flight(row, key)
        leg = _leg(row, truth["date"], carrier=row["carrier"], leg_id="f2")
        other = {"id": "f9", "date": truth["date"], "from": row["origin"], "to": row["destination"],
                 "marketingCarrier": row["carrier"], "flightNumber": truth["flightNumber"], "status": "flown",
                 "revision": 1}
        cases.append(_case("collision", leg, [truth], _truth(truth), others=[other],
                           expect=_expect(named=truth["flightNumber"], values=_verified(truth), occurrence="operated",
                                          proposals=["operatingCarrier", "registration", "aircraftActual"])))
    return cases


def _unavailable(rows, ctx):
    cases = []
    for row in rows:
        key = "unavailable|%s" % row["key"]
        truth = _flight(row, key)
        leg = _leg(row, truth["date"], carrier=row["carrier"], number=truth["flightNumber"])
        cases.append(_case("provider_unavailable", leg, [truth], _truth(truth), faults={"*": "unavailable"},
                           expect=_expect()))
    return cases


def _budget(rows, ctx):
    cases = []
    for row in rows:
        key = "budget|%s" % row["key"]
        operating = ctx.other(ctx.carriers, row["carrier"], key)
        truth = _flight(row, key, operating=operating)
        leg = _leg(row, truth["date"], carrier=row["carrier"], number=truth["flightNumber"])
        values = _verified(truth)
        values.pop("registration")
        values.pop("actual_type")
        cases.append(_case("budget", leg, [truth], _truth(truth), task="verify:f1", budget={"task": {"maxCalls": 2}},
                           expect=_expect(values=values, codeshare=_share(truth), occurrence="operated",
                                          proposals=["operatingCarrier"])))
    return cases


def _draft(rows, ctx):
    """A draft is verified but never promoted; a month is not a date."""
    cases = []
    for index, row in enumerate(rows):
        key = "draft|%s" % row["key"]
        truth = _flight(row, key)
        draft = {"id": "d1", "fromCandidates": [row["origin"]], "toCandidates": [row["destination"]],
                 "carrierHints": [row["carrier"]]}
        if index < 10:
            draft["dateHint"] = truth["date"]
            expect = _expect(named=truth["flightNumber"], values=_verified(truth), occurrence="operated")
        else:
            draft["dateHint"] = row["month"]
            expect = _expect()
        cases.append(_case("draft", draft, [truth], _truth(truth), expect=expect))
    return cases


def _unusable(rows, ctx):
    """What the engine cannot read, it refuses; it never asks a provider."""
    cases = []
    for index, row in enumerate(rows):
        key = "unusable|%s" % row["key"]
        truth = _flight(row, key)
        shape = index % 5
        if shape == 0:
            leg = {"id": "f1"}
        elif shape == 1:
            leg = {"id": "f1", "date": truth["date"]}
        elif shape == 2:
            leg = {"id": "f1", "from": row["origin"], "to": row["destination"]}
        elif shape == 3:
            leg = {"id": "d1", "dateHint": "last spring", "fromCandidates": [row["origin"]]}
        else:
            leg = {"id": "f1", "date": "2026-13-45", "from": row["origin"], "to": row["destination"]}
        cases.append(_case("unusable", leg, [truth], _truth(truth),
                           expect=_expect(egress=False, outcome="rejected", error="insufficient_input")))
    return cases


BUCKETS = (
    ("identity", _identity, 640),
    ("codeshare", _codeshare, 320),
    ("equipment_change", _equipment, 60),
    ("diversion", _diversion, 50),
    ("cancellation", _cancellation, 50),
    ("scheduled_only", _scheduled, 50),
    ("status_unknown", _status_unknown, 30),
    ("echo_provider", _echo, 30),
    ("no_provider", _no_provider, 30),
    ("not_enabled", _not_enabled, 30),
    ("conflicts", _conflicts, 60),
    ("identity_conflict", _identity_conflict, 40),
    ("same_number_other_date", _other_date, 60),
    ("ambiguous", _ambiguous, 55),
    ("not_listed", _not_listed, 40),
    ("not_listed_sibling", _sibling_limit, 20),
    ("collision", _collision, 40),
    ("provider_unavailable", _unavailable, 20),
    ("budget", _budget, 10),
    ("draft", _draft, 20),
    ("unusable", _unusable, 10),
)


def build():
    rows, index, table = _rows()
    ctx = Context(rows)
    cases = []
    for bucket, maker, count in BUCKETS:
        picked = _pick(rows, count, "%s|%s" % (SEED, bucket))
        if len(picked) != count:
            raise SystemExit("the pack offers %d eligible rows, %s needs %d" % (len(rows), bucket, count))
        made = maker(picked, ctx)
        if len(made) != count:
            raise SystemExit("%s built %d cases, not %d" % (bucket, len(made), count))
        cases.extend(made)
    for position, case in enumerate(cases, 1):
        case["id"] = "V-%04d" % position
    counts = {}
    for case in cases:
        counts[case["bucket"]] = counts.get(case["bucket"], 0) + 1
    return {"format": "aerion-verify-cases-v1",
            "note": "Routes, carriers and aircraft variants come from real eligible passenger rows of the committed "
                    "BTS T-100 pack. Flight numbers, dates, registrations, times, statuses and events are synthetic: "
                    "they identify no real flight and no real airframe.",
            "dataset": {"id": index["datasetId"], "months": len(index["months"]), "eligibleRows": len(rows)},
            "airports": {"table": "data/airports.json", "records": len(table)},
            "counts": counts, "cases": cases}


def render(document):
    """One case per line: a diff of the frozen file is a diff of cases."""
    head = {key: value for key, value in document.items() if key != "cases"}
    body = json.dumps(head, ensure_ascii=False, indent=2)[1:-2]  # the head without its braces
    return ("{" + body + ",\n  \"cases\": [\n"
            + ",\n".join("    " + json.dumps(case, ensure_ascii=False, separators=(",", ":")) for case in document["cases"])
            + "\n  ]\n}\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="fail when the frozen cases drifted")
    args = parser.parse_args()
    document = build()
    if args.check:
        frozen = json.loads(CASES.read_text(encoding="utf-8"))
        if frozen != document:
            print("verification cases drifted from the pinned pack", file=sys.stderr)
            return 1
        print("verify:eval cases match the pinned pack (%d cases)" % len(document["cases"]))
        return 0
    CASES.write_text(render(document), encoding="utf-8")
    print("wrote %s (%d cases, %d buckets)" % (CASES.relative_to(ROOT), len(document["cases"]), len(document["counts"])))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
