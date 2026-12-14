"""Generic Python runtime for schema/archive.json.

All field names, limits and migration steps come from server/schema_data.py,
which is generated from the same JSON source as the JavaScript runtime.
"""
import copy
import datetime as dt
import json
import re
import uuid
from urllib.parse import urlsplit, urlunsplit

from schema_data import SCHEMA

SCHEMA_VERSION = SCHEMA["version"]
LIMITS = SCHEMA["limits"]
CSV_FIELDS = SCHEMA["csv"]


class SchemaError(Exception):
    def __init__(self, code, message, details=None):
        super().__init__(message)
        self.code = code
        self.details = details or {}
        self.status = 400


def _object(value):
    return isinstance(value, dict)


def _present(value):
    return value is not None and value != ""


def _today(now=None):
    moment = now or dt.datetime.now(dt.timezone.utc)
    return moment.date().isoformat()


def _field_error(path, reason, message=None):
    return SchemaError("invalid_field", message or "Invalid " + path, {"path": path, "reason": reason})


def _is_date(value):
    if not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
        return False
    try:
        return dt.date.fromisoformat(value).isoformat() == value
    except ValueError:
        return False


def _text(path, raw, rule, required):
    if not _present(raw):
        if required:
            raise _field_error(path, "required", path + " is required")
        return None
    if not isinstance(raw, str):
        raise _field_error(path, "type", path + " must be text")
    value = raw.strip()
    if "min" in rule and len(value) < rule["min"]:
        raise _field_error(path, "min", path + " is too short")
    if "max" in rule and len(value) > rule["max"]:
        raise _field_error(path, "max", path + " is too long")
    return value


def _code(path, raw, rule, required):
    value = _text(path, raw, rule, required)
    if value is None:
        return None
    value = value.upper()
    pattern = r"^[A-Z0-9]{%d,%d}$" % (rule["min"], rule["max"])
    if not re.fullmatch(pattern, value):
        raise _field_error(path, "code", path + " must be %d-%d letters or digits" % (rule["min"], rule["max"]))
    return value


def _normalize_url(path, raw, rule, required):
    value = _text(path, raw, dict(rule, max=rule.get("max", 2000)), required)
    if value is None:
        return None
    parts = urlsplit(value)
    if parts.scheme != "https" or not parts.hostname or parts.username or parts.password:
        raise _field_error(path, "url", path + " must be a public HTTPS URL without credentials")
    path_part = parts.path or "/"
    return urlunsplit((parts.scheme, parts.netloc.lower(), path_part, parts.query, parts.fragment))


def _datetime_ok(value):
    try:
        dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
        return True
    except ValueError:
        return False


