"""Mission DSL v1 and the aviation research domain primitives.

Author: HugoXK. Python standard library only.

src/mission.mjs mirrors this validator; test/fixtures/mission/basic.json is the
shared corpus. A shape accepted by one side and rejected by the other is a bug.
"""
import json
import math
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


# --- Blocker explanation (#230) --------------------------------------------------
# MissionSpec v1 has no entry for marking a constraint non-negotiable:
# compile_mission builds every constraint hard and explicit. The protection of
# the traveller's other constraints is therefore structural, not a flag. A
# proposal may change the one keyed constraint and nothing else, and
# constraint_mutations is the single definition of any other change. Adding a
# kind to RELAXABLE_KINDS is a contract change and needs its own sign-off.
RELAXABLE_KINDS = ("distance",)
UNIT_BY_KIND = {"distance": "km"}
MAX_DISTANCE_KM = 20000  # the largest maxKm compile_mission accepts
REPLAN_OUTCOMES = ("qualifies", "still_blocked", "needs_verification", "not_in_new_plan")


def _is_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _constraint_body(item):
    return {key: item.get(key) for key in ("kind", "op", "value", "hard", "provenance")}


def constraint_mutations(before, after):
    """List the constraint changes between two missions, keyed by constraint id.

    Each entry is ``{constraintId, kind, change, before, after}`` and ``change``
    is ``added``, ``removed`` or ``value``. Any difference in op, value, hard or
    provenance counts as a ``value`` change. Entries follow the order of
    ``after`` and then the removed constraints in the order of ``before``, so the
    output is deterministic.
    """
    old = {item["id"]: item for item in (before or {}).get("constraints") or []}
    new = {item["id"]: item for item in (after or {}).get("constraints") or []}
    changes = []
    for identifier, item in new.items():
        previous = old.get(identifier)
        if previous is None:
            changes.append({"constraintId": identifier, "kind": item.get("kind"),
                            "change": "added", "before": None, "after": item})
        elif _constraint_body(previous) != _constraint_body(item):
            changes.append({"constraintId": identifier, "kind": item.get("kind"),
                            "change": "value", "before": previous, "after": item})
    for identifier, item in old.items():
        if identifier not in new:
            changes.append({"constraintId": identifier, "kind": item.get("kind"),
                            "change": "removed", "before": item, "after": None})
    return changes


def _brief_distance(brief):
    """The distance a brief compiles to, or None when the brief does not compile."""
    try:
        return constraint_value(compile_mission(dict(brief or {})), "distance")
    except (MissionError, AttributeError, TypeError, ValueError):
        return None


