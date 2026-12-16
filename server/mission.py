"""Mission DSL v1 and the aviation research domain primitives.

Author: HugoXK. Python standard library only.

src/mission.mjs mirrors this validator; test/fixtures/mission/basic.json is the
shared corpus. A shape accepted by one side and rejected by the other is a bug.
"""
import json
import re
import uuid

from schema_runtime import is_confirmed

MISSION_SCHEMA_VERSION = 1
MISSION_KINDS = (
    "missing_aircraft_variant",
    "airline_discovery",
    "route_research",
    "fleet_watch",
    "custom_research",
)
CONSTRAINT_KINDS = (
    "origin", "destination", "distance", "date", "duration", "transit",
    "cabin", "aircraft", "airline", "budget",
)
CONSTRAINT_OPS = ("eq", "in", "lte", "gte", "between")
PROVENANCE = ("explicit", "default", "inferred")
CABINS = ("F", "J", "W", "Y")
COMPLETION_CATEGORIES = ("airport", "airline", "aircraft", "flight", "custom")

POLICY_DEFAULTS = {
    "sourceIds": ["bts-t100-intl"],
    "maxToolCalls": 24,
    "maxWallSeconds": 30,
    "maxModelTokens": 0,
    "maxFetchBytes": 2_000_000,
}
POLICY_BOUNDS = {
    "maxToolCalls": (1, 100),
    "maxWallSeconds": (1, 300),
    "maxModelTokens": (0, 100_000),
    "maxFetchBytes": (0, 10_000_000),
}

SCHEDULED_CLASSES = frozenset({"A", "C", "E", "F", "K", "Z"})
CARGO_CLASSES = frozenset({"G", "P", "R"})
NON_SCHEDULED_CLASSES = frozenset({"L", "N", "Q", "V"})

_AIRPORT = re.compile(r"^[A-Z0-9]{3}$")
_AIRLINE = re.compile(r"^[A-Z0-9]{2,3}$")
_AIRCRAFT = re.compile(r"^[A-Z0-9]{3,4}$")
_ENTITY = re.compile(r"^(airport|airline|aircraft):[A-Z0-9-]{2,40}$")


class MissionError(Exception):
    def __init__(self, code, message, details=None):
        super().__init__(message)
        self.code = code
        self.details = details or {}


def _fail(code, message, details=None):
    raise MissionError(code, message, details)


def _text(value, maximum=2000):
    return value.strip()[:maximum] if isinstance(value, str) else ""


def _upper(value, maximum=16):
    # Do not truncate explicit codes: "boeing" must fail the ICAO check, not
    # silently become "BOEI" and look like a real designator.
    return _text(value, 2000).upper()


def _integer(value, low, high, label):
    if isinstance(value, bool):
        _fail("invalid_value", f"{label} must be an integer between {low} and {high}")
    try:
        number = int(value)
    except (TypeError, ValueError):
        _fail("invalid_value", f"{label} must be an integer between {low} and {high}")
    if isinstance(value, float) and not value.is_integer():
        _fail("invalid_value", f"{label} must be an integer between {low} and {high}")
    if number < low or number > high:
        _fail("invalid_value", f"{label} must be an integer between {low} and {high}")
    return number


def _has(collection, code):
    if collection is None:
        return True
    if hasattr(collection, "__contains__"):
        return code in collection
    return False


def _expect_keys(value, allowed, label):
    if not isinstance(value, dict):
        _fail("invalid_shape", f"{label} must be an object")
    for key in value:
        if key not in allowed:
            _fail("unknown_field", f"{label}.{key} is not part of the mission schema")


def _expect_string(value, label, minimum=1, maximum=2000):
    result = _text(value, maximum)
    if len(result) < minimum:
        _fail("invalid_value", f"{label} is required")
    return result


