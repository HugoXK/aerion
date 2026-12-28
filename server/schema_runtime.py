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


# An IANA zone name has at most three segments and each one starts with a
# letter. A "+" is allowed only where the IANA database itself writes one
# ("Etc/GMT+8"), so an offset such as "UTC+8" is refused instead of being
# stored as a zone: this archive records a name someone stated, never an
# offset it would have to interpret.
_ZONE_NAME = re.compile(r"[A-Za-z][A-Za-z0-9_-]*(?:/[A-Za-z][A-Za-z0-9_+-]*){0,2}")
_ZONE_WITH_PLUS = re.compile(r"Etc/GMT[+-][0-9]{1,2}")


def _is_zone_name(value):
    if not _ZONE_NAME.fullmatch(value):
        return False
    return "+" not in value or _ZONE_WITH_PLUS.fullmatch(value) is not None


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
    # A clock time as the traveller or a source wrote it, local to the airport
    # it belongs to. "8:30" is stored as "08:30"; seconds, a 24th hour and a
    # zone offset are not a clock time this archive can state.
    if kind == "time":
        value = _text(path, raw, rule, required)
        if value is None:
            return None
        match = re.fullmatch(r"([0-9]{1,2}):([0-9]{2})", value)
        if not match or int(match.group(1)) > 23 or int(match.group(2)) > 59:
            raise _field_error(path, "time", path + " must be a HH:MM clock time")
        return "%02d:%s" % (int(match.group(1)), match.group(2))
    # An IANA zone name, stored only when someone stated it. The shape is
    # checked; the name is not looked up, because the repository has no zone
    # table and nothing in this build derives an instant from a zone.
    if kind == "zone":
        value = _text(path, raw, rule, required)
        if value is None:
            return None
        if not _is_zone_name(value):
            raise _field_error(path, "zone", path + " must be an IANA time zone name")
        return value
    if kind == "sha256":
        value = _text(path, raw, {"min": 64, "max": 64}, required)
        if value is None:
            return None
        digest = value.lower()
        if not re.fullmatch(r"[0-9a-f]{64}", digest):
            raise _field_error(path, "sha256", path + " must be a SHA-256 digest")
        return digest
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
    if kind == "boolean":
        if raw is None:
            if required:
                raise _field_error(path, "required", path + " is required")
            return None
        if not isinstance(raw, bool):
            raise _field_error(path, "boolean", path + " must be true or false")
        return raw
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
    if name == "flight" and result.get("arrivalDate") and result.get("date"):
        # An arrival date is stated only when the leg lands on another day. One
        # that repeats the departure date says nothing a missing field does not,
        # and one before it is a typo rather than a fact to store.
        if result["arrivalDate"] < result["date"]:
            raise _field_error("arrivalDate", "before_departure", "arrivalDate must not be before date")
        if result["arrivalDate"] == result["date"]:
            result.pop("arrivalDate", None)
    if name == "mission":
        if result.get("category") == "airport":
            if not result.get("airport"):
                raise _field_error("airport", "required", "airport missions need an airport")
            if result.get("target") != 1:
                raise _field_error("target", "airport_target", "airport missions target exactly one airport")
        else:
            result.pop("airport", None)
    if name == "entityFact" and result.get("validFrom") and result.get("validTo") and result["validTo"] < result["validFrom"]:
        raise _field_error("validTo", "before_valid_from", "validTo must not be before validFrom")
    return result


# The two facts a leg carries beside the traveller's own status: what happened
# to the flight (occurrence) and whether the traveller was on it (experience).
# schema.derived.statusFacts is the single table that maps one to the other, so
# the migration, the runtime and the JavaScript mirror can never disagree.
STATUS_FACTS = SCHEMA.get("derived", {}).get("statusFacts", {})


def facts_for(status):
    return STATUS_FACTS.get(status) or STATUS_FACTS.get("unknown") or {
        "occurrence": "unknown", "experience": "unconfirmed"}


def _apply_facts(flight):
    """Fill the facts a record leaves open. A stated fact is never overwritten:
    derivation is a default, never a correction."""
    facts = facts_for(flight.get("status"))
    for key in ("occurrence", "experience"):
        if not _present(flight.get(key)):
            flight[key] = facts[key]
    return flight


def normalize_flight(value, airports=None, generate_id=False, now=None, derive_facts=True):
    flight = _normalize_record("flight", value, airports, generate_id)
    if derive_facts:
        _apply_facts(flight)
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