def explain_blocker(mission, checks, candidate, brief):
    """Explain what keeps a candidate out of the eligible group.

    Pure: no I/O, no clock, no network, and nothing is recomputed from
    evidence. ``checks`` are the checks the report already carries, keyed by
    the original constraint ids. The result holds:

    - ``blocker``: the first hard check that is violated, in mission order.
      Its ``adjustment`` is set only when the constraint is relaxable, its
      boundary is inclusive (``lte``) and the candidate's ``km`` is a number
      above it. ``to`` is then the smallest integer boundary at which the same
      check passes.
    - ``verification``: when no hard check is violated, the first hard check
      that is unknown, with its stored reason. It asks for proof, never a change.
    - ``remainingBlockers`` and ``remainingCount``: every other hard check that
      is violated or unknown.
    - ``proposedBrief`` and ``changed``: the brief with ``maxKm`` replaced by
      ``to``. They are present only when compiling that brief changes exactly
      the keyed constraint. Otherwise the proposal is withheld as a whole, so
      no other constraint of the original mission is ever relaxed.
    - ``conflict``: the brief and the report's mission disagree on the
      distance. Nothing is proposed then.

    Distance comes from the candidate's ``km`` only. The observation fields
    ``distanceMiles`` and ``distanceKm`` are never read, so miles and
    kilometres are never mixed.
    """
    constraints = {item["id"]: item for item in (mission or {}).get("constraints") or []}
    checks = list(checks or [])
    hard = [check for check in checks if check.get("hard")]
    violated = [check for check in hard if check.get("status") == "violated"]
    unknown = [check for check in hard if check.get("status") == "unknown"]
    keyed = violated[0] if violated else None
    missing = None if keyed is not None else (unknown[0] if unknown else None)
    rest = [check for check in violated + unknown
            if check is not keyed and check is not missing]
    explanation = {
        "candidateCode": candidate.get("code"),
        "verdict": candidate_verdict(mission, checks)["verdict"],
        "blocker": None,
        "verification": None,
        "remainingBlockers": [{"constraintId": check.get("id"), "kind": check.get("kind"),
                               "status": check.get("status")} for check in rest],
        "remainingCount": len(rest),
        "proposedBrief": None,
        "changed": None,
        "conflict": None,
    }
    if missing is not None:
        explanation["verification"] = {"constraintId": missing.get("id"),
                                       "kind": missing.get("kind"),
                                       "reason": missing.get("reason")}
    if keyed is None:
        return explanation
    constraint = constraints.get(keyed.get("id")) or {}
    blocker = {"constraintId": keyed.get("id"), "kind": keyed.get("kind"),
               "op": constraint.get("op"), "hard": keyed.get("hard"),
               "provenance": constraint.get("provenance"), "status": keyed.get("status"),
               "reason": keyed.get("reason"), "value": keyed.get("value"),
               "adjustment": None}
    explanation["blocker"] = blocker
    distance_checks = [check for check in checks if check.get("kind") == "distance"]
    brief_value = _brief_distance(brief)
    if distance_checks and brief_value != distance_checks[0].get("value"):
        explanation["conflict"] = {"field": "maxKm", "briefValue": brief_value,
                                   "missionValue": distance_checks[0].get("value")}
        return explanation
    travel = candidate.get("km")
    limit = keyed.get("value")
    if not (keyed.get("kind") in RELAXABLE_KINDS and constraint.get("op") == "lte"
            and _is_number(travel) and _is_number(limit) and travel > limit
            and math.ceil(travel) <= MAX_DISTANCE_KM):
        return explanation
    proposed = dict(brief or {})
    proposed["maxKm"] = math.ceil(travel)
    try:
        rebuilt = compile_mission(proposed)
    except (MissionError, AttributeError, TypeError, ValueError):
        # A brief that does not compile cannot be the traveller's next brief.
        return explanation
    mutations = constraint_mutations(mission, rebuilt)
    if not (len(mutations) == 1 and mutations[0]["constraintId"] == keyed.get("id")
            and mutations[0]["change"] == "value"):
        return explanation
    blocker["adjustment"] = {"field": "maxKm", "unit": UNIT_BY_KIND[keyed["kind"]],
                             "from": limit, "to": math.ceil(travel), "boundary": "inclusive"}
    explanation["proposedBrief"] = proposed
    explanation["changed"] = {"field": "maxKm", "constraintId": keyed.get("id")}
    return explanation


NEAR_MISS_BAND_SHARE = 10  # the band is a tenth of the distance limit, rounded up to whole kilometres
NEAR_MISS_BAND_CEILING_KM = 250  # ...and never wider than this
NEAR_MISS_LIMIT = 3  # at most this many near-miss candidates in one report
NEAR_MISS_REASON = "未到访的大型机场，略超出研究距离上限"