def _normalize_value(path, rule, raw, required, airports=None, generate_id=False):
    kind = rule["type"]
    key = path.split(".")[-1]
    if kind == "text":
        if key == "id" and not _present(raw) and generate_id:
            return str(uuid.uuid4())
        return _text(path, raw, rule, required)
    if kind == "code":
        return _code(path, raw, rule, required)
    if kind == "date":
        value = _text(path, raw, rule, required)
        if value is not None and not _is_date(value):
            raise _field_error(path, "date", path + " must be a real YYYY-MM-DD date")
        return value
    if kind == "datetime":
        value = _text(path, raw, rule, required)
        if value is not None and not _datetime_ok(value):
            raise _field_error(path, "datetime", path + " must be an ISO timestamp")
        return value
    if kind == "url":
        return _normalize_url(path, raw, rule, required)
    if kind == "airport":
        value = _code(path, raw, {"min": 3, "max": 3}, required)
        if value is None:
            return None
        # Airport codes are only ever accepted against the airport table; a
        # caller without one gets an explicit error, never an unvalidated code.
        if airports is None:
            raise SchemaError("airport_table_required",
                              "Airport codes can only be validated against the airport table",
                              {"code": value})
        if not re.fullmatch(r"[A-Z]{3}", value) or value not in airports:
            raise _field_error(path, "airport", path + " is not a known airport")
        return value
    if kind == "enum":
        if not _present(raw):
            if "default" in rule:
                return rule["default"]
            if required:
                raise _field_error(path, "required", path + " is required")
            return None
        if raw not in rule["values"]:
            raise _field_error(path, "enum", path + " has an unsupported value")
        return raw
    if kind == "int":
        if not _present(raw):
            if "default" in rule:
                return rule["default"]
            if required:
                raise _field_error(path, "required", path + " is required")
            return None
        if isinstance(raw, bool):
            raise _field_error(path, "int", path + " is outside %s-%s" % (rule["min"], rule["max"]))
        value = int(raw) if isinstance(raw, str) and re.fullmatch(r"-?\d+", raw.strip()) else raw
        if not isinstance(value, int) or value < rule["min"] or value > rule["max"]:
            raise _field_error(path, "int", path + " is outside %s-%s" % (rule["min"], rule["max"]))
        return value
    if kind == "array":
        if not isinstance(raw, list):
            if required:
                raise _field_error(path, "array", path + " must be an array")
            return None
        return raw
    if kind == "stringArray":
        if not _present(raw):
            if required:
                raise _field_error(path, "required", path + " is required")
            return None
        if not isinstance(raw, list):
            raise _field_error(path, "array", path + " must be an array")
        if len(raw) > rule["max"]:
            raise _field_error(path, "array", path + " has too many items")
        return [_text(path + "." + str(index), item, {"max": 500}, True) for index, item in enumerate(raw)]
    if kind == "object":
        if not _present(raw):
            if required:
                raise _field_error(path, "required", path + " is required")
            return None
        if not _object(raw):
            raise _field_error(path, "object", path + " must be an object")
        return copy.deepcopy(raw)
    if kind == "source":
        if not _present(raw):
            return None
        if isinstance(raw, str):
            return {"kind": "import", "ref": raw[:200]}
        return _normalize_record("source", raw)
    raise SchemaError("invalid_schema", "Unknown field type " + kind)


def _normalize_record(name, value, airports=None, generate_id=False):
    if not _object(value):
        raise SchemaError("invalid_record", name + " must be an object")
    definition = SCHEMA.get(name)
    if definition is None:
        raise SchemaError("invalid_schema", "Unknown contract " + name)
    source = dict(value)
    for alias, canonical in definition.get("aliases", {}).items():
        if not _present(source.get(canonical)) and _present(source.get(alias)):
            source[canonical] = source[alias]
    required = set(definition["required"])
    result = {}
    for key, rule in definition["fields"].items():
        normalized = _normalize_value(key, rule, source.get(key), key in required, airports, generate_id)
        if normalized is not None:
            result[key] = normalized
    if name == "flight" and result.get("from") == result.get("to"):
        raise _field_error("to", "same_airport", "from and to must differ")
    if name == "mission":
        if result.get("category") == "airport":
            if not result.get("airport"):
                raise _field_error("airport", "required", "airport missions need an airport")
            if result.get("target") != 1:
                raise _field_error("target", "airport_target", "airport missions target exactly one airport")
        else:
            result.pop("airport", None)
    return result


def normalize_flight(value, airports=None, generate_id=False, now=None):
    flight = _normalize_record("flight", value, airports, generate_id)
    if not flight.get("source"):
        flight["source"] = {"kind": "user"}
    raw_log = value.get("mergeLog")
    if isinstance(raw_log, list):
        limit = SCHEMA["flight"]["fields"]["mergeLog"]["max"]
        entries = []
        for item in raw_log[-limit:]:
            try:
                entries.append(_normalize_record("merge", item))
            except SchemaError:
                continue
        if entries:
            flight["mergeLog"] = entries
        else:
            flight.pop("mergeLog", None)
    else:
        flight.pop("mergeLog", None)
    if generate_id:
        at = (now or dt.datetime.now(dt.timezone.utc)).isoformat()
        flight.setdefault("createdAt", at)
        flight.setdefault("updatedAt", at)
    return flight