def normalize_draft(value, now=None):
    """A draft is an unconfirmed memory: no date, no airports, no flight number.
    Normalising it never moves a timestamp — updatedAt is written by the caller
    that edits the draft, which keeps a re-read of the archive byte-stable. A
    structured draft also carries its provenance: one span per extracted field,
    naming the artefact and the offsets it was read from."""
    draft = _normalize_record("draft", value, None, True)
    at = (now or dt.datetime.now(dt.timezone.utc)).isoformat()
    draft.setdefault("createdAt", at)
    draft.setdefault("updatedAt", at)
    raw_spans = value.get("provenance")
    if isinstance(raw_spans, list):
        if len(raw_spans) > SCHEMA["draft"]["fields"]["provenance"]["max"]:
            raise SchemaError("archive_limit", "Too many provenance spans in a draft")
        spans = []
        for index, span in enumerate(raw_spans):
            row = _normalize_record("draftSpan", span)
            if row["end"] < row["start"]:
                raise _field_error("provenance.%d" % index, "span", "A provenance span ends before it starts")
            spans.append(row)
        draft["provenance"] = spans
    else:
        draft.pop("provenance", None)
    return draft


def normalize_evidence(value):
    return _normalize_record("evidence", value)


# A change set is a proposal, never a fact: it says what a leg could become and
# names the revision the proposal was computed against. Normalising it never
# moves a timestamp and never touches the ledger.
CHANGE_META = frozenset({"revision", "updatedAt", "mergeLog", "source", "createdAt"})


def normalize_change_set(value, now=None):
    change_set = _normalize_record("changeSet", value, None, True)
    at = (now or dt.datetime.now(dt.timezone.utc)).isoformat()
    change_set.setdefault("createdAt", at)
    change_set.setdefault("updatedAt", at)
    raw_items = value.get("items")
    if not isinstance(raw_items, list) or not raw_items:
        raise SchemaError("change_without_items", "A change set needs at least one item")
    if len(raw_items) > SCHEMA["changeSet"]["fields"]["items"]["max"]:
        raise SchemaError("archive_limit", "Too many items in a change set")
    flight_fields = SCHEMA["flight"]["fields"]
    max_changes = SCHEMA["changeItem"]["fields"]["changes"]["max"]
    items = []
    for index, item in enumerate(raw_items):
        normalized = _normalize_record("changeItem", item)
        raw_changes = item.get("changes")
        if not isinstance(raw_changes, list) or not raw_changes:
            raise SchemaError("change_item_empty", "Change item %d states no field change" % index,
                              {"item": index})
        if len(raw_changes) > max_changes:
            raise SchemaError("archive_limit", "Too many field changes in an item")
        changes = []
        for change in raw_changes:
            field_change = _normalize_record("fieldChange", change)
            name = field_change["field"]
            path = "items.%d.%s" % (index, name)
            if name not in flight_fields:
                raise _field_error(path, "field", "Unknown flight field " + name)
            if name in CHANGE_META or (name == "id" and normalized.get("legId")):
                raise _field_error(path, "meta", name + " is not a field a change set may propose")
            changes.append(field_change)
        normalized["changes"] = changes
        # A leg is named together with the revision the diff was computed
        # against: without it the compare-and-swap at commit time has nothing
        # to compare to.
        if normalized.get("legId") and not normalized.get("base"):
            raise SchemaError("change_base_required",
                              "Change item %d names a leg without its revision" % index, {"item": index})
        if not normalized.get("legId"):
            normalized.pop("base", None)
        items.append(normalized)
    change_set["items"] = items
    raw_conflicts = value.get("conflicts")
    if isinstance(raw_conflicts, list):
        limit = SCHEMA["changeSet"]["fields"]["conflicts"]["max"]
        conflicts = [_normalize_record("changeConflict", entry) for entry in raw_conflicts[:limit]]
        if conflicts:
            change_set["conflicts"] = conflicts
        else:
            change_set.pop("conflicts", None)
    else:
        change_set.pop("conflicts", None)
    return change_set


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


def is_confirmed(flight):
    """The one gate behind every collection: a passenger experience the ledger
    can prove — the traveller confirmed they were on the leg, or an artefact
    names them. A leg that carries no experience yet (a v3 row read before the
    migration) falls back to the traveller's own status, which is exactly what
    the migration derives the experience from."""
    flight = flight or {}
    experience = flight.get("experience")
    if experience:
        return experience in ("confirmed_by_traveller", "evidenced")
    return flight.get("status") in ("flown", "diverted")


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
    # A field a newer version added to the records of one collection. A build
    # that predates the version would drop it silently, so the export leaves it
    # out on purpose.
    if step["op"] == "collectionDrop":
        rows = archive.get(step["collection"])
        if isinstance(rows, list):
            for row in rows:
                if _object(row):
                    for key in step["keys"]:
                        row.pop(key, None)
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
        elif step["op"] == "factsFromStatus":
            # v3 -> v4: a leg becomes an occurrence plus a passenger experience.
            # A leg that already states either keeps what it states, so the step
            # is lossless and idempotent.
            _apply_facts(flight)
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