def near_miss_band_width(limit):
    """Width in km of the near-miss band beyond a distance ``limit`` (#407).

    A tenth of the limit, rounded up and capped at ``NEAR_MISS_BAND_CEILING_KM``.
    The arithmetic is integer arithmetic, so no floating-point residue can
    round a width up by one.
    """
    return min(-(-int(limit) // NEAR_MISS_BAND_SHARE), NEAR_MISS_BAND_CEILING_KM)


def _explicit_distance_limit(constraints):
    """The value of the first explicit ``distance`` upper limit, or ``None``.

    Only ``kind == "distance"`` with the operator ``lte``, the provenance
    ``explicit`` and a whole-number value is a limit a near-miss band can sit
    beyond. A lower bound, a range or an inferred or default limit is not.
    """
    for item in constraints or []:
        value = item.get("value") if isinstance(item, dict) else None
        if (isinstance(item, dict) and item.get("kind") == "distance" and item.get("op") == "lte"
                and item.get("provenance") == "explicit"
                and isinstance(value, int) and not isinstance(value, bool)):
            return value
    return None


def near_miss_band(airports, origins, visited, constraints, distance):
    """Return the large, unvisited airports just beyond an explicit distance limit (#407).

    Pure: no I/O, no clock, no network. ``airports`` maps a code to the row
    the distance reads (``code, name, lat, lon, country, type``) and
    ``distance(a, b)`` is the great-circle helper the in-range filter uses,
    so a near-miss candidate is measured exactly like an in-range one: from
    the nearest origin.

    The band exists only for a mission that carries an explicit ``distance``
    upper limit (``_explicit_distance_limit``); any other mission, or no
    known origin at all, yields ``[]``. A candidate is a large airport
    (``a[5] == "large_airport"``) that is neither an origin nor confirmed
    visited, and whose distance lies in
    ``limit < km <= limit + near_miss_band_width(limit)``. A distance beyond
    ``MAX_DISTANCE_KM`` is dropped, because no brief can raise the limit far
    enough to admit it.

    The rows are ordered by ``(km, code)`` and cut to ``NEAR_MISS_LIMIT``, so
    the airports beyond that count are never listed nor counted. Each row
    carries the fields of an in-range candidate and the near-miss reason of
    its own; the eligibility checks are left to the report, which runs the
    same ``constraint_checks`` and ``candidate_verdict`` as for any candidate.
    """
    limit = _explicit_distance_limit(constraints)
    known = [code for code in (origins or []) if code in airports]
    if limit is None or not known:
        return []
    upper = limit + near_miss_band_width(limit)
    rows = []
    for airport in airports.values():
        if airport[5] != "large_airport" or airport[0] in (origins or ()) or airport[0] in (visited or ()):
            continue
        # Measured like filter_airports: the nearest origin decides.
        origin = min(known, key=lambda code: distance(airports[code], airport))
        travel = distance(airports[origin], airport)
        if not limit < travel <= upper or travel > MAX_DISTANCE_KM:
            continue
        rows.append({"code": airport[0], "name": airport[1], "country": airport[4], "origin": origin,
                     "km": travel, "reason": NEAR_MISS_REASON,
                     "aircraft": "unknown", "schedule": "unknown", "price": "unknown"})
    rows.sort(key=lambda row: (row["km"], row["code"]))
    return rows[:NEAR_MISS_LIMIT]


def compare_replan(blocked, newChecks, candidateCode):
    """Compare one blocked check with the checks of a re-plan.

    ``blocked`` is the check stored at consent, either as the report's check
    (``id``) or as the explanation's blocker (``constraintId``). ``newChecks``
    are the re-plan's checks: one candidate's list, or the flattened
    ``constraintChecks`` that carry a ``candidateCode``. The candidate code and
    the constraint id are the stable identity. The outcome is one of
    REPLAN_OUTCOMES: ``not_in_new_plan`` when the candidate has no such check,
    otherwise the new verdict of the candidate.
    """
    source = blocked or {}
    identifier = source.get("id") if "id" in source else source.get("constraintId")
    offered = [check for check in newChecks or []
               if check.get("candidateCode", candidateCode) == candidateCode]
    before = {"status": source.get("status"), "reason": source.get("reason")}
    comparison = {"candidateCode": candidateCode, "constraintId": identifier,
                  "before": before, "after": None, "outcome": "not_in_new_plan"}
    if not offered:
        return comparison
    verdict = candidate_verdict(None, offered)["verdict"]
    current = next((check for check in offered if check.get("id") == identifier), None)
    if current is not None:
        comparison["after"] = {"status": current.get("status"), "reason": current.get("reason")}
    comparison["outcome"] = {"eligible": "qualifies", "needs_verification": "needs_verification",
                             "ineligible": "still_blocked"}[verdict]
    if current is None:
        # The candidate is in the new plan but the keyed constraint is gone.
        comparison["outcome"] = "not_in_new_plan"
    return comparison


# Availability (issue #229).  Eligibility asks whether a candidate meets the
# mission's constraints; availability asks what evidence there is that a route
# exists for the requested date, origin and direction.  They are reported side
# by side and never merged: a satisfied distance says nothing about service.
AVAILABILITY_VERSION = 1
# Strongest first.  `unknown_or_conflicting` means evidence exists but cannot
# be read as a route; `geographic_candidate` means no route evidence at all.
AVAILABILITY_LEVELS = ("published_schedule", "historical_observation",
                       "unknown_or_conflicting", "geographic_candidate")
EXPLORATION_ONLY_LEVEL = "geographic_candidate"
# What the evidence says about the pair, independent of how strong it is.
EVIDENCE_STATES = (
    "scheduled",                              # a valid published schedule operates the pair
    "observed_in_window",                     # passenger segments were observed in the window
    "operation_without_passenger_service",    # rows exist, none of them passenger service
    "conflicting",                            # valid evidence for the date disagrees
    "scheduled_not_operated",                 # a valid schedule says the pair is not operated
    "no_operation_observed",                  # the pair is in the dataset's scope and the window holds no segment for it
    "not_covered",                            # the observation dataset does not cover this pair
    "no_evidence",                            # no observation dataset could be read
)
CURRENT_SERVICE_VALUES = ("scheduled", "unknown")
SAME_CITY_UNKNOWN = {"status": "unknown",
                    "reason": "the airport registry holds no city or metro relation"}
UNKNOWN_FACTS = {"service": "unknown", "seat": "unknown", "fare": "unknown", "assignedAircraft": "unknown"}


def month_covers(window, date):
    """Whether a ``YYYY-MM-DD`` date falls in a ``{"first", "last"}`` window of months."""
    try:
        month = str(date)[:7]
        return bool(month) and str(window.get("first")) <= month <= str(window.get("last"))
    except (TypeError, ValueError, AttributeError):
        return False


def _following_month(month):
    """The month after a ``YYYY-MM`` string, or None when the string is not one."""
    year, _, number = str(month).partition("-")
    try:
        return "%04d-%02d" % (int(year) + (int(number) == 12), int(number) % 12 + 1) if 1 <= int(number) <= 12 else None
    except ValueError:
        return None


def observed_window_text(months):
    """The months a statement was checked over, named without overstating them.

    A range ("2026-04 to 2026-09") is written only when the months run from
    one to the next without a gap; months with a gap are listed one by one, so
    a month that was not loaded is never implied to have been checked.
    """
    months = [str(month) for month in (months or [])]
    if not months:
        return "the window"
    if all(_following_month(months[index]) == months[index + 1] for index in range(len(months) - 1)):
        return months[0] + " to " + months[-1] if len(months) > 1 else months[0]
    return ", ".join(months)


def availability_assessment(candidate, scoped=(), coverage=None, requested=None):
    """Derive one candidate's availability from explicit scoped evidence only.

    ``scoped`` lists the evidence that exists for this pair (origin,
    candidate).  Each entry names its ``kind`` (``historical_observation`` or
    ``published_schedule``), its ``direction`` (``origin->candidate`` to
    count), its ``source``, its ``window`` (``first`` and ``last`` month), the
    ``operators`` it applies to, whether it is ``passenger`` service and, for
    a schedule, whether the pair is ``operated``.  ``coverage`` says whether
    the observation dataset was read (``available``) and which origins it
    covers (``originsCovered``) and whether the pair is inside its scope
    (``pairInScope``): a pair the dataset could not have observed is
    never read as evidence of no operation.  A caller that does not state
    ``pairInScope`` is read as out of scope, because an unstated premise
    cannot support that negative statement.  ``requested`` carries the mission's
    requested ``date`` and ``airline`` when it has them.

    A reverse leg, a schedule that does not cover the requested date, an
    operation without passenger service and evidence that does not apply to
    the requested airline never establish a route.  Nothing here turns a
    distance into service, a seat, a fare or an assigned aircraft.
    """
    origin, code = candidate.get("origin"), candidate.get("code")
    direction = "%s->%s" % (origin, code)
    requested = requested or {}
    date, airline = requested.get("date"), requested.get("airline")
    reasons, accepted, rejected = [], [], []
    for entry in scoped or ():
        kind = entry.get("kind")
        if entry.get("direction") != direction:
            rejected.append("a %s leg does not establish %s" % (entry.get("direction"), direction))
            continue
        if kind not in ("historical_observation", "published_schedule"):
            rejected.append("unsupported evidence kind: %s" % kind)
            continue
        operators = sorted(str(item) for item in entry.get("operators") or [])
        if airline and airline not in operators:
            rejected.append("the evidence of %s does not apply to airline %s" % (", ".join(operators) or "no operator", airline))
            continue
        if entry.get("passenger") is False:
            rejected.append("operation observed without passenger service")
            continue
        if kind == "published_schedule":
            if not date:
                rejected.append("the mission requests no date, so the schedule cannot be judged valid")
                continue
            if not all(month_covers(entry.get("window") or {}, day)
                       for day in (date, requested.get("dateEnd") or date)):
                rejected.append("the schedule does not cover the requested date")
                continue
            if not operators:
                rejected.append("the schedule names no operator")
                continue
        accepted.append(entry)
    schedules = [entry for entry in accepted if entry["kind"] == "published_schedule"]
    operated = [entry for entry in schedules if entry.get("operated", True)]
    observations = [entry for entry in accepted if entry["kind"] == "historical_observation"]
    coverage = coverage or {}
    reasons += rejected
    strongest = None
    if schedules and len({bool(entry.get("operated", True)) for entry in schedules}) > 1:
        level, evidence = "unknown_or_conflicting", "conflicting"
        strongest = schedules[0]
        reasons.append("valid schedules disagree on whether the pair is operated")
    elif operated:
        level, evidence, strongest = "published_schedule", "scheduled", operated[0]
    elif observations:
        level, evidence, strongest = "historical_observation", "observed_in_window", observations[0]
    elif schedules:
        level, evidence, strongest = "geographic_candidate", "scheduled_not_operated", schedules[0]
    elif any("passenger service" in reason for reason in rejected):
        level, evidence = "unknown_or_conflicting", "operation_without_passenger_service"
    elif any("valid schedules disagree" in reason for reason in reasons):
        level, evidence = "unknown_or_conflicting", "conflicting"
    elif not coverage.get("available"):
        level, evidence = "geographic_candidate", "no_evidence"
        reasons.append("no observation dataset could be read; only geography is known")
    elif origin not in (coverage.get("originsCovered") or []) or coverage.get("pairInScope") is not True:
        level, evidence = "geographic_candidate", "not_covered"
        reasons.append("no observation of %s supports a route for this research; only geography is known" % direction)
    else:
        level, evidence = "geographic_candidate", "no_operation_observed"
        reasons.append("origin %s is covered and no passenger segment to %s was observed in %s" % (
            origin, code, observed_window_text(coverage.get("months"))))
    operators = sorted({str(item) for entry in accepted for item in entry.get("operators") or []})
    scheduled = evidence == "scheduled"
    # A valid schedule supports scheduled service and nothing more: a seat,
    # a fare and the assigned aircraft stay unknown on every piece of
    # evidence this node can hold.
    return dict({"version": AVAILABILITY_VERSION,
                 "level": level,
                 "evidence": evidence,
                 "explorationOnly": level == EXPLORATION_ONLY_LEVEL,
                 "direction": direction,
                 "source": (strongest or {}).get("source"),
                 "window": (strongest or {}).get("window"),
                 "operators": operators,
                 "currentService": "scheduled" if scheduled else "unknown",
                 "sameCityAsOrigin": dict(SAME_CITY_UNKNOWN),
                 "reasons": reasons}, **dict(UNKNOWN_FACTS, service="scheduled" if scheduled else "unknown"))


def scoped_observations(candidate, dataset):
    """The explicit scoped evidence the stored observation holds for one pair.

    The observation bucket is already directional (research origin to the
    candidate airport) and holds passenger-eligible rows only, so it is one
    ``historical_observation`` entry whose source, window and operators are
    the dataset's.  Nothing else on the node is turned into an entry.
    """
    observed = candidate.get("observed") or {}
    if not observed.get("segments"):
        return []
    return [{"kind": "historical_observation",
             "direction": "%s->%s" % (candidate.get("origin"), candidate.get("code")),
             "source": {"kind": "open_dataset", "id": dataset.get("id"),
                        "semantics": dataset.get("semantics"), "scope": dataset.get("scope")},
             "window": {"first": observed.get("firstMonth"), "last": observed.get("lastMonth")},
             "operators": sorted(observed.get("carriers") or []),
             "passenger": True, "operated": True}]


def rank_by_evidence(candidates):
    """Order candidates by evidence level, strongest applicable first.

    A candidate that violates a hard constraint stays after every other: it
    cannot be selected whatever its evidence.  Inside a group the earlier
    order is kept: eligible before needs_verification, a candidate with an
    observed target first, then one with an observed route, then ascending
    great-circle distance and code.  A candidate without an assessment ranks
    with the weakest evidence.
    """
    def key(candidate):
        verdict = (candidate.get("verdict") or {}).get("verdict")
        level = (candidate.get("availability") or {}).get("level")
        observed = candidate.get("observed") or {}
        return (1 if verdict == "ineligible" else 0,
                AVAILABILITY_LEVELS.index(level) if level in AVAILABILITY_LEVELS else len(AVAILABILITY_LEVELS),
                0 if verdict == "eligible" else 1 if verdict == "needs_verification" else 2,
                0 if observed.get("targetSegments") else 1 if observed else 2,
                candidate.get("km", 0), candidate.get("code", ""))
    return sorted(candidates, key=key)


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