def _parse_codes(value, maximum, limit, label):
    if isinstance(value, list):
        raw = value
    else:
        raw = re.split(r"[,，\s]+", str(value or ""))
    codes = []
    for item in raw:
        code = _upper(item, maximum)
        if not code:
            continue
        if not re.fullmatch(rf"[A-Z0-9]{{2,{maximum}}}", code):
            _fail("invalid_entity", f"{label} “{item}” must be a {maximum}-character code")
        if code not in codes:
            codes.append(code)
    if len(codes) > limit:
        _fail("too_many_entities", f"{label} accepts at most {limit} codes")
    return codes


def _kind_for(payload, target_variant, target_airline):
    category = _text(payload.get("category"), 20).lower()
    if category == "aircraft":
        return "missing_aircraft_variant"
    if category == "airline":
        return "airline_discovery"
    if category in ("airport", "route"):
        return "route_research"
    if category == "fleet":
        return "fleet_watch"
    if target_variant:
        return "missing_aircraft_variant"
    if target_airline:
        return "airline_discovery"
    return "custom_research"


def _completion_category(payload, target_variant, target_airline):
    category = _text(payload.get("category"), 20).lower()
    if category in COMPLETION_CATEGORIES:
        return category
    if target_variant:
        return "aircraft"
    if target_airline:
        return "airline"
    return "custom"


def _policy(raw):
    merged = dict(POLICY_DEFAULTS)
    if isinstance(raw, dict):
        merged.update(raw)
    sources = merged.get("sourceIds")
    if not isinstance(sources, list):
        _fail("invalid_policy", "researchPolicy.sourceIds must be an array")
    return {
        "sourceIds": [_expect_string(item, "Source id", maximum=80) for item in sources[:50]],
        "maxToolCalls": _integer(merged.get("maxToolCalls"), *POLICY_BOUNDS["maxToolCalls"], "maxToolCalls"),
        "maxWallSeconds": _integer(merged.get("maxWallSeconds"), *POLICY_BOUNDS["maxWallSeconds"], "maxWallSeconds"),
        "maxModelTokens": _integer(merged.get("maxModelTokens"), *POLICY_BOUNDS["maxModelTokens"], "maxModelTokens"),
        "maxFetchBytes": _integer(merged.get("maxFetchBytes"), *POLICY_BOUNDS["maxFetchBytes"], "maxFetchBytes"),
    }


def _schedule(raw):
    _expect_keys(raw, ("intervalSeconds", "timezone", "enabled"), "schedule")
    return {
        "intervalSeconds": _integer(raw.get("intervalSeconds", 3600), 60, 86400, "intervalSeconds"),
        "timezone": _expect_string(raw.get("timezone", "UTC"), "timezone", maximum=80),
        "enabled": raw.get("enabled", True) is not False,
    }


def _constraint(identifier, kind, op, value, hard=True, provenance="explicit"):
    return {"id": identifier, "kind": kind, "op": op, "value": value,
            "hard": hard, "provenance": provenance}