def normalize_source(value):
    return _normalize_value("source", {"type": "source"}, value, True)


def normalize_evidence(value):
    return _normalize_record("evidence", value)


def normalize_mission(value, airports=None):
    mission = _normalize_record("mission", value, airports, True)
    runs = value.get("runs")
    normalized_runs = []
    if isinstance(runs, list):
        limit = SCHEMA["mission"]["fields"]["runs"]["max"]
        for run in runs[-limit:]:
            try:
                normalized_runs.append(_normalize_record("run", run))
            except SchemaError:
                continue
    mission["runs"] = normalized_runs
    evidence = value.get("evidence")
    if isinstance(evidence, list):
        limit = SCHEMA["mission"]["fields"]["evidence"]["max"]
        mission["evidence"] = [normalize_evidence(item) for item in evidence[-limit:]]
    else:
        mission["evidence"] = []
    return mission


def normalize_agent_result(value):
    if not _object(value):
        raise SchemaError("invalid_record", "agentResult must be an object")
    definition = SCHEMA["agentResult"]
    required = set(definition["required"])
    result = {}
    for key, rule in definition["fields"].items():
        if rule["type"] == "array":
            raw = value.get(key)
            if not isinstance(raw, list):
                raise _field_error(key, "array", key + " must be an array")
            if len(raw) > rule["max"]:
                raise _field_error(key, "array", key + " has too many items")
            result[key] = [_normalize_record(rule["item"], item) for item in raw]
        else:
            normalized = _normalize_value(key, rule, value.get(key), key in required)
            if normalized is not None:
                result[key] = normalized
    return result


def flight_key(flight):
    keys = SCHEMA["flight"]["identity"] if _present(flight.get("flightNumber")) else SCHEMA["flight"]["identityFallback"]
    return "|".join(str(flight.get(key) or "").upper() for key in keys)


def _apply_step(archive, step, today):
    # Archive-level steps run before the flight loop: they add or remove a
    # whole collection, so they must never be applied row by row.
    if step["op"] == "archiveDefault":
        for key, value in step["values"].items():
            if not _present(archive.get(key)):
                archive[key] = copy.deepcopy(value)
        return archive
    if step["op"] == "archiveDrop":
        for key in step["keys"]:
            archive.pop(key, None)
        return archive
    flights = archive.get("flights") if isinstance(archive.get("flights"), list) else []
    for flight in flights:
        if not _object(flight):
            continue
        if step["op"] == "copy":
            if not _present(flight.get(step["to"])) and _present(flight.get(step["from"])):
                flight[step["to"]] = flight[step["from"]]
        elif step["op"] == "rename":
            if not _present(flight.get(step["to"])) and _present(flight.get(step["from"])):
                flight[step["to"]] = flight[step["from"]]
            flight.pop(step["from"], None)
        elif step["op"] == "drop":
            for key in step["keys"]:
                flight.pop(key, None)
        elif step["op"] == "statusFromDate":
            if not _present(flight.get("status")) and _is_date(flight.get("date")):
                flight["status"] = "flown" if flight["date"] <= today else "scheduled"
        elif step["op"] == "source":
            if not _present(flight.get("source")):
                flight["source"] = {"kind": step["kind"], **({"ref": step["ref"]} if step.get("ref") else {})}
        elif step["op"] == "default":
            for key, default in step["values"].items():
                if not _present(flight.get(key)):
                    flight[key] = default
        else:
            raise SchemaError("invalid_schema", "Unknown migration op " + step["op"])
    return archive


def migrate_archive(value, now=None):
    if not _object(value):
        raise SchemaError("invalid_record", "Archive must be an object")
    version = value.get("version")
    if isinstance(version, bool) or not isinstance(version, int) or version < 1:
        raise SchemaError("invalid_version", "Archive version must be a positive integer", {"version": version})
    if version > SCHEMA_VERSION:
        raise SchemaError(
            "unsupported_future_version",
            "Archive schema v%d is newer than this build (v%d). See docs/MIGRATIONS.md." % (version, SCHEMA_VERSION),
            {"version": version, "supported": SCHEMA_VERSION},
        )
    archive = copy.deepcopy(value)
    today = _today(now)
    current = version
    while current < SCHEMA_VERSION:
        migration = SCHEMA["migrations"].get(str(current))
        if not migration:
            raise SchemaError("missing_migration", "No migration from v%d to v%d" % (current, current + 1))
        for step in migration["up"]:
            _apply_step(archive, step, today)
        current += 1
        archive["version"] = current
    return archive


