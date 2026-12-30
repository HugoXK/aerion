"""Deterministic experience-goal planner over the pinned observation pack.

Author: HugoXK. Python standard library only.

The planner searches the observed route graph (BTS T-100 international segments)
for an experience goal, applies hard constraints first, combines segments,
calculates cost only from revalidated offers, and returns the Pareto front rather
than one "best" itinerary. It never invents a schedule, a fare or a provider:
the observation pack is monthly historical evidence, and with no offer provider
configured every price stays unknown and no offer is shown.

Inputs:
  goal  - origin, optional destination, dateFrom/dateTo (or from memory holiday),
          budget/currency, maxConnections, minConnectionMinutes, cabin,
          preferredCarriers, avoidCarriers, flownCarriers, newCarrier, weights.
  memory - optional #76 personal memory items (permanent, non-trip only). The
           planner applies only explicitly parseable values; nothing is guessed.
  offers - optional revalidated offers from OfferGateway (source, retrievedAt,
           expiresAt, available). Candidates only receive a price from an offer
           whose `available` is True and whose expiry is after `now`.
"""
import csv
import datetime as dt
import functools
import hashlib
import json
import math
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PACK_DIR = ROOT / "data/observations/bts-t100-intl"
PACK_INDEX = PACK_DIR / "index.json"

# Same scheduled passenger classes as server/mission.py; cargo/charter rows are
# not passenger experiences.
SCHEDULED_CLASSES = frozenset({"A", "C", "E", "F", "K", "Z"})
AIRPORT = re.compile(r"^[A-Z0-9]{3}$")
CARRIER = re.compile(r"^[A-Z0-9]{2,3}$")
DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
CURRENCY = re.compile(r"^[A-Z]{3}$")
WEIGHT_KEYS = ("price", "connections", "observations", "newCarrier")
DEFAULT_WEIGHTS = {"price": 0.4, "connections": 0.2, "observations": 0.2, "newCarrier": 0.2}
ALLOWED_GOAL_KEYS = frozenset({
    "origin", "destination", "dateFrom", "dateTo", "budget", "currency",
    "maxConnections", "minConnectionMinutes", "cabin", "preferredCarriers",
    "avoidCarriers", "flownCarriers", "newCarrier", "weights", "limit", "discovery", "useMemory",
})
CABINS = ("F", "J", "W", "Y")
# Bound the search work of one planner call. A legitimate 0- or 1-connection
# goal over all 12 observed months stays well under this; an unreachable or
# adversarial goal stops fast with PlanError("search_limit") instead of
# exhausting every multi-segment path.
MAX_SEARCH_EXPANSIONS = 500_000

_PACK_CACHE = {}


class PlanError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


# ---------------------------------------------------------------- dates / numbers
def _parse_date(value, field):
    if not isinstance(value, str) or not DATE.match(value):
        raise PlanError("invalid_goal", "%s must be YYYY-MM-DD" % field)
    try:
        return dt.date.fromisoformat(value)
    except ValueError as error:
        raise PlanError("invalid_goal", "%s must be a valid date" % field) from error


def _month_bounds(month):
    start = dt.date.fromisoformat(month + "-01")
    if start.month == 12:
        end = dt.date(start.year + 1, 1, 1) - dt.timedelta(days=1)
    else:
        end = dt.date(start.year, start.month + 1, 1) - dt.timedelta(days=1)
    return start, end


def _as_number(value, field, minimum=0.0, maximum=None):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise PlanError("invalid_goal", "%s must be a number" % field)
    value = float(value)
    if not math.isfinite(value) or value < minimum or (maximum is not None and value > maximum):
        raise PlanError("invalid_goal", "%s is out of range" % field)
    if value.is_integer() and field not in ("budget",):
        return int(value)
    return value


def _as_int(value, field, minimum, maximum):
    if isinstance(value, bool) or not isinstance(value, int) or value < minimum or value > maximum:
        raise PlanError("invalid_goal", "%s must be an integer from %d to %d" % (field, minimum, maximum))
    return value


def _code_list(value, field, pattern):
    if value is None:
        return []
    if not isinstance(value, list) or any(not isinstance(item, str) for item in value):
        raise PlanError("invalid_goal", "%s must be a list of codes" % field)
    result = []
    for item in value:
        code = item.strip().upper()
        if not pattern.match(code):
            raise PlanError("invalid_goal", "%s contains an invalid code: %s" % (field, item))
        if code not in result:
            result.append(code)
    return result