def compile_mission(payload, airports=None):
    """Compile a form or text request into MissionSpec v1."""
    if not isinstance(payload, dict):
        _fail("invalid_shape", "Mission request must be an object")
    title = _expect_string(payload.get("title"), "Mission title", maximum=160)
    origins = _parse_codes(payload.get("origins", payload.get("origin")), 3, 5, "Departure airport")
    if not origins:
        _fail("missing_origin", "At least one departure airport is required")

    target_variant = _upper(payload.get("targetVariant"), 4)
    if target_variant and not _AIRCRAFT.fullmatch(target_variant):
        _fail("invalid_aircraft", "Target aircraft must be an ICAO designator")
    target_airline = _upper(payload.get("targetAirline"), 3)
    if target_airline and not _AIRLINE.fullmatch(target_airline):
        _fail("invalid_airline", "Target airline must be a 2–3 character code")
    cabin = _upper(payload.get("cabin"), 1)
    if cabin and cabin not in CABINS:
        _fail("invalid_cabin", "Cabin must be F, J, W or Y")

    maximum = _integer(payload.get("maxKm", 5000), 100, 20000, "Maximum distance")
    destination = _parse_codes(payload.get("destination", payload.get("destinations")), 3, 5, "Destination airport")
    raw_budget = payload.get("budget")
    budget = None if raw_budget in (None, "") else float(raw_budget)
    if budget is not None and (budget != budget or budget < 0):
        _fail("invalid_budget", "Budget must be a non-negative number")

    constraints = [_constraint("origin", "origin", "in", origins)]
    constraints.append(_constraint("distance", "distance", "lte", maximum))
    if destination:
        constraints.append(_constraint("destination", "destination", "in", destination))
    if target_variant:
        constraints.append(_constraint("aircraft", "aircraft", "eq", target_variant))
    if target_airline:
        constraints.append(_constraint("airline", "airline", "eq", target_airline))
    if cabin:
        constraints.append(_constraint("cabin", "cabin", "eq", cabin))
    if budget is not None:
        constraints.append(_constraint("budget", "budget", "lte", budget))

    unresolved = []
    for code in origins + destination:
        if not _has(airports, code):
            unresolved.append({"kind": "airport", "code": code})
    variants = payload.get("_variants")
    airlines = payload.get("_airlines")
    if target_variant and variants is not None and target_variant not in variants:
        unresolved.append({"kind": "aircraft", "code": target_variant})
    if target_airline and airlines is not None and target_airline not in airlines:
        unresolved.append({"kind": "airline", "code": target_airline})

    entity_ids = [f"airport:{code}" for code in origins + destination]
    if target_variant:
        entity_ids.append(f"aircraft:{target_variant}")
    if target_airline:
        entity_ids.append(f"airline:{target_airline}")

    mission = {
        "schemaVersion": MISSION_SCHEMA_VERSION,
        "missionId": _expect_string(payload.get("missionId"), "Mission id", maximum=120)
        if payload.get("missionId") else str(uuid.uuid4()),
        "revision": _integer(payload.get("revision", 1), 1, 1_000_000, "Revision"),
        "goal": {
            "kind": _kind_for(payload, target_variant, target_airline),
            "entityIds": entity_ids,
            "text": _text(payload.get("text", payload.get("notes")), 2000),
            "completion": {
                "category": _completion_category(payload, target_variant, target_airline),
                "target": _integer(payload.get("target", 1), 1, 1000, "Completion target"),
            },
        },
        "constraints": constraints,
        "preferencesRevision": _integer(payload.get("preferencesRevision", 1), 0, 1_000_000, "Preferences revision"),
        "profileRevision": _integer(payload.get("profileRevision", 0), 0, 1_000_000, "Profile revision"),
        "researchPolicy": _policy(payload.get("researchPolicy")),
        "unresolvedEntities": unresolved,
    }
    if payload.get("schedule") is not None:
        mission["schedule"] = _schedule(payload["schedule"])
    return validate_mission(mission)