def downgrade_archive(value, now=None):
    if not _object(value) or isinstance(value.get("version"), bool) or not isinstance(value.get("version"), int):
        raise SchemaError("invalid_version", "Archive version must be a positive integer")
    archive = copy.deepcopy(value)
    today = _today(now)
    current = archive["version"]
    while current > 1:
        migration = SCHEMA["migrations"].get(str(current - 1))
        if not migration or not migration.get("down"):
            raise SchemaError("missing_migration", "No downgrade from v%d to v%d" % (current, current - 1))
        for step in migration["down"]:
            _apply_step(archive, step, today)
        current -= 1
        archive["version"] = current
    return archive


def normalize_archive(value, airports=None, now=None):
    if not _object(value):
        raise SchemaError("invalid_record", "Archive must be an object")
    archive = migrate_archive(value, now)
    flights_raw = archive.get("flights")
    missions_raw = archive.get("missions")
    if not isinstance(flights_raw, list):
        raise SchemaError("invalid_archive", "flights must be an array")
    if not isinstance(missions_raw, list):
        raise SchemaError("invalid_archive", "missions must be an array")
    if len(flights_raw) > LIMITS["flights"]:
        raise SchemaError("archive_limit", "Too many flights")
    if len(missions_raw) > LIMITS["missions"]:
        raise SchemaError("archive_limit", "Too many missions")

    flights = []
    ids = set()
    keys = set()
    for row in flights_raw:
        flight = normalize_flight(row, airports, False)
        if flight["id"] in ids:
            raise SchemaError("duplicate_flight_id", "Duplicate flight id " + flight["id"], {"id": flight["id"]})
        key = flight_key(flight)
        if key in keys:
            raise SchemaError("duplicate_flight", "Duplicate flight " + key, {"key": key})
        ids.add(flight["id"])
        keys.add(key)
        flights.append(flight)

    missions = []
    mission_ids = set()
    for row in missions_raw:
        mission = normalize_mission(row, airports)
        if mission["id"] in mission_ids:
            raise SchemaError("duplicate_mission_id", "Duplicate mission id " + mission["id"], {"id": mission["id"]})
        mission_ids.add(mission["id"])
        missions.append(mission)
    audit = []
    raw_audit = archive.get("audit")
    if isinstance(raw_audit, list):
        limit = SCHEMA["archive"]["fields"]["audit"]["max"]
        for entry in raw_audit[-limit:]:
            try:
                audit.append(_normalize_record("audit", entry))
            except SchemaError:
                continue
    # A wish is an intention, never evidence: it is stored, exported and synced
    # like the rest of the archive, and its achieved state is always derived
    # from confirmed legs at read time. The collection is optional in the
    # contract, so an archive without one normalises to an empty wishlist.
    wishes_raw = archive.get("wishes", [])
    if not isinstance(wishes_raw, list):
        raise SchemaError("invalid_archive", "wishes must be an array")
    if len(wishes_raw) > LIMITS["wishes"]:
        raise SchemaError("archive_limit", "Too many wishes")
    wishes = []
    wish_ids = set()
    for row in wishes_raw:
        wish = _normalize_record("wish", row, None, True)
        if wish["id"] in wish_ids:
            raise SchemaError("duplicate_wish_id", "Duplicate wish id " + wish["id"], {"id": wish["id"]})
        wish_ids.add(wish["id"])
        wishes.append(wish)
    return {"version": SCHEMA_VERSION, "flights": flights, "missions": missions, "wishes": wishes, "audit": audit}