# ---------------------------------------------------------------- memory (#76)
def preferences_from_memory(items):
    """Read only permanent, parseable preferences from #76 memory items.

    A trip-scoped item is never a preference. Every applied item records its
    memory id and kind so the plan can show its provenance.
    """
    parsed = {}
    applied = []
    if not isinstance(items, list):
        return parsed, applied
    for item in items:
        if not isinstance(item, dict) or item.get("scope") == "trip":
            continue
        kind = item.get("kind")
        value = str(item.get("value") or "").strip()
        item_id = str(item.get("id") or "")
        number = item.get("number")
        entry = None
        if kind == "home_airport":
            match = re.search(r"\b([A-Z0-9]{3})\b", value.upper())
            if match and AIRPORT.match(match.group(1)):
                parsed["origin"] = match.group(1)
                entry = {"origin": match.group(1)}
        elif kind == "cabin_preference":
            match = re.search(r"\b([FJWY])\b", value.upper()) or re.match(r"^([FJWY])", value.upper())
            if match:
                parsed["cabin"] = match.group(1)
                entry = {"cabin": match.group(1)}
        elif kind == "budget":
            amount = number if isinstance(number, (int, float)) and not isinstance(number, bool) else None
            if amount is None:
                match = re.search(r"(\d+(?:\.\d+)?)", value)
                amount = float(match.group(1)) if match else None
            if amount is not None and amount >= 0:
                parsed["budget"] = float(amount)
                entry = {"budget": float(amount)}
                code = re.search(r"\b([A-Z]{3})\b", value.upper())
                if code and CURRENCY.match(code.group(1)):
                    parsed["currency"] = code.group(1)
                    entry["currency"] = code.group(1)
        elif kind == "connection_time":
            minutes = number if isinstance(number, int) and not isinstance(number, bool) else None
            if minutes is None:
                match = re.search(r"(\d+)", value)
                minutes = int(match.group(1)) if match else None
            if minutes is not None and 0 <= minutes <= 1440:
                parsed["minConnectionMinutes"] = minutes
                entry = {"minConnectionMinutes": minutes}
        elif kind == "holiday":
            dates = re.findall(r"\d{4}-\d{2}-\d{2}", value)
            if len(dates) == 2:
                try:
                    start = dt.date.fromisoformat(dates[0])
                    end = dt.date.fromisoformat(dates[1])
                except ValueError:
                    start = end = None
                if start and end and start <= end:
                    parsed["dateFrom"] = dates[0]
                    parsed["dateTo"] = dates[1]
                    entry = {"dateFrom": dates[0], "dateTo": dates[1]}
        elif kind == "carrier_preference":
            codes = [token for token in re.findall(r"[A-Z0-9]{2,3}", value.upper()) if CARRIER.match(token)]
            if codes:
                parsed.setdefault("preferredCarriers", [])
                for code in codes:
                    if code not in parsed["preferredCarriers"]:
                        parsed["preferredCarriers"].append(code)
                entry = {"preferredCarriers": codes}
        elif kind == "tradeoff":
            weights = {}
            for key, raw in re.findall(r"(price|connections|observations|newCarrier)\s*[=:]\s*(\d+(?:\.\d+)?)", value):
                number_value = float(raw)
                if 0 <= number_value <= 1:
                    weights[key] = number_value
            if weights:
                parsed["weights"] = weights
                entry = {"weights": weights}
        if entry:
            applied.append({"memoryId": item_id or None, "kind": kind, "fields": entry})
    return parsed, applied