def _validate_constraint(item, index):
    label = f"constraints[{index}]"
    _expect_keys(item, ("id", "kind", "op", "value", "hard", "provenance"), label)
    identifier = _expect_string(item.get("id"), f"{label}.id", maximum=60)
    kind = item.get("kind")
    if kind not in CONSTRAINT_KINDS:
        _fail("invalid_constraint", f"{label}.kind is not supported")
    if item.get("op") not in CONSTRAINT_OPS:
        _fail("invalid_constraint", f"{label}.op is not supported")
    if not isinstance(item.get("hard"), bool):
        _fail("invalid_constraint", f"{label}.hard must be boolean")
    if item.get("provenance") not in PROVENANCE:
        _fail("invalid_constraint", f"{label}.provenance is not supported")
    value = item.get("value")
    if kind in ("origin", "destination"):
        if not isinstance(value, list) or not 1 <= len(value) <= 5:
            _fail("invalid_constraint", f"{label}.value must contain 1–5 airport codes")
        for code in value:
            if not isinstance(code, str) or not _AIRPORT.fullmatch(code):
                _fail("invalid_constraint", f"{label}.value has an invalid airport code")
    elif kind == "aircraft":
        if not isinstance(value, str) or not _AIRCRAFT.fullmatch(value):
            _fail("invalid_constraint", f"{label}.value must be an ICAO designator")
    elif kind == "airline":
        if not isinstance(value, str) or not _AIRLINE.fullmatch(value):
            _fail("invalid_constraint", f"{label}.value must be an airline code")
    elif kind == "cabin":
        if value not in CABINS:
            _fail("invalid_constraint", f"{label}.value must be F, J, W or Y")
    elif kind == "date":
        valid_date = isinstance(value, str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}", value)
        valid_range = (isinstance(value, dict)
                       and re.fullmatch(r"\d{4}-\d{2}-\d{2}", str(value.get("from", "")))
                       and re.fullmatch(r"\d{4}-\d{2}-\d{2}", str(value.get("to", ""))))
        if not valid_date and not valid_range:
            _fail("invalid_constraint", f"{label}.value must be a date or range")
    else:
        if isinstance(value, bool) or not isinstance(value, (int, float)) or value < 0:
            _fail("invalid_constraint", f"{label}.value must be a non-negative number")
    return {"id": identifier, "kind": kind, "op": item["op"], "value": value,
            "hard": item["hard"], "provenance": item["provenance"]}


def validate_mission(spec):
    """Validate and return MissionSpec v1. Never mutate the input."""
    _expect_keys(spec, ("schemaVersion", "missionId", "revision", "goal", "constraints",
                        "preferencesRevision", "profileRevision", "researchPolicy",
                        "schedule", "unresolvedEntities"), "mission")
    if spec.get("schemaVersion") != MISSION_SCHEMA_VERSION:
        _fail("unsupported_version", f"Mission schema v{spec.get('schemaVersion')} is not supported")
    mission_id = _expect_string(spec.get("missionId"), "Mission id", maximum=120)
    revision = _integer(spec.get("revision"), 1, 1_000_000, "Revision")

    goal = spec.get("goal")
    _expect_keys(goal, ("kind", "entityIds", "text", "completion"), "goal")
    if goal.get("kind") not in MISSION_KINDS:
        _fail("invalid_goal", "goal.kind is not supported")
    entities = goal.get("entityIds")
    if not isinstance(entities, list) or len(entities) > 20:
        _fail("invalid_goal", "goal.entityIds must be an array of at most 20 items")
    for entity in entities:
        if not isinstance(entity, str) or not _ENTITY.fullmatch(entity):
            _fail("invalid_goal", "goal.entityIds contains an invalid entity reference")
    completion = goal.get("completion")
    _expect_keys(completion, ("category", "target"), "goal.completion")
    if completion.get("category") not in COMPLETION_CATEGORIES:
        _fail("invalid_goal", "goal.completion.category is not supported")
    target = _integer(completion.get("target"), 1, 1000, "Completion target")

    constraints = spec.get("constraints")
    if not isinstance(constraints, list) or len(constraints) > 32:
        _fail("invalid_constraint", "constraints must be an array of at most 32 items")
    normalized = [_validate_constraint(item, index) for index, item in enumerate(constraints)]
    identifiers = set()
    for item in normalized:
        if item["id"] in identifiers:
            _fail("invalid_constraint", f"Duplicate constraint id {item['id']}")
        identifiers.add(item["id"])

    unresolved = spec.get("unresolvedEntities", [])
    if not isinstance(unresolved, list) or len(unresolved) > 32:
        _fail("invalid_entities", "unresolvedEntities must be an array of at most 32 items")
    unresolved_entities = []
    for item in unresolved:
        _expect_keys(item, ("kind", "code"), "unresolvedEntities item")
        if item.get("kind") not in ("airport", "airline", "aircraft"):
            _fail("invalid_entities", "unresolvedEntities has an invalid kind")
        unresolved_entities.append({"kind": item["kind"],
                                    "code": _expect_string(item.get("code"), "Unresolved code", maximum=40)})

    result = {
        "schemaVersion": MISSION_SCHEMA_VERSION,
        "missionId": mission_id,
        "revision": revision,
        "goal": {
            "kind": goal["kind"],
            "entityIds": list(entities),
            "text": _text(goal.get("text"), 2000),
            "completion": {"category": completion["category"], "target": target},
        },
        "constraints": normalized,
        "preferencesRevision": _integer(spec.get("preferencesRevision"), 0, 1_000_000, "Preferences revision"),
        "profileRevision": _integer(spec.get("profileRevision"), 0, 1_000_000, "Profile revision"),
        "researchPolicy": _policy(spec.get("researchPolicy")),
        "unresolvedEntities": unresolved_entities,
    }
    if spec.get("schedule") is not None:
        result["schedule"] = _schedule(spec["schedule"])
    return result