def downgrade_archive(value, now=None, to=1):
    if not _object(value) or isinstance(value.get("version"), bool) or not isinstance(value.get("version"), int):
        raise SchemaError("invalid_version", "Archive version must be a positive integer")
    # `to` is the oldest shape the caller can read. Exporting for an older build
    # stops there: v4 -> v3 drops the v4-only facts and collections, which is
    # what makes the file loadable by a build that has never heard of them.
    if isinstance(to, bool) or not isinstance(to, int) or to < 1 or to > value["version"]:
        raise SchemaError("invalid_version", "Cannot downgrade v%s to v%s" % (value["version"], to))
    archive = copy.deepcopy(value)
    today = _today(now)
    current = archive["version"]
    while current > to:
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
    # A wish is an intention, never evidence: it is stored, exported and synced
    # like the rest of the archive, and its achieved state is always derived
    # from confirmed legs at read time. The collection is optional in the
    # contract, so an archive without one normalises to an empty wishlist.
    def collection(key, limit):
        raw = archive.get(key, [])
        if not isinstance(raw, list):
            raise SchemaError("invalid_archive", key + " must be an array")
        if len(raw) > limit:
            raise SchemaError("archive_limit", "Too many " + key)
        return raw

    wishes = []
    wish_ids = set()
    for row in collection("wishes", LIMITS["wishes"]):
        wish = _normalize_record("wish", row, None, True)
        if wish["id"] in wish_ids:
            raise SchemaError("duplicate_wish_id", "Duplicate wish id " + wish["id"], {"id": wish["id"]})
        wish_ids.add(wish["id"])
        wishes.append(wish)

    audit = []
    raw_audit = archive.get("audit")
    if isinstance(raw_audit, list):
        limit = SCHEMA["archive"]["fields"]["audit"]["max"]
        for entry in raw_audit[-limit:]:
            try:
                audit.append(_normalize_record("audit", entry))
            except SchemaError:
                continue

    # Artefacts are the evidence records: an assertion may only cite what the
    # same archive holds, so they are normalised before anything that cites
    # them. The bytes never live here, only what identifies them.
    artifacts = []
    artifact_ids = set()
    for row in collection("artifacts", LIMITS["artifacts"]):
        artifact = _normalize_record("artifact", row)
        if artifact["id"] in artifact_ids:
            raise SchemaError("duplicate_artifact_id", "Duplicate artifact id " + artifact["id"],
                              {"id": artifact["id"]})
        artifact_ids.add(artifact["id"])
        artifacts.append(artifact)

    # A draft is a memory that is not yet a leg. It is stored, edited and
    # deleted like everything else, and it is read by nothing that counts: no
    # denominator, no wall tile, no statistic and no share card ever sees it.
    drafts = []
    draft_ids = set()
    for row in collection("drafts", LIMITS["drafts"]):
        draft = normalize_draft(row, now)
        if draft["id"] in draft_ids:
            raise SchemaError("duplicate_draft_id", "Duplicate draft id " + draft["id"], {"id": draft["id"]})
        draft_ids.add(draft["id"])
        for ident in draft.get("artifactIds") or []:
            if ident not in artifact_ids:
                raise SchemaError("draft_artifact_unknown",
                                  "Draft %s cites unknown evidence record %s" % (draft["id"], ident),
                                  {"id": ident, "draft": draft["id"]})
        # A span is provenance: it must point into an artefact the same archive
        # holds, or it is a claim nobody can check.
        for span in draft.get("provenance") or []:
            if span["artifactId"] not in artifact_ids:
                raise SchemaError("draft_span_unknown_artifact",
                                  "Draft %s cites a span in unknown evidence record %s" % (draft["id"], span["artifactId"]),
                                  {"id": span["artifactId"], "draft": draft["id"]})
        drafts.append(draft)

    # An assertion is the evidence trail for one field. It never changes a field
    # by itself, and it is never accepted without the evidence record it rests
    # on: an assertion nobody can check is a claim, not a trail.
    assertions = []
    assertion_ids = set()
    for row in collection("assertions", LIMITS["assertions"]):
        assertion = _normalize_record("assertion", row)
        if assertion["id"] in assertion_ids:
            raise SchemaError("duplicate_assertion_id", "Duplicate assertion id " + assertion["id"],
                              {"id": assertion["id"]})
        assertion_ids.add(assertion["id"])
        evidence = assertion.get("evidenceIds") or []
        if not evidence:
            raise SchemaError("assertion_without_evidence",
                              "Assertion %s cites no evidence record" % assertion["id"],
                              {"id": assertion["id"]})
        for ident in evidence:
            if ident not in artifact_ids:
                raise SchemaError("assertion_evidence_unknown",
                                  "Assertion %s cites unknown evidence record %s" % (assertion["id"], ident),
                                  {"id": ident, "assertion": assertion["id"]})
        if assertion.get("verdict") == "source_verified" and not assertion.get("contentSha256"):
            raise SchemaError("assertion_digest_required",
                              "Assertion %s is marked verified without a content digest" % assertion["id"],
                              {"id": assertion["id"]})
        assertions.append(assertion)

    # A change set is a proposal, not a record: it stays in the archive until
    # the traveller approves, rejects or clears it, and it is read by nothing
    # that counts. Its evidence must resolve in the same archive, exactly like
    # an assertion's, and its idempotency key is unique so a replay files
    # nothing.
    change_sets = []
    change_set_ids = set()
    change_keys = set()
    for row in collection("changeSets", LIMITS["changeSets"]):
        change_set = normalize_change_set(row, now)
        if change_set["id"] in change_set_ids:
            raise SchemaError("duplicate_change_set_id", "Duplicate change set id " + change_set["id"],
                              {"id": change_set["id"]})
        if change_set["idempotencyKey"] in change_keys:
            raise SchemaError("duplicate_change_key",
                              "Duplicate change set key " + change_set["idempotencyKey"],
                              {"key": change_set["idempotencyKey"]})
        change_set_ids.add(change_set["id"])
        change_keys.add(change_set["idempotencyKey"])
        for item in change_set["items"]:
            for ident in item.get("evidenceIds") or []:
                if ident not in artifact_ids:
                    raise SchemaError("change_evidence_unknown",
                                      "Change set %s cites unknown evidence record %s" % (change_set["id"], ident),
                                      {"id": ident, "changeSet": change_set["id"]})
            # An item proposed from a structured draft names it, so the draft
            # can be marked promoted once the leg is written. The draft must be
            # here too.
            draft_id = item.get("draftId")
            if draft_id and draft_id not in draft_ids:
                raise SchemaError("change_draft_unknown",
                                  "Change set %s proposes an item from unknown draft %s" % (change_set["id"], draft_id),
                                  {"id": draft_id, "changeSet": change_set["id"]})
        change_sets.append(change_set)

    # Personal memory is the traveller's own authorised preference store. It is
    # never a ledger fact: nothing that counts reads it, every item names its
    # source and updatedAt, and a one-off trip item (scope "trip") is kept apart
    # from permanent preferences.
    memory = []
    memory_ids = set()
    for row in collection("memory", LIMITS["memory"]):
        item = _normalize_record("memory", row)
        if item["id"] in memory_ids:
            raise SchemaError("duplicate_memory_id", "Duplicate memory id " + item["id"], {"id": item["id"]})
        memory_ids.add(item["id"])
        memory.append(item)

    # Time-versioned entity facts carry their own validity window and source.
    # A lookup never falls back to a fact outside the leg's date.
    entity_facts = []
    fact_ids = set()
    for row in collection("entityFacts", LIMITS["entityFacts"]):
        fact = _normalize_record("entityFact", row)
        if fact["id"] in fact_ids:
            raise SchemaError("duplicate_entity_fact_id", "Duplicate entity fact id " + fact["id"], {"id": fact["id"]})
        fact_ids.add(fact["id"])
        entity_facts.append(fact)

    # Settings are the traveller's own interface choices and never a ledger
    # fact: nothing that counts reads them. The key is optional, so an archive
    # without one normalises to an empty object, and a value this build cannot
    # read is dropped instead of refusing the archive — a preference must never
    # cost a traveller the ledger.
    settings = {}
    raw_settings = archive.get("settings")
    if raw_settings is not None:
        try:
            settings = _normalize_record("settings", raw_settings)
        except SchemaError:
            settings = {}
    return {"version": SCHEMA_VERSION, "flights": flights, "missions": missions, "wishes": wishes,
            "audit": audit, "drafts": drafts, "assertions": assertions, "artifacts": artifacts,
            "changeSets": change_sets, "memory": memory, "entityFacts": entity_facts, "settings": settings}