# ---------------------------------------------------------------- pack
def _pack(directory=None):
    directory = Path(directory or PACK_DIR)
    index_path = directory / "index.json"
    try:
        stamp = (index_path.stat().st_mtime_ns, index_path.stat().st_size)
    except OSError as error:
        raise PlanError("pack_unavailable", "the observation pack is not available") from error
    key = (str(directory), stamp)
    cached = _PACK_CACHE.get(key)
    if cached is not None:
        return cached
    try:
        index = json.loads(index_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise PlanError("pack_unavailable", "the observation pack is not readable") from error
    if index.get("datasetId") != "bts-t100-intl" or index.get("semantics") != "observed":
        raise PlanError("pack_unavailable", "the observation pack has an unexpected contract")
    source = {
        "datasetId": index.get("datasetId"),
        "version": index.get("version"),
        "semantics": index.get("semantics"),
        "name": (index.get("source") or {}).get("name"),
        "url": (index.get("source") or {}).get("url"),
        "licence": (index.get("source") or {}).get("licence"),
        "licenceUrl": (index.get("source") or {}).get("licenceUrl"),
        "attribution": (index.get("source") or {}).get("attribution"),
    }
    months = []
    adjacency = {}
    destinations = {}
    for entry in index.get("months") or []:
        month = entry.get("month")
        try:
            part = json.loads((directory / (month + ".json")).read_text(encoding="utf-8"))
        except (OSError, ValueError) as error:
            raise PlanError("pack_unavailable", "observation month %s is not readable" % month) from error
        columns = part.get("columns") or []
        if part.get("month") != month or "rows" not in part:
            raise PlanError("pack_unavailable", "observation month %s has an unexpected shape" % month)
        pos = {name: index for index, name in enumerate(columns)}
        required = ("carrier", "origin", "destination", "typeCode", "config", "serviceClass",
                    "departuresScheduled", "departuresPerformed", "seats", "passengers",
                    "distanceMiles", "variantId")
        if any(name not in pos for name in required):
            raise PlanError("pack_unavailable", "observation month %s is missing required columns" % month)
        months.append({"month": month, "sha256": entry.get("sha256")})
        for row in part.get("rows") or []:
            carrier = str(row[pos["carrier"]] or "").upper()
            origin = str(row[pos["origin"]] or "").upper()
            destination = str(row[pos["destination"]] or "").upper()
            service = str(row[pos["serviceClass"]] or "").upper()
            seats = row[pos["seats"]] or 0
            if service not in SCHEDULED_CLASSES or not isinstance(seats, (int, float)) or seats <= 0:
                continue
            if origin == destination or not AIRPORT.match(origin) or not AIRPORT.match(destination) or not CARRIER.match(carrier):
                continue
            performed = row[pos["departuresPerformed"]] or 0
            scheduled = row[pos["departuresScheduled"]] or 0
            if performed <= 0 and scheduled <= 0:
                continue
            aircraft = str(row[pos["variantId"]] or row[pos["typeCode"]] or "").upper() or None
            segment = {
                "month": month,
                "carrier": carrier,
                "origin": origin,
                "destination": destination,
                "aircraftType": aircraft,
                "serviceClass": service,
                "departuresScheduled": int(scheduled),
                "departuresPerformed": int(performed),
                "seats": int(seats),
                "passengers": int(row[pos["passengers"]] or 0),
                "distanceMiles": int(row[pos["distanceMiles"]] or 0),
                "evidenceRef": "bts-t100-intl:%s:%s:%s:%s:%s" % (month, carrier, origin, destination, aircraft or "unknown"),
            }
            adjacency.setdefault(origin, []).append(segment)
            destinations.setdefault(month, set()).add(destination)
    for origin in adjacency:
        adjacency[origin].sort(key=lambda item: (item["month"], item["destination"], item["carrier"],
                                                 item["aircraftType"] or "", item["serviceClass"]))
    pack = {"source": source, "months": months, "adjacency": adjacency,
            "destinationsByMonth": destinations,
            "contentSha256": index.get("retrievedAt") and (index.get("source") or {}).get("contentSha256")}
    _PACK_CACHE.clear()
    _PACK_CACHE[key] = pack
    return pack


# ---------------------------------------------------------------- goal
def normalize_goal(goal, memory=None, flown_carriers=None):
    if not isinstance(goal, dict):
        raise PlanError("invalid_goal", "the goal must be an object")
    unknown = sorted(set(goal) - ALLOWED_GOAL_KEYS)
    if unknown:
        raise PlanError("invalid_goal", "the goal carries fields outside the contract: %s" % ", ".join(unknown))
    use_memory = goal.get("useMemory", True)
    if not isinstance(use_memory, bool):
        raise PlanError("invalid_goal", "useMemory must be a boolean")
    memory_values, applied = preferences_from_memory(memory if use_memory else [])
    merged = dict(memory_values)
    merged.update({key: value for key, value in goal.items() if value is not None})
    origin = merged.get("origin")
    if not isinstance(origin, str) or not AIRPORT.match(origin.strip().upper()):
        raise PlanError("invalid_goal", "origin is required and must be a 3-character airport code")
    origin = origin.strip().upper()
    destination = merged.get("destination")
    if destination is not None:
        if not isinstance(destination, str) or not AIRPORT.match(destination.strip().upper()):
            raise PlanError("invalid_goal", "destination must be a 3-character airport code")
        destination = destination.strip().upper()
        if destination == origin:
            raise PlanError("invalid_goal", "destination must differ from origin")
    date_from = merged.get("dateFrom")
    date_to = merged.get("dateTo")
    if not date_from or not date_to:
        raise PlanError("invalid_goal", "dateFrom and dateTo are required (a goal supplies dates or a memory holiday)")
    start = _parse_date(date_from, "dateFrom")
    end = _parse_date(date_to, "dateTo")
    if start > end:
        raise PlanError("invalid_goal", "dateFrom must not be after dateTo")
    if (end - start).days > 366:
        raise PlanError("invalid_goal", "the date window may not exceed 366 days")
    budget = merged.get("budget")
    if budget is not None:
        budget = _as_number(budget, "budget", 0.0, 1_000_000_000.0)
    currency = merged.get("currency")
    if currency is not None:
        if not isinstance(currency, str) or not CURRENCY.match(currency.strip().upper()):
            raise PlanError("invalid_goal", "currency must be a 3-letter code")
        currency = currency.strip().upper()
    # The UI offers direct (0) or one connection (1); do not accept larger
    # values over the API (see the planner search work bound).
    max_connections = _as_int(merged.get("maxConnections", 1), "maxConnections", 0, 1)
    min_connection = _as_int(merged.get("minConnectionMinutes", 90), "minConnectionMinutes", 0, 1440)
    cabin = merged.get("cabin")
    if cabin is not None:
        if not isinstance(cabin, str) or cabin.strip().upper() not in CABINS:
            raise PlanError("invalid_goal", "cabin must be one of F, J, W, Y")
        cabin = cabin.strip().upper()
    preferred = _code_list(merged.get("preferredCarriers"), "preferredCarriers", CARRIER)
    avoid = _code_list(merged.get("avoidCarriers"), "avoidCarriers", CARRIER)
    flown = _code_list(merged.get("flownCarriers"), "flownCarriers", CARRIER)
    for code in _code_list(flown_carriers, "flownCarriers", CARRIER) if flown_carriers else []:
        if code not in flown:
            flown.append(code)
    if goal.get("preferredCarriers") is None:
        preferred = [code for code in preferred if code not in avoid]
    if any(code in avoid for code in preferred):
        raise PlanError("invalid_goal", "a carrier cannot be both preferred and avoided")
    weights = dict(DEFAULT_WEIGHTS)
    raw_weights = merged.get("weights")
    if raw_weights is not None:
        if not isinstance(raw_weights, dict) or set(raw_weights) - set(WEIGHT_KEYS):
            raise PlanError("invalid_goal", "weights accepts only price, connections, observations and newCarrier")
        for key, value in raw_weights.items():
            weights[key] = _as_number(value, "weights.%s" % key, 0.0, 1.0)
    discovery = goal.get("discovery", False)
    if not isinstance(discovery, bool):
        raise PlanError("invalid_goal", "discovery must be a boolean")
    new_carrier = merged.get("newCarrier", False)
    if not isinstance(new_carrier, bool):
        raise PlanError("invalid_goal", "newCarrier must be a boolean")
    # Explicit choices win. For scalar defaults the last saved value wins,
    # while carrier lists contribute distinct, non-excluded codes.
    used, claimed = [], set()
    for entry in reversed(applied):
        fields = {}
        for key, value in entry["fields"].items():
            if goal.get(key) is not None:
                continue
            if key == "preferredCarriers":
                codes = [code for code in dict.fromkeys(value) if code in preferred and code not in claimed]
                if codes:
                    fields[key] = codes
                    claimed.update(codes)
            elif key not in claimed:
                fields[key] = value
                claimed.add(key)
        if fields:
            used.append({**entry, "fields": fields})
    applied = list(reversed(used))
    limit = _as_int(merged.get("limit", 40), "limit", 1, 200)
    return {
        "origin": origin, "destination": destination, "dateFrom": date_from, "dateTo": date_to,
        "start": start, "end": end, "budget": budget, "currency": currency,
        "maxConnections": max_connections, "minConnectionMinutes": min_connection,
        "cabin": cabin, "preferredCarriers": preferred, "avoidCarriers": avoid,
        "flownCarriers": flown, "newCarrier": new_carrier, "weights": weights,
        "limit": limit, "preferencesApplied": applied, "discovery": discovery,
    }


# ---------------------------------------------------------------- search / constraints
def _matching_months(pack, start, end):
    result = []
    for entry in pack["months"]:
        month_start, month_end = _month_bounds(entry["month"])
        if month_start <= end and month_end >= start:
            result.append(entry["month"])
    return result


def _segment_sources(pack, months):
    return [entry for entry in pack["months"] if entry["month"] in set(months)]


def _constraint(kind, hard, status, reason, value=None):
    return {"kind": kind, "hard": hard, "status": status, "reason": reason, "value": value}


def _price_matches(offer, goal, candidate):
    if offer.get("origin") != candidate["origin"]:
        return False
    if offer.get("destination") != candidate["destination"]:
        return False
    if goal["cabin"] is not None and offer.get("cabin") not in (None, goal["cabin"]):
        return False
    return True


def _price_block(offer, now):
    if not offer or offer.get("status") != "ok" or not offer.get("available"):
        raw_status = (offer or {}).get("status") or "not_configured"
        status = raw_status if raw_status != "ok" else "unavailable"
        return {
            "status": status, "amount": None, "currency": None,
            "source": (offer or {}).get("source"), "retrievedAt": (offer or {}).get("retrievedAt"),
            "expiresAt": (offer or {}).get("expiresAt"), "available": False,
            "repriceRequired": True,
            "note": (offer or {}).get("reason") or (offer or {}).get("note")
                    or "no offer provider configured; price is unknown",
        }
    expires = offer.get("expiresAt") or offer.get("validUntil")
    if not expires or (now is not None and str(now) >= str(expires)):
        return {
            "status": "expired" if expires else "invalid_offer", "amount": None, "currency": None,
            "source": offer.get("source"), "retrievedAt": offer.get("retrievedAt"),
            "expiresAt": expires, "available": False, "repriceRequired": True,
            "note": "the offer is not valid now; it is not shown as available",
        }
    return {
        "status": "ok", "amount": offer.get("amount"), "currency": offer.get("currency"),
        "source": offer.get("source"), "retrievedAt": offer.get("retrievedAt"),
        "expiresAt": expires, "available": True, "repriceRequired": False,
        "offerId": offer.get("offerId"),
        "note": "re-priced before display; a quote is not a guarantee of availability at booking",
    }


def _constraints_for(candidate, goal, price, now):
    checks = []
    # Structural/date constraints first.
    if candidate["connections"] > goal["maxConnections"]:
        checks.append(_constraint("maxConnections", True, "violated",
                                  "the itinerary has more connections than allowed", candidate["connections"]))
    else:
        checks.append(_constraint("maxConnections", True, "satisfied",
                                  "the itinerary is within the connection limit", candidate["connections"]))
    months = sorted({segment["month"] for segment in candidate["segments"]})
    covered = [month for month in months
               if any(entry["month"] == month and _month_bounds(month)[0] <= goal["end"] and _month_bounds(month)[1] >= goal["start"]
                      for entry in candidate.get("_pack_months", []))]
    if months and len(covered) == len(months):
        checks.append(_constraint("date", True, "satisfied",
                                  "the observed month overlaps the goal date window; this is monthly observation evidence, not a dated schedule",
                                  {"dateFrom": goal["dateFrom"], "dateTo": goal["dateTo"], "months": months}))
    else:
        checks.append(_constraint("date", True, "violated",
                                  "the observed month does not overlap the goal date window",
                                  {"dateFrom": goal["dateFrom"], "dateTo": goal["dateTo"], "months": months}))
    carriers = sorted({segment["carrier"] for segment in candidate["segments"]})
    avoided = [carrier for carrier in carriers if carrier in goal["avoidCarriers"]]
    if avoided:
        checks.append(_constraint("avoidCarriers", True, "violated",
                                  "the itinerary includes an avoided carrier", avoided))
    elif goal["avoidCarriers"]:
        checks.append(_constraint("avoidCarriers", True, "satisfied",
                                  "no avoided carrier appears in the itinerary", carriers))
    # Budget: only decided with a re-priced offer in the goal currency.
    if goal["budget"] is None:
        checks.append(_constraint("budget", False, "unknown", "no budget constraint was set"))
    elif price["status"] != "ok":
        checks.append(_constraint("budget", True, "unknown",
                                  "no re-priced offer is available; the price is unknown and never invented",
                                  goal["budget"]))
    elif goal["currency"] is None:
        checks.append(_constraint("budget", True, "unknown",
                                  "no budget currency was set, so the offer cannot be compared",
                                  goal["budget"]))
    elif price["currency"] != goal["currency"]:
        checks.append(_constraint("budget", True, "unknown",
                                  "the offer currency differs from the budget currency", goal["budget"]))
    elif float(price["amount"]) <= float(goal["budget"]):
        checks.append(_constraint("budget", True, "satisfied",
                                  "the re-priced offer is within the budget",
                                  {"budget": goal["budget"], "amount": price["amount"], "currency": price["currency"]}))
    else:
        checks.append(_constraint("budget", True, "violated",
                                  "the re-priced offer is above the budget",
                                  {"budget": goal["budget"], "amount": price["amount"], "currency": price["currency"]}))
    # Connection time needs clock times; the local pack has none.
    clocked = all(segment.get("arrivalAt") and segment.get("departureAt")
                  for left, right in zip(candidate["segments"], candidate["segments"][1:])
                  for segment in (left, right))
    if candidate["connections"] == 0:
        checks.append(_constraint("connection_time", True, "satisfied", "a direct itinerary has no connection"))
    elif clocked:
        gaps = []
        for left, right in zip(candidate["segments"], candidate["segments"][1:]):
            arrival = dt.datetime.fromisoformat(left["arrivalAt"])
            departure = dt.datetime.fromisoformat(right["departureAt"])
            gaps.append((departure - arrival).total_seconds() / 60.0)
        if min(gaps) >= goal["minConnectionMinutes"]:
            checks.append(_constraint("connection_time", True, "satisfied",
                                      "every connection meets the minimum connection time", min(gaps)))
        else:
            checks.append(_constraint("connection_time", True, "violated",
                                      "a connection is shorter than the minimum connection time", min(gaps)))
    else:
        checks.append(_constraint("connection_time", True, "unknown",
                                  "the observation pack has no clock times; connection feasibility is not verified",
                                  goal["minConnectionMinutes"]))
    if goal["cabin"] is not None:
        checks.append(_constraint("cabin", False, "unknown",
                                  "the observation pack has no cabin product data", goal["cabin"]))
    return checks


def _verdict(checks):
    hard = [item for item in checks if item.get("hard")]
    violated = [item for item in hard if item["status"] == "violated"]
    if violated:
        return "ineligible", ["%s: %s" % (item["kind"], item["reason"]) for item in violated]
    unknown = [item for item in hard if item["status"] == "unknown"]
    if unknown:
        return "needs_verification", ["%s: %s" % (item["kind"], item["reason"]) for item in unknown]
    return "eligible", ["all hard constraints are satisfied"]


def _discover_paths(goal, pack, months, limit):
    """Rank performed routes before truncation. Never pair different months."""
    # Retain a single real equipment row per carrier and direction. Other
    # aircraft variants must not crowd distinct routes out of the shortlist.
    from collections import defaultdict
    from heapq import nsmallest

    allowed = set(months)
    avoid = set(goal["avoidCarriers"])
    flown = set(goal["flownCarriers"])
    preferred = set(goal["preferredCarriers"])
    by_hub = defaultdict(dict)
    for origin, rows in pack["adjacency"].items():
        for row in rows:
            if (row["month"] not in allowed or row["carrier"] in avoid
                    or row["departuresPerformed"] <= 0):
                continue
            group = by_hub[origin, row["month"]]
            key = row["destination"], row["carrier"]
            if key not in group or row["departuresPerformed"] > group[key]["departuresPerformed"]:
                group[key] = row

    def paths():
        work = 0
        origin, end = goal["origin"], goal["destination"]
        for month in months:
            for first in by_hub[origin, month].values():
                hub = first["destination"]
                if (not end or hub == end) and (not goal["newCarrier"] or first["carrier"] not in flown):
                    yield [first]
                if not goal["maxConnections"] or hub == end:
                    continue
                for second in by_hub[hub, month].values():
                    work += 1
                    if work > MAX_SEARCH_EXPANSIONS:
                        raise PlanError("search_limit", "narrow the goal")
                    if second["destination"] == origin or (end and second["destination"] != end):
                        continue
                    if goal["newCarrier"] and first["carrier"] in flown and second["carrier"] in flown:
                        continue
                    yield [first, second]

    def rank(path):
        return (len(path), not any(row["carrier"] in preferred for row in path),
                -min(row["departuresPerformed"] for row in path),
                tuple(row["evidenceRef"] for row in path))

    return nsmallest(limit, paths(), key=rank)


def _search_paths(goal, pack, months, limit):
    adjacency = pack["adjacency"]
    month_set = set(months)
    # One observed month per itinerary; index by (origin, month) so a hop only
    # scans segments from its own month.
    allowed = {}
    for origin, segments in adjacency.items():
        for segment in segments:
            if segment["month"] in month_set:
                allowed.setdefault((origin, segment["month"]), []).append(segment)
    candidates = []
    seen = set()
    expansions = [0]

    def count_expansion():
        expansions[0] += 1
        if expansions[0] > MAX_SEARCH_EXPANSIONS:
            raise PlanError("search_limit", "the planner search exceeded its work limit; narrow the goal")

    def extend(path, visited):
        if len(candidates) >= limit:
            return
        last = path[-1]
        end = last["destination"]
        month = path[0]["month"]
        if goal["destination"] is None or end == goal["destination"]:
            if path:
                key = tuple((segment["month"], segment["carrier"], segment["origin"],
                             segment["destination"], segment["aircraftType"]) for segment in path)
                if key not in seen:
                    seen.add(key)
                    candidates.append(list(path))
                if goal["destination"] is None and len(candidates) >= limit:
                    return
        if len(path) - 1 >= goal["maxConnections"]:
            return
        if goal["destination"] is not None and end == goal["destination"]:
            return
        for segment in allowed.get((end, month), ()):
            count_expansion()
            if segment["destination"] in visited:
                continue
            if segment["carrier"] in goal["avoidCarriers"]:
                continue
            # Keep each hop on a distinct carrier unless maxConnections allows
            # self-transfer; repeated carriers still produce a valid itinerary.
            extend(path + [segment], visited | {segment["destination"]})
            if len(candidates) >= limit:
                return

    for month in sorted(month_set):
        for segment in allowed.get((goal["origin"], month), ()):
            count_expansion()
            if segment["carrier"] in goal["avoidCarriers"] or segment["destination"] == goal["origin"]:
                continue
            if goal["destination"] is not None and segment["destination"] == goal["destination"]:
                if len(candidates) < limit:
                    candidates.append([segment])
                continue
            if goal["maxConnections"] == 0:
                if goal["destination"] is None and len(candidates) < limit:
                    candidates.append([segment])
                continue
            extend([segment], {goal["origin"], segment["destination"]})
            if len(candidates) >= limit:
                break
        if len(candidates) >= limit:
            break
    return candidates[:limit]


@functools.lru_cache(maxsize=1)
def _equipment_labels():
    # Preserve grouped types as published instead of guessing a single variant.
    try:
        with (ROOT / "data/observations/lookup/aircraft-types.csv").open(encoding="utf-8-sig", newline="") as handle:
            return {row["Code"]: row["Description"] for row in csv.DictReader(handle)}
    except (OSError, KeyError, ValueError, csv.Error):
        return {}


def _candidate_base(path, pack, goal):
    segments = []
    for segment in path:
        segments.append({
            "month": segment["month"], "carrier": segment["carrier"],
            "origin": segment["origin"], "destination": segment["destination"],
            "aircraftType": segment["aircraftType"], "serviceClass": segment["serviceClass"],
            "departuresScheduled": segment["departuresScheduled"],
            "departuresPerformed": segment["departuresPerformed"],
            "seats": segment["seats"], "passengers": segment["passengers"],
            "distanceMiles": segment["distanceMiles"], "evidenceRef": segment["evidenceRef"],
        })
    if goal["discovery"]:
        for segment in segments:
            code = segment["aircraftType"] or ""
            segment["equipmentLabel"] = _equipment_labels().get(code) if code.isdigit() else code
    carriers = sorted({segment["carrier"] for segment in segments})
    months = sorted({segment["month"] for segment in segments})
    types = sorted({segment["aircraftType"] for segment in segments if segment["aircraftType"]})
    digest = hashlib.sha256(json.dumps([[s["carrier"], s["origin"], s["destination"], s["aircraftType"], s["month"]]
                                        for s in segments], separators=(",", ":")).encode("utf-8")).hexdigest()[:12]
    return {
        "id": "it_" + digest,
        "segments": segments,
        "origin": segments[0]["origin"],
        "destination": segments[-1]["destination"],
        "carriers": carriers,
        "connections": len(segments) - 1,
        "months": months,
        "aircraftTypes": types,
        "observedDepartures": sum(segment["departuresPerformed"] for segment in segments),
        "observedSeats": sum(segment["seats"] for segment in segments),
        "newCarrier": bool(goal["newCarrier"] and any(carrier not in goal["flownCarriers"] for carrier in carriers)),
        "evidence": {
            "schedule": {
                "status": "observed-history", "semantics": "observed", "months": months,
                "source": pack["source"],
                "note": "pinned BTS T-100 monthly observations; not a current or dated schedule",
            },
            "equipment": {
                "status": "observed-history", "semantics": "observed", "aircraftTypes": types,
                "source": pack["source"],
                "note": "aircraft type is the observed equipment for the monthly row, not a planned aircraft",
            },
        },
        "_pack_months": pack["months"],
    }


# ---------------------------------------------------------------- Pareto / ranking
def _objective(candidate, dimension):
    if dimension == "price":
        price = candidate.get("price") or {}
        if price.get("status") == "ok" and isinstance(price.get("amount"), (int, float)):
            return float(price["amount"])
        return None
    if dimension == "connections":
        return candidate.get("connections")
    if dimension == "observations":
        return candidate.get("observedDepartures")
    if dimension == "newCarrier":
        return 1 if candidate.get("newCarrier") else 0
    return None


def _dominance(candidate_a, candidate_b, dimensions):
    """A dominates B when A is no worse on every compared dimension and better
    on at least one. A dimension where either value is unknown is not compared;
    if no known dimension separates them, neither dominates."""
    better = False
    compared = 0
    for dimension in dimensions:
        a = _objective(candidate_a, dimension)
        b = _objective(candidate_b, dimension)
        if a is None or b is None:
            continue
        compared += 1
        if dimension in ("price", "connections"):
            if a > b:
                return False
            if a < b:
                better = True
        else:
            if a < b:
                return False
            if a > b:
                better = True
    return compared > 0 and better


def pareto_front(candidates, weights=None):
    weights = dict(DEFAULT_WEIGHTS, **(weights or {}))
    dimensions = [key for key in WEIGHT_KEYS]
    front = []
    for candidate in candidates:
        dominated = any(other is not candidate and _dominance(other, candidate, dimensions)
                        for other in candidates)
        candidate["dominated"] = dominated
        if not dominated:
            front.append(candidate)
    # Weighted ranking only breaks ties inside the Pareto front; it never
    # replaces the front with one "best" item.
    for dimension in dimensions:
        values = [value for value in (_objective(candidate, dimension) for candidate in front) if value is not None]
        if not values:
            continue
        low, high = min(values), max(values)
        for candidate in front:
            value = _objective(candidate, dimension)
            if value is None:
                candidate.setdefault("scores", {})[dimension] = None
            elif high == low:
                candidate.setdefault("scores", {})[dimension] = 1.0
            elif dimension in ("price", "connections"):
                candidate.setdefault("scores", {})[dimension] = (high - value) / (high - low)
            else:
                candidate.setdefault("scores", {})[dimension] = (value - low) / (high - low)
    for candidate in candidates:
        if "scores" not in candidate:
            candidate["scores"] = {}
    for candidate in front:
        total_weight = 0.0
        score = 0.0
        for dimension in dimensions:
            value = candidate["scores"].get(dimension)
            weight = weights.get(dimension, 0.0)
            if value is not None and weight > 0:
                score += value * weight
                total_weight += weight
        candidate["score"] = round(score / total_weight, 6) if total_weight else 0.0
    ranked = sorted(front, key=lambda item: (-item.get("score", 0.0), item["id"]))
    return ranked


def _route_history(goal, pack_dir):
    """An explicit, read-only comparison. Never rank observations as trip options."""
    allowed = {"historyOnly", "origin", "destination", "dateFrom", "dateTo"}
    if set(goal) - allowed:
        raise PlanError("invalid_goal", "history accepts only endpoints and a travel window")
    route = normalize_goal({key: value for key, value in goal.items() if key != "historyOnly"})
    origin, destination = route["origin"], route["destination"]
    if not destination:
        raise PlanError("invalid_goal", "direct history requires a destination")
    pack = _pack(pack_dir)
    covered = sorted({entry["month"] for entry in pack["months"]})
    overlap = _matching_months(pack, route["start"], route["end"])
    requested = ((route["end"].year - route["start"].year) * 12
                 + route["end"].month - route["start"].month + 1)
    rows = [row for row in pack["adjacency"].get(origin, ())
            if row["destination"] == destination and row["serviceClass"] == "F"
            and row["departuresPerformed"] > 0]
    rows.sort(key=lambda row: row["month"], reverse=True)
    status = "observed" if rows else "no_observations"
    if not rows:
        countries = _airport_countries()
        endpoints = (countries.get(origin), countries.get(destination))
        if all(endpoints) and "US" not in endpoints:
            status = "outside_us_scope"
    fields = ("month", "origin", "destination", "carrier", "aircraftType",
              "departuresPerformed", "evidenceRef")
    return {
        "format": "aerion-direct-history-v1",
        "goal": {key: route[key] for key in ("origin", "destination", "dateFrom", "dateTo")},
        "pack": {"source": pack["source"], "coveredMonths": covered, "matchingMonths": overlap},
        "history": {
            "status": status,
            "windowCoverage": "none" if not overlap else "full" if len(overlap) == requested else "partial",
            "segments": [{key: row[key] for key in fields} for row in rows[:200]],
            "truncated": len(rows) > 200,
        },
        "candidates": [], "pareto": [], "offers": {"status": "not_requested", "items": []},
    }


@functools.lru_cache(maxsize=1)
def _airport_countries():
    try:
        rows = json.loads((ROOT / "data/airports.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return {row[0]: row[4] for row in rows if isinstance(row, list) and len(row) > 4}


def plan_goal(goal, *, memory=None, flown_carriers=None, offers=None, pack_dir=None, now=None):
    """Plan candidate itineraries over the pinned pack.

    `offers` is an optional revalidated offer result/list from OfferGateway. A
    candidate only gets a price when an offer is available, unexpired and for
    the same route (and cabin when the goal states one).
    """
    if isinstance(goal, dict) and goal.get("historyOnly") is True:
        return _route_history(goal, pack_dir)
    normalized = normalize_goal(goal, memory=memory, flown_carriers=flown_carriers)
    pack = _pack(pack_dir)
    months = _matching_months(pack, normalized["start"], normalized["end"])
    now_iso = now if isinstance(now, str) else (dt.datetime.now(dt.timezone.utc).isoformat() if now is None else str(now))
    offer_list = []
    offer_status = "not_configured"
    if isinstance(offers, dict):
        offer_status = offers.get("status", "not_configured")
        raw_offers = offers.get("offers") or offers.get("items") or []
        if offer_status == "ok" and isinstance(raw_offers, list):
            offer_list = [item for item in raw_offers if isinstance(item, dict)]
    elif isinstance(offers, list):
        offer_list = [item for item in offers if isinstance(item, dict)]
        offer_status = "ok" if offer_list else "not_configured"
    result = {
        "format": "aerion-goal-plan-v1",
        "goal": {key: normalized[key] for key in ("origin", "destination", "dateFrom", "dateTo",
                                                   "budget", "currency", "maxConnections",
                                                   "minConnectionMinutes", "cabin", "newCarrier")},
        "preferencesApplied": normalized["preferencesApplied"],
        "pack": {
            "datasetId": pack["source"]["datasetId"],
            "version": pack["source"]["version"],
            "semantics": pack["source"]["semantics"],
            "source": pack["source"],
            "coveredMonths": [entry["month"] for entry in pack["months"]],
            "matchingMonths": months,
            "contentSha256": pack["contentSha256"],
        },
        "constraints": [],
        "candidates": [],
        "pareto": [],
        "offers": {"status": offer_status, "items": [] if offer_status != "ok" else offer_list},
        "notes": [
            "The observation pack is historical monthly evidence, not a live schedule or fare.",
            "No price or availability is invented; without a configured offer provider the price stays unknown.",
            "The Pareto front is returned instead of one best itinerary.",
        ],
    }
    if not months:
        result["constraints"] = [_constraint("date", True, "violated",
                                             "the goal date window does not overlap any pinned observation month",
                                             {"dateFrom": normalized["dateFrom"], "dateTo": normalized["dateTo"]})]
        result["notes"].append("no candidate can be produced from the local data for this date window")
        return result
    if normalized["destination"] is not None and not normalized["discovery"]:
        observed = set()
        for month in months:
            observed |= pack["destinationsByMonth"].get(month, set())
        if normalized["destination"] not in observed:
            raise PlanError("invalid_goal",
                            "destination is not present in the observation graph for the requested months")
    search = _discover_paths if normalized["discovery"] else _search_paths
    paths = search(normalized, pack, months, normalized["limit"])
    raw_candidates = []
    for path in paths:
        base = _candidate_base(path, pack, normalized)
        matching = [offer for offer in offer_list if _price_matches(offer, normalized, base)]
        if not matching:
            candidate = dict(base)
            candidate["price"] = _price_block(None, now_iso)
            raw_candidates.append(candidate)
        else:
            for index, offer in enumerate(sorted(matching, key=lambda item: (float(item.get("amount", 0)), str(item.get("offerId", ""))))):
                candidate = dict(base)
                candidate["id"] = base["id"] + ("-p%d" % (index + 1) if len(matching) > 1 else "")
                candidate["price"] = _price_block(offer, now_iso)
                candidate["offerId"] = offer.get("offerId")
                raw_candidates.append(candidate)
    candidates = []
    for candidate in raw_candidates:
        checks = _constraints_for(candidate, normalized, candidate["price"], now_iso)
        verdict, reasons = _verdict(checks)
        candidate["constraints"] = checks
        candidate["verdict"] = verdict
        candidate["reasons"] = reasons
        candidate["evidence"] = dict(candidate["evidence"])
        candidate["evidence"]["price"] = {
            "status": candidate["price"]["status"], "source": candidate["price"]["source"],
            "retrievedAt": candidate["price"]["retrievedAt"], "expiresAt": candidate["price"]["expiresAt"],
            "available": candidate["price"]["available"], "repriceRequired": candidate["price"]["repriceRequired"],
            "note": candidate["price"]["note"],
        }
        candidate["criteria"] = {
            "connections": candidate["connections"], "observedDepartures": candidate["observedDepartures"],
            "newCarrier": candidate["newCarrier"], "price": candidate["price"]["amount"],
            "currency": candidate["price"]["currency"],
        }
        candidate.pop("_pack_months", None)
        candidates.append(candidate)
    # Hard constraints applied first: violated candidates are ineligible and
    # excluded from the front; undecided hard constraints stay needs_verification.
    feasible = [candidate for candidate in candidates if candidate["verdict"] != "ineligible"]
    front = pareto_front(feasible, normalized["weights"]) if feasible else []
    front_ids = {candidate["id"] for candidate in front}
    for candidate in candidates:
        candidate["pareto"] = candidate["id"] in front_ids
    result["candidates"] = candidates
    result["pareto"] = [candidate["id"] for candidate in front]
    result["ranked"] = [{"id": candidate["id"], "score": candidate.get("score", 0.0),
                         "verdict": candidate["verdict"], "carriers": candidate["carriers"],
                         "connections": candidate["connections"],
                         "price": candidate["price"]["amount"],
                         "currency": candidate["price"]["currency"]}
                        for candidate in front]
    result["constraints"] = [
        {"kind": check["kind"], "hard": check["hard"], "status": check["status"], "reason": check["reason"]}
        for check in (candidates[0]["constraints"] if candidates else [])
    ]
    if offer_status != "ok":
        result["offers"]["reason"] = "no offer provider configured on this node; local-data-only results"
    return result