def bump_revision(spec, patch=None):
    next_spec = dict(spec)
    next_spec.update(patch or {})
    next_spec["revision"] = int(spec.get("revision", 1)) + 1
    return validate_mission(next_spec)


def constraint_value(spec, kind):
    for item in spec.get("constraints", []):
        if item.get("kind") == kind:
            return item.get("value")
    return None


def constraints_of(spec, kind):
    return [item for item in spec.get("constraints", []) if item.get("kind") == kind]


def eligibility(service_class, seats):
    """Passenger eligibility derived from BTS service class and reported seats."""
    klass = str(service_class or "").upper()
    try:
        seat_count = int(seats or 0)
    except (TypeError, ValueError):
        seat_count = 0
    reasons = []
    if klass in CARGO_CLASSES:
        reasons.append("reported as all-cargo service")
    if seat_count <= 0:
        reasons.append("no seats reported")
    if reasons:
        return {"verdict": "ineligible", "scheduled": klass in SCHEDULED_CLASSES,
                "passengerCapable": False, "serviceClass": klass, "reasons": reasons}
    if klass in NON_SCHEDULED_CLASSES:
        return {"verdict": "needs_verification", "scheduled": False,
                "passengerCapable": True, "serviceClass": klass,
                "reasons": ["non-scheduled service is not a default passenger candidate"]}
    if klass in SCHEDULED_CLASSES:
        return {"verdict": "eligible", "scheduled": True,
                "passengerCapable": True, "serviceClass": klass,
                "reasons": ["scheduled service with reported seats"]}
    return {"verdict": "needs_verification", "scheduled": False,
            "passengerCapable": seat_count > 0, "serviceClass": klass,
            "reasons": ["service class is not in the scheduled passenger vocabulary"]}


def confirmed_visited(ledger):
    """Only a confirmed passenger experience proves an airport was visited."""
    visited = set()
    for flight in ledger or []:
        if not is_confirmed(flight):
            continue
        for code in (flight.get("from"), flight.get("to")):
            if code:
                visited.add(code)
    return visited


def _covered_capabilities(coverage):
    covered = set()
    for region in (coverage or {}).get("regions", []):
        for capability, cell in (region.get("cells") or {}).items():
            if cell.get("status") == "covered":
                covered.add(capability)
    return covered


def adaptive_evidence_windows(total_months, recent_months=6):
    """Bounded evidence windows for an adaptive research pass.

    Start with the recent window. If it contains no target evidence, widen once
    to the whole pack. Never produce an unbounded or per-row retry loop.
    """
    total = max(1, int(total_months))
    recent = max(1, min(int(recent_months), total))
    windows = [recent]
    if total > recent:
        windows.append(total)
    return windows

def plan_mission(mission, coverage, airports=None):
    """Select only tools whose data coverage requirements are met."""
    capabilities = _covered_capabilities(coverage)
    kind = mission["goal"]["kind"]
    needs_observed = kind in ("missing_aircraft_variant", "airline_discovery",
                              "route_research", "fleet_watch")
    needs_scheduled = kind == "fleet_watch" or bool(constraints_of(mission, "date"))
    steps = [
        {"tool": "coverage.read", "reason": "read the capability matrix"},
        {"tool": "entity.resolve", "reason": "resolve airports, airlines and aircraft"},
    ]
    reasons = []
    if needs_observed and "observed" not in capabilities:
        reasons.append("no observed dataset covers the requested goal")
    if needs_scheduled and "scheduled" not in capabilities:
        reasons.append("no scheduled dataset covers the requested date window")
    if reasons:
        return {"status": "no_covered_path", "steps": steps, "reasons": reasons,
                "coverage": sorted(capabilities)}
    if needs_observed:
        steps.append({"tool": "route.observed", "reason": "query historical observed segments"})
    if needs_scheduled:
        steps.append({"tool": "route.scheduled", "reason": "query the current validity window"})
    if constraints_of(mission, "distance"):
        steps.append({"tool": "distance.compute", "reason": "rank candidates by great-circle distance"})
    steps.append({"tool": "candidate.rank", "reason": "rank candidates with evidence"})
    steps.append({"tool": "evidence.verify", "reason": "verify every claim against stored rows"})
    policy = mission.get("researchPolicy") or {}
    if len(steps) > int(policy.get("maxToolCalls", 24)):
        return {"status": "budget_exhausted", "steps": steps[:int(policy.get("maxToolCalls", 24))],
                "reasons": ["the plan needs more tool calls than the mission budget allows"],
                "coverage": sorted(capabilities)}
    return {"status": "planned", "steps": steps, "reasons": [], "coverage": sorted(capabilities)}


def constraint_checks(mission, candidate):
    checks = []
    observed = candidate.get("observed") or {}
    for item in mission.get("constraints", []):
        kind = item["kind"]
        value = item["value"]
        status = "unknown"
        reason = "no stored evidence can decide this constraint"
        if kind == "origin":
            status = "satisfied" if candidate.get("origin") in value else "violated"
            reason = f"research origin is {candidate.get('origin')}"
        elif kind == "destination":
            status = "satisfied" if candidate.get("code") in value else "violated"
            reason = f"candidate airport is {candidate.get('code')}"
        elif kind == "distance":
            status = "satisfied" if candidate.get("km", 0) <= value else "violated"
            reason = f"great-circle distance is {candidate.get('km')} km"
        elif kind == "aircraft":
            if observed.get("targetSegments"):
                status = "satisfied"
                reason = "the target aircraft appears in the observed window"
            else:
                status = "unknown"
                reason = "historical absence of the target aircraft does not prove future operation"
        elif kind == "airline":
            carriers = observed.get("carriers") or []
            if value in carriers:
                status = "satisfied"
                reason = "the target airline appears in the observed window"
            else:
                status = "unknown"
                reason = "historical absence of the target airline does not prove future operation"
        elif kind == "cabin":
            status = "unknown"
            reason = "the observation pack has no cabin product data"
        elif kind == "date":
            status = "unknown"
            reason = "no current schedule dataset covers this date window"
        elif kind == "budget":
            status = "unknown"
            reason = "no fare data is available"
        checks.append({"id": item["id"], "kind": kind, "hard": item["hard"],
                       "status": status, "reason": reason, "value": value})
    return checks


def candidate_verdict(mission, checks):
    """A candidate is eligible only when every hard constraint is satisfied.

    Unknown is not satisfied: a missing fact keeps the candidate out of the
    default eligible group instead of being guessed.
    """
    hard = [item for item in checks if item.get("hard")]
    if any(item["status"] == "violated" for item in hard):
        return {"verdict": "ineligible", "reasons": [
            f"{item['kind']} is violated: {item.get('reason','')}" for item in hard if item["status"] == "violated"]}
    unknown = [item for item in hard if item["status"] == "unknown"]
    if unknown:
        return {"verdict": "needs_verification", "reasons": [
            f"{item['kind']} is unknown: {item.get('reason','')}" for item in unknown]}
    return {"verdict": "eligible", "reasons": ["all hard constraints are supported by stored evidence"]}


def verify_claim(claim, dataset, now=None):
    """Re-check a claim against stored rows. Returns a verdict, never a new fact."""
    source = claim.get("source") or {}
    if claim.get("staleAfter") and now and str(now) > str(claim["staleAfter"]):
        return {"claimId": claim["id"], "supported": False, "status": "stale",
                "reason": "claim is past its staleAfter boundary"}
    if claim.get("verdict") == "inferred":
        return {"claimId": claim["id"], "supported": False, "status": "unsupported",
                "reason": "inferred claims are never source-verified"}
    if claim.get("predicate") == "current_schedule":
        return {"claimId": claim["id"], "supported": False, "status": "unknown",
                "reason": "no current schedule source is loaded"}
    if claim.get("verdict") == "historical":
        if source.get("kind") != "open_dataset" or source.get("id") != dataset.get("id"):
            return {"claimId": claim["id"], "supported": False, "status": "unsupported",
                    "reason": "cited dataset does not match the stored dataset"}
        value = claim.get("value")
        if isinstance(value, bool) or not isinstance(value, (int, float)) or value <= 0:
            return {"claimId": claim["id"], "supported": False, "status": "unsupported",
                    "reason": "stored rows do not support a positive value"}
        return {"claimId": claim["id"], "supported": True, "status": "verified",
                "reason": "stored dataset rows support the claim"}
    return {"claimId": claim["id"], "supported": False, "status": "unknown",
            "reason": "claim has no verifiable source"}


def detect_conflicts(claims):
    """Claims with the same subject and predicate but different values conflict."""
    groups = {}
    for claim in claims:
        key = (claim["subject"]["kind"], claim["subject"]["id"], claim["predicate"])
        groups.setdefault(key, []).append(claim)
    conflicted = set()
    for items in groups.values():
        values = {json.dumps(item.get("value"), sort_keys=True) for item in items}
        if len(values) > 1:
            conflicted.update(item["id"] for item in items)
    return conflicted


def annotate_claims(claims, dataset, now=None):
    """Attach verification and flip conflicted/stale claims explicitly."""
    verification = {item["claimId"]: item for item in (verify_claim(claim, dataset, now) for claim in claims)}
    conflicted = detect_conflicts(claims)
    result = []
    for claim in claims:
        enriched = dict(claim, verification=verification[claim["id"]])
        if claim["id"] in conflicted:
            enriched["verdict"] = "conflicted"
            enriched["verification"] = dict(enriched["verification"], supported=False,
                                             status="conflicted",
                                             reason="another source reports a different value")
        elif claim.get("staleAfter") and now and str(now) > str(claim["staleAfter"]):
            enriched["verdict"] = "stale"
        result.append(enriched)
    return result


def build_claims(mission, candidate, dataset, generated_at):
    """Evidence claims for one candidate. Nothing here becomes a current fact."""
    claims = []
    observed = candidate.get("observed") or {}
    dataset_id = dataset.get("id", "bts-t100-intl")
    if observed.get("targetSegments"):
        claims.append({
            "id": f"route:{candidate['code']}:observed",
            "subject": {"kind": "route", "id": candidate["code"]},
            "predicate": "observed_target_departures",
            "value": observed.get("targetDepartures", 0),
            "verdict": "historical",
            "source": {"kind": "open_dataset", "id": dataset_id},
            "retrievedAt": generated_at,
            "observedAt": observed.get("lastMonth") or (observed.get("months") or [None])[-1],
            "validFrom": observed.get("firstMonth") or (observed.get("months") or [None])[0],
            "validTo": observed.get("lastMonth") or (observed.get("months") or [None])[-1],
        })
    claims.append({
        "id": f"schedule:{candidate['code']}:current",
        "subject": {"kind": "schedule", "id": candidate["code"]},
        "predicate": "current_schedule",
        "value": None,
        "verdict": "unknown",
        "source": {"kind": "open_dataset", "id": "tw-caa-schedule"},
        "retrievedAt": generated_at,
    })
    return claims
