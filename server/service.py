"""Aerion local workspace service. Author: HugoXK. Python standard library only."""
import argparse
import contextlib
import datetime as dt
import gzip
import hashlib
import flight_facts
import ipaddress
import json
import math
import os
import re
from collections import OrderedDict
from pathlib import Path
import secrets
import shutil
import sqlite3
import threading
import time
import uuid
import zipfile

try:
    import fcntl
except ImportError:  # pragma: no cover - Windows
    fcntl = None
from email.utils import format_datetime, parsedate_to_datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, unquote, parse_qs
import audit as audit_policy
import oauth_state
from schema_runtime import SCHEMA_VERSION, SchemaError, is_confirmed, normalize_archive
from admin_auth import AdminAuth, AdminAuthError, UNIDENTIFIED
from operator_credentials import CredentialStore, scope_for
from agent_result import AgentResultError, build_agent_result
from artefacts import (ARTEFACT_ID, EXPORT_TYPES, MAX_BYTES, PRODUCT_MAX_BYTES, SHA256, ArtefactError,
                       ArtefactStore, StagedPackages, _chunked, _exact, _volume_free, check_package, export_manifest,
                       purge_tenant, validate_content_type, write_package)
from aviation_tools import AviationToolRegistry, ToolError
from goal_planner import PlanError, plan_goal
import acceptance_report
import provider_spend
from net_guard import RateLimiter, UnsafeURLError, validate_https_url
from oplog import emit
from metrics import Metrics, route_label
from metrics_history import MetricsHistory, parse_window
from readiness import Readiness
from github_auth import (CALLBACK_PATH as GITHUB_CALLBACK, CODE as GITHUB_CODE, START_PATH as GITHUB_START,
                         STATE as GITHUB_STATE, STATE_TTL as GITHUB_STATE_TTL, GitHubAuth, GitHubError,
                         nonce_cookie_name as GITHUB_NONCE_COOKIE)
from local_model import LocalModel, LocalModelError
from agent_history import AgentHistory, run_key
from agent_policy import ApprovalPolicy, registry_resolver
from inference_adapter import AdapterError, InferenceAdapter
from research_runtime import TOOL_SPECS
from capture_model import extract as extract_capture
from itinerary_mail import preview as ticket_text
from mission import (
    MissionError,
    adaptive_evidence_windows,
    annotate_claims,
    availability_assessment,
    build_claims,
    brief_digest,
    candidate_verdict,
    canonical_json,
    compare_replan,
    compile_mission,
    confirmed_visited,
    constraint_checks,
    constraint_mutations,
    constraint_value,
    eligibility,
    explain_blocker,
    plan_mission,
    rank_by_evidence,
    scoped_observations,
    validate_mission,
)
from tenancy import Exported, Registry, TenancyError, SESSION_TTL, require as require_role
from sync import SyncError, SyncStore
from circle import CircleError, CircleStore
from billing import BillingError, BillingStore
from workflow_runtime import (
    LOCAL_TENANT,
    WorkflowError,
    WorkflowRuntime,
    ensure_schema as ensure_workflow_schema,
    principal_tenant,
)
from agent_team import AgentTeam, ensure_schema as ensure_agent_schema
from sentinel import (SentinelError, SentinelService, ensure_schema as ensure_sentinel_schema,
                      validate_vapid_subject)
from reports import ReportError, ReportStore, parts as report_parts, report_session_key
import rate_limits
from rate_limits import RateLimitError, RateLimits
from research_runtime import (
    ApprovalRequired,
    Deadline,
    ResearchTimeout,
    RuntimeErrorBase,
    ToolBudgetExhausted,
    ToolNotAllowed,
    ToolRegistry,
    retry_delay,
)

ROOT = Path(__file__).resolve().parents[1]
DATA_SOURCES = ROOT / "data/sources"
CAPABILITIES = ("entities", "observed", "scheduled", "price")

def _load_airports():
    rows = json.loads((ROOT / "data/airports.json").read_text())
    retired = ROOT / "data/airports.retired.json"
    if retired.is_file():
        active = {row[0] for row in rows}
        for entry in json.loads(retired.read_text()):
            row = entry if isinstance(entry, list) else entry.get("row")
            if row and row[0] not in active:
                rows.append(row)
    return {row[0]: row for row in rows}

AIRPORTS = _load_airports()
EMPTY = {"version": SCHEMA_VERSION, "flights": [], "missions": [], "wishes": [],
         "drafts": [], "assertions": [], "artifacts": [], "changeSets": [], "settings": {}}

def build_coverage(directory=None, generated_at=None):
    """Region x capability matrix derived only from source manifests."""
    directory = Path(directory) if directory is not None else DATA_SOURCES
    regions = {}
    datasets = []
    for path in sorted(directory.glob("*.json")):
        manifest = json.loads(path.read_text())
        declared = []
        for entry in manifest.get("coverage") or []:
            region = entry.get("region")
            if not region:
                continue
            bucket = regions.setdefault(region, {"region": region, "cells": {}})
            capabilities = []
            for item in entry.get("capabilities") or []:
                capability = item if isinstance(item, str) else item.get("capability")
                status = "covered" if isinstance(item, str) else item.get("status")
                capabilities.append({"capability": capability, "status": status})
                if status not in ("covered", "unknown"):
                    continue
                bucket["cells"][capability] = {
                    "status": status,
                    "datasetId": manifest.get("id"),
                    "datasetVersion": manifest.get("version"),
                    "contentSha256": manifest.get("contentSha256"),
                    "updatedAt": manifest.get("lastSuccessAt"),
                    "count": manifest.get("rowCount"),
                }
            declared.append({"region": region, "capabilities": capabilities})
        datasets.append({
            "id": manifest.get("id"),
            "version": manifest.get("version"),
            "rowCount": manifest.get("rowCount"),
            "updatedAt": manifest.get("lastSuccessAt"),
            "contentSha256": manifest.get("contentSha256"),
            "licence": manifest.get("licence"),
            "attribution": manifest.get("attribution"),
            "sourceUrl": manifest.get("sourceUrl"),
            "refreshCadence": manifest.get("refreshCadence"),
            "coverage": declared,
        })
    if not regions:
        regions["global"] = {"region": "global", "cells": {}}
    ordered = sorted(regions.values(), key=lambda region: region["region"])
    for region in ordered:
        for capability in CAPABILITIES:
            region["cells"].setdefault(capability, {"status": "not_covered"})
    datasets.sort(key=lambda item: item["id"] or "")
    summary = {
        "regions": len(ordered),
        "capabilities": len(CAPABILITIES),
        "cells": len(ordered) * len(CAPABILITIES),
        "covered": 0,
        "unknown": 0,
        "notCovered": 0,
        "datasets": len(datasets),
    }
    capability_coverage = [
        {"capability": capability, "covered": 0, "unknown": 0, "notCovered": 0}
        for capability in CAPABILITIES
    ]
    for region in ordered:
        for entry in capability_coverage:
            status = region["cells"][entry["capability"]]["status"]
            if status == "covered":
                entry["covered"] += 1
                summary["covered"] += 1
            elif status == "unknown":
                entry["unknown"] += 1
                summary["unknown"] += 1
            else:
                entry["notCovered"] += 1
                summary["notCovered"] += 1
    stamp = generated_at or dt.datetime.now(dt.timezone.utc).isoformat().replace("+00:00", "Z")
    return {
        "capabilities": list(CAPABILITIES),
        "regions": ordered,
        "generatedAt": stamp,
        "summary": summary,
        "capabilityCoverage": capability_coverage,
        "datasets": datasets,
    }

def build_entities_summary(crosswalk_path=None):
    """Read-only summary of the pinned Wikidata entity pack and crosswalk."""
    index = json.loads((ROOT / "data/entities/index.json").read_text())
    crosswalk_path = crosswalk_path or (ROOT / "data/crosswalk/equipment.json")
    if crosswalk_path.is_file():
        crosswalk = json.loads(crosswalk_path.read_text())
        summary = crosswalk.get("summary")
        rows = [
            {key: row.get(key) for key in ("icao8643", "iataType", "name", "status", "wikidata", "matchedOn", "candidates", "familyCandidates", "reason")}
            for row in crosswalk.get("rows", [])
        ]
    else:
        summary = None
        rows = []
    return {
        "version": index.get("version"),
        "source": index.get("source"),
        "sourceUrl": index.get("sourceUrl"),
        "licence": index.get("licence"),
        "licenceUrl": index.get("licenceUrl"),
        "attribution": index.get("attribution"),
        "retrievedAt": index.get("retrievedAt"),
        "counts": index.get("counts"),
        "labelCoverage": index.get("labelCoverage"),
        "aliasCoverage": index.get("aliasCoverage"),
        "summary": summary,
        "rows": rows,
    }

ENTITY_PACK_FILES = {"airline": "airlines", "airport": "airports", "aircraft": "aircraft"}
_IDENTITY_CACHE = OrderedDict()
_IDENTITY_CACHE_LIMIT = 3
_IDENTITY_LOCK = threading.Lock()

def _identity_meta():
    try:
        return json.loads((ROOT / "data/entities/index.json").read_text())
    except (OSError, ValueError) as error:
        raise DomainError("Entity pack is not readable", 503) from error

def _identity_index(kind):
    """Load one entity pack and index it by stable id, IATA, ICAO and name
    alias. Alias keys are case-folded; explicit code keys are upper-cased."""
    filename = ENTITY_PACK_FILES[kind]
    path = ROOT / f"data/entities/{filename}.json"
    try:
        stamp = (path.stat().st_mtime_ns, path.stat().st_size)
    except OSError as error:
        raise DomainError("Entity pack is not built", 404) from error
    with _IDENTITY_LOCK:
        cached = _IDENTITY_CACHE.get(kind)
        if cached and cached[0] == stamp:
            _IDENTITY_CACHE.move_to_end(kind)
            return cached[1]
    try:
        pack = json.loads(path.read_text())
    except (OSError, ValueError) as error:
        raise DomainError("Entity pack is not readable", 503) from error
    if not isinstance(pack, dict) or pack.get("kind") != kind or not isinstance(pack.get("entities"), list):
        raise DomainError("Entity pack has an unexpected contract", 503)
    index = {"id": {}, "icao": {}, "iata": {}, "alias": {}, "entities": {}}
    for entity in pack["entities"]:
        if not isinstance(entity, dict) or not entity.get("id"):
            raise DomainError("Entity pack has an unexpected contract", 503)
        entity_id = entity["id"]
        index["entities"][entity_id] = entity
        index["id"].setdefault(entity_id.upper(), set()).add(entity_id)
        for field in ("icao", "iata"):
            value = str(entity.get(field) or "").strip().upper()
            if value:
                index[field].setdefault(value, set()).add(entity_id)
        names = entity.get("names") or {}
        aliases = entity.get("aliases") or {}
        for token in {names.get("en", ""), names.get("zh", ""),
                      *(aliases.get("en") or []), *(aliases.get("zh") or [])}:
            token = str(token or "").strip().casefold()
            if token:
                index["alias"].setdefault(token, set()).add(entity_id)
    with _IDENTITY_LOCK:
        _IDENTITY_CACHE[kind] = (stamp, index)
        _IDENTITY_CACHE.move_to_end(kind)
        while len(_IDENTITY_CACHE) > _IDENTITY_CACHE_LIMIT:
            _IDENTITY_CACHE.popitem(last=False)
    return index

def _identity_candidate(entity):
    return {
        "id": entity.get("id"),
        "label": (entity.get("names") or {}).get("en") or "",
        "iata": entity.get("iata"),
        "icao": entity.get("icao"),
    }

def build_identity_resolution(kind, code):
    """Resolve a code or exact name to one canonical entity.

    Resolution is ordered: stable id, ICAO, IATA, then an exact case-folded
    name/alias. Multiple matches are returned as `ambiguous` with candidates;
    no confidence score is invented and a miss stays `unmapped`.
    """
    kind = str(kind or "").strip().lower()
    if kind not in ENTITY_PACK_FILES:
        raise DomainError("kind must be airline, airport or aircraft", 400)
    code = str(code or "").strip()
    if not code:
        raise DomainError("code is required", 400)
    if len(code) > 100:
        raise DomainError("code is too long", 400)
    index = _identity_index(kind)
    target = code.upper()
    folded = code.casefold()
    matched_on = None
    entity_ids = []
    for name, key in (("id", target), ("icao", target), ("iata", target), ("alias", folded)):
        entity_ids = sorted(index[name].get(key, ()))
        if entity_ids:
            matched_on = name
            break
    meta = _identity_meta()
    source = {
        "dataset": "wikidata-entities",
        "version": meta.get("version"),
        "licence": meta.get("licence"),
        "attribution": meta.get("attribution"),
        "retrievedAt": meta.get("retrievedAt"),
    }
    if not entity_ids:
        note = ""
        if kind == "airline" and re.match(r"^[A-Z0-9]{2,3}$", target):
            note = "BTS DOT carrier codes are not ICAO or IATA designators; no match is inferred."
        return {
            "format": "aerion-identity-v1", "kind": kind, "query": code,
            "status": "unmapped", "matchedOn": None, "canonicalId": None,
            "entity": None, "candidates": [], "reason": "not_in_entity_pack",
            "note": note, "source": source,
        }
    candidates = [_identity_candidate(index["entities"][entity_id]) for entity_id in entity_ids]
    if len(entity_ids) > 1:
        return {
            "format": "aerion-identity-v1", "kind": kind, "query": code,
            "status": "ambiguous", "matchedOn": matched_on, "canonicalId": None,
            "entity": None, "candidates": candidates[:20],
            "reason": "multiple_canonical_entities",
            "note": "Several entities share this exact token; pick one by stable id.",
            "source": source,
        }
    entity = index["entities"][entity_ids[0]]
    return {
        "format": "aerion-identity-v1", "kind": kind, "query": code,
        "status": "resolved", "matchedOn": matched_on,
        "canonicalId": entity["id"],
        "entity": {
            "id": entity.get("id"), "kind": entity.get("kind"),
            "iata": entity.get("iata"), "icao": entity.get("icao"),
            "names": entity.get("names") or {}, "aliases": entity.get("aliases") or {},
            "classes": entity.get("classes") or [], "manufacturer": entity.get("manufacturer"),
            "wikidata": "https://www.wikidata.org/wiki/" + str(entity.get("id")),
        },
        "candidates": [], "reason": None, "note": "", "source": source,
    }

class DomainError(Exception):
    def __init__(self, message, status=400, details=None):
        super().__init__(message)
        self.status = status
        # Extra fields of the error response, such as the preview a refusal names (#230).
        self.details = dict(details or {})

def now():
    return dt.datetime.now(dt.timezone.utc).isoformat()

def validate_state(value):
    try:
        return normalize_archive(value, AIRPORTS)
    except SchemaError as error:
        raise DomainError(str(error), 400) from error

def km(a, b):
    lat1, lon1, lat2, lon2 = map(math.radians, [a[2],a[3],b[2],b[3]])
    h = math.sin((lat2-lat1)/2)**2+math.cos(lat1)*math.cos(lat2)*math.sin((lon2-lon1)/2)**2
    return round(6371*2*math.asin(min(1, math.sqrt(h))))

def flight_months(state, limit=120):
    """Month-level aggregates for a passport; never a full date or a route."""
    months = {}
    for flight in state.get("flights") or []:
        if not isinstance(flight, dict):
            continue
        date = str(flight.get("date") or "")
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", date):
            continue
        if not is_confirmed(flight):
            continue
        month = date[:7]
        bucket = months.setdefault(month, {"month": month, "flights": 0, "km": 0})
        bucket["flights"] += 1
        origin, destination = AIRPORTS.get(flight.get("from")), AIRPORTS.get(flight.get("to"))
        if origin and destination:
            bucket["km"] += km(origin, destination)
    ordered = [months[key] for key in sorted(months)][-limit:]
    return ordered


OBSERVATION_DIR = ROOT / "data/observations/bts-t100-intl"
OBSERVATION_INDEX = OBSERVATION_DIR / "index.json"
OBSERVATION_MANIFEST = DATA_SOURCES / "bts-t100-intl.json"
_MONTH_PATTERN = re.compile(r"^\d{4}-(0[1-9]|1[0-2])$")
_CARRIER_PATTERN = re.compile(r"^[A-Z0-9]{2,3}$")
_AIRPORT_PATTERN = re.compile(r"^[A-Z0-9]{3}$")
_VARIANT_PATTERN = re.compile(r"^[A-Z0-9]{3,4}$")
_SERVICE_CLASSES = frozenset({"A", "C", "E", "F", "G", "H", "K", "L", "N", "P", "Q", "R", "V", "Z"})
_OBSERVATION_CACHE = OrderedDict()
_OBSERVATION_CACHE_LIMIT = 4
_OBSERVATION_LOCK = threading.Lock()

def observations_available():
    return OBSERVATION_INDEX.is_file()

def _observation_index():
    try:
        index = json.loads(OBSERVATION_INDEX.read_text())
    except (OSError, ValueError) as error:
        raise DomainError("Observation pack is not readable", 503) from error
    if not isinstance(index, dict):
        raise DomainError("Observation pack has an unexpected contract", 503)
    months = index.get("months")
    if index.get("datasetId") != "bts-t100-intl" or index.get("semantics") != "observed":
        raise DomainError("Observation pack has an unexpected contract", 503)
    if not isinstance(months, list) or not months:
        raise DomainError("Observation pack has no months", 503)
    if any(not isinstance(entry, dict) or not _MONTH_PATTERN.match(str(entry.get("month", ""))) for entry in months):
        raise DomainError("Observation pack has an invalid month index", 503)
    return index

def _observation_manifest():
    try:
        return json.loads(OBSERVATION_MANIFEST.read_text())
    except (OSError, ValueError):
        return {}

def _observation_part(entry, columns):
    """Load one month part, cached by path and mtime. Parts are immutable, and
    the cache is bounded so browsing every month cannot retain the whole pack."""
    path = ROOT / entry["path"]
    try:
        stamp = (path.stat().st_mtime_ns, path.stat().st_size)
    except OSError as error:
        raise DomainError("Observation month is missing", 503) from error
    with _OBSERVATION_LOCK:
        cached = _OBSERVATION_CACHE.get(entry["month"])
        if cached and cached[0] == stamp:
            _OBSERVATION_CACHE.move_to_end(entry["month"])
            return cached[1]
    try:
        part = json.loads(path.read_text())
    except (OSError, ValueError) as error:
        raise DomainError("Observation month is not readable", 503) from error
    if not isinstance(part, dict) or part.get("month") != entry["month"] or part.get("columns") != columns:
        raise DomainError("Observation month has an unexpected shape", 503)
    rows = part.get("rows")
    if not isinstance(rows, list) or any(not isinstance(row, list) or len(row) != len(columns) for row in rows):
        raise DomainError("Observation month has an unexpected shape", 503)
    with _OBSERVATION_LOCK:
        _OBSERVATION_CACHE[entry["month"]] = (stamp, part)
        _OBSERVATION_CACHE.move_to_end(entry["month"])
        while len(_OBSERVATION_CACHE) > _OBSERVATION_CACHE_LIMIT:
            _OBSERVATION_CACHE.popitem(last=False)
    return part

def _yes(value):
    return str(value or "").strip().upper()

def _month_value(value):
    text = str(value or "").strip()
    if not _MONTH_PATTERN.match(text):
        raise DomainError("month must be YYYY-MM", 400)
    return text

def build_observations_months():
    """Available observed months plus the dataset contract. No rows."""
    index = _observation_index()
    manifest = _observation_manifest()
    months = [
        {
            "month": entry["month"],
            "rows": entry["rows"],
            "counts": entry.get("counts"),
            "excluded": entry.get("excluded"),
            "upstream": entry.get("upstream"),
            "contentSha256": entry.get("sha256"),
        }
        for entry in index.get("months", [])
    ]
    return {
        "dataset": {
            "id": index.get("datasetId"),
            "version": index.get("version"),
            "semantics": index.get("semantics"),
            "contentSha256": manifest.get("contentSha256"),
            "source": index.get("source"),
            "columns": index.get("columns"),
            "lookups": index.get("lookups"),
            "crosswalk": index.get("crosswalk"),
        },
        "totals": index.get("totals"),
        "months": months,
    }

def _parse_passenger(passenger):
    if isinstance(passenger, str):
        flag = passenger.strip().lower()
        if flag in ("1", "true", "yes", "on"):
            return True
        if flag in ("", "0", "false", "no", "off"):
            return False
        raise DomainError("passenger must be true or false", 400)
    return bool(passenger)

def _normalise_observation_filters(carrier="", origin="", destination="", variant="", service_class=""):
    filters = {
        "carrier": _yes(carrier), "origin": _yes(origin), "destination": _yes(destination),
        "variant": _yes(variant), "class": _yes(service_class),
    }
    if filters["carrier"] and not _CARRIER_PATTERN.match(filters["carrier"]):
        raise DomainError("carrier must be a 2-3 character code", 400)
    for name in ("origin", "destination"):
        if filters[name] and not _AIRPORT_PATTERN.match(filters[name]):
            raise DomainError(f"{name} must be a three-character airport code", 400)
    if filters["variant"] and filters["variant"] != "UNKNOWN" and not _VARIANT_PATTERN.match(filters["variant"]):
        raise DomainError("variant must be an ICAO designator or UNKNOWN", 400)
    if filters["class"] and filters["class"] not in _SERVICE_CLASSES:
        raise DomainError("class must be a reported BTS service class", 400)
    return filters

def _observation_matches(raw, filters):
    carrier_code, from_code, from_country, to_code, to_country, type_code, config, klass, dep_sched, dep_perf, seats, pax, miles, variant_id = raw
    if filters["carrier"] and carrier_code != filters["carrier"]:
        return False
    if filters["origin"] and from_code != filters["origin"]:
        return False
    if filters["destination"] and to_code != filters["destination"]:
        return False
    if filters["class"] and klass != filters["class"]:
        return False
    if filters["variant"] == "UNKNOWN" and variant_id:
        return False
    if filters["variant"] and filters["variant"] != "UNKNOWN" and variant_id != filters["variant"]:
        return False
    return True

def _observation_selection(month, carrier="", origin="", destination="", variant="", service_class=""):
    """Validate the filter set once and return every matching row with its
    eligibility verdict. Row caps belong to the caller, not to selection."""
    wanted = _month_value(month)
    index = _observation_index()
    entry = next((item for item in index.get("months", []) if item["month"] == wanted), None)
    if entry is None:
        raise DomainError("Observation month is not covered", 404)
    part = _observation_part(entry, index.get("columns") or [])
    filters = _normalise_observation_filters(carrier, origin, destination, variant, service_class)
    selected = []
    for raw in part["rows"]:
        if not _observation_matches(raw, filters):
            continue
        selected.append((raw, eligibility(raw[7], raw[10])))
    return wanted, index, entry, part, selected

def build_observations(month, carrier="", origin="", destination="", variant="", service_class="", limit=200, passenger=False):
    """Filtered observed segments for one month. The month is mandatory: an
    observation without its month would look like a current schedule.

    Every row carries an explicit eligibility verdict. Cargo classes and rows
    with no seats are ineligible; non-scheduled and unknown classes stay
    needs_verification. `passenger=True` returns only eligible rows but still
    reports how many were excluded and why.
    """
    wanted, index, entry, part, selected = _observation_selection(
        month, carrier, origin, destination, variant, service_class)
    carriers = part.get("carriers") or {}
    types = part.get("types") or {}
    try:
        limit = int(limit)
    except (TypeError, ValueError):
        raise DomainError("limit must be an integer", 400) from None
    limit = max(1, min(limit, 500))
    passenger = _parse_passenger(passenger)
    carrier, origin, destination = _yes(carrier), _yes(origin), _yes(destination)
    variant, service_class = _yes(variant), _yes(service_class)
    rows = []
    candidates = 0
    totals = {"matched": 0, "departuresPerformed": 0, "seats": 0, "passengers": 0, "mapped": 0, "unknown": 0}
    eligibility_counts = {"eligible": 0, "needs_verification": 0, "ineligible": 0}
    excluded_counts = {"needs_verification": 0, "ineligible": 0}
    excluded = 0
    carriers_seen, routes_seen = set(), set()
    for raw, row_eligibility in selected:
        carrier_code, from_code, from_country, to_code, to_country, type_code, config, klass, dep_sched, dep_perf, seats, pax, miles, variant_id = raw
        candidates += 1
        eligibility_counts[row_eligibility["verdict"]] += 1
        if passenger and row_eligibility["verdict"] != "eligible":
            excluded += 1
            if row_eligibility["verdict"] in excluded_counts:
                excluded_counts[row_eligibility["verdict"]] += 1
            continue
        totals["matched"] += 1
        totals["departuresPerformed"] += dep_perf
        totals["seats"] += seats
        totals["passengers"] += pax
        if variant_id:
            totals["mapped"] += 1
        else:
            totals["unknown"] += 1
        carriers_seen.add(carrier_code)
        routes_seen.add((from_code, to_code))
        if len(rows) < limit:
            rows.append({
                "observedMonth": wanted,
                "carrier": carrier_code,
                "carrierName": carriers.get(carrier_code, ""),
                "origin": from_code,
                "originCountry": from_country,
                "destination": to_code,
                "destinationCountry": to_country,
                "typeCode": type_code,
                "typeDescription": types.get(type_code, ""),
                "aircraftConfig": config,
                "serviceClass": klass,
                "departuresScheduled": dep_sched,
                "departuresPerformed": dep_perf,
                "seats": seats,
                "passengers": pax,
                "distanceMiles": miles,
                "distanceKm": round(miles * 1.609344),
                "variantId": variant_id,
                "equipmentStatus": "mapped" if variant_id else "unknown_equipment",
                "eligibility": row_eligibility,
            })
    matched = totals["matched"]
    response_totals = {
        "observations": matched,
        "candidates": candidates,
        "carriers": len(carriers_seen),
        "routes": len(routes_seen),
        "departuresPerformed": totals["departuresPerformed"],
        "seats": totals["seats"],
        "passengers": totals["passengers"],
        "loadFactor": (totals["passengers"] / totals["seats"]) if totals["seats"] else None,
        "mapped": totals["mapped"],
        "unknown": totals["unknown"],
        "equipmentRate": (totals["mapped"] / matched) if matched else None,
        "eligibility": eligibility_counts,
        "excluded": excluded,
        "excludedReasons": excluded_counts,
    }
    manifest = _observation_manifest()
    return {
        "dataset": {
            "id": index.get("datasetId"),
            "version": index.get("version"),
            "month": wanted,
            "semantics": index.get("semantics"),
            "contentSha256": manifest.get("contentSha256"),
            "monthSha256": entry.get("sha256"),
            "source": index.get("source"),
        },
        "filters": {
            "carrier": carrier or None,
            "origin": origin or None,
            "destination": destination or None,
            "variant": variant or None,
            "class": service_class or None,
            "passenger": passenger,
        },
        "passengerFilter": {
            "enabled": passenger,
            "excluded": excluded,
            "reasons": excluded_counts,
            "note": "Eligible means scheduled passenger service with reported seats. Class F is a statistical category, not a first-class cabin.",
        },
        "totals": response_totals,
        "rows": rows,
        "truncated": matched > len(rows),
        "limit": limit,
    }

def _ratio(numerator, denominator):
    return (numerator / denominator) if denominator else None

def build_observation_metrics(month, carrier="", origin="", destination="", variant="", service_class="", passenger=False, group_by="carrier", limit=10):
    """Deterministic aggregates over one observed month.

    Every metric is a ratio of reported counts. Seats are capacity reported for
    performed departures, not tickets sold; the response labels both the
    denominator and the scope so a load factor cannot be read as revenue or as a
    current schedule.
    """
    wanted, index, entry, part, selected = _observation_selection(
        month, carrier, origin, destination, variant, service_class)
    carriers = part.get("carriers") or {}
    group_by = str(group_by or "carrier").strip().lower()
    if group_by not in ("carrier", "route", "aircraft"):
        raise DomainError("group_by must be carrier, route or aircraft", 400)
    try:
        limit = int(limit)
    except (TypeError, ValueError):
        raise DomainError("limit must be an integer", 400) from None
    limit = max(1, min(limit, 50))
    passenger = _parse_passenger(passenger)
    carrier, origin, destination = _yes(carrier), _yes(origin), _yes(destination)
    variant, service_class = _yes(variant), _yes(service_class)
    totals = {"observations": 0, "departuresPerformed": 0, "seats": 0, "passengers": 0,
              "mapped": 0, "unknown": 0}
    eligibility_counts = {"eligible": 0, "needs_verification": 0, "ineligible": 0}
    excluded = 0
    carriers_seen, routes_seen = set(), set()
    buckets = {}
    for raw, row_eligibility in selected:
        carrier_code, from_code, from_country, to_code, to_country, type_code, config, klass, dep_sched, dep_perf, seats, pax, miles, variant_id = raw
        eligibility_counts[row_eligibility["verdict"]] += 1
        if passenger and row_eligibility["verdict"] != "eligible":
            excluded += 1
            continue
        if group_by == "carrier":
            key, label = carrier_code, carriers.get(carrier_code, "")
        elif group_by == "route":
            key, label = from_code + "-" + to_code, from_code + " → " + to_code
        else:
            key, label = (variant_id or "UNKNOWN"), (variant_id or "UNKNOWN")
        bucket = buckets.setdefault(key, {
            "key": key, "label": label, "observations": 0,
            "departuresPerformed": 0, "seats": 0, "passengers": 0,
            "mapped": 0, "unknown": 0,
            "originCountry": from_country if group_by == "route" else None,
            "destinationCountry": to_country if group_by == "route" else None,
        })
        bucket["observations"] += 1
        bucket["departuresPerformed"] += dep_perf
        bucket["seats"] += seats
        bucket["passengers"] += pax
        bucket["mapped" if variant_id else "unknown"] += 1
        totals["observations"] += 1
        totals["departuresPerformed"] += dep_perf
        totals["seats"] += seats
        totals["passengers"] += pax
        totals["mapped" if variant_id else "unknown"] += 1
        carriers_seen.add(carrier_code)
        routes_seen.add((from_code, to_code))
    observed = totals["observations"]
    for bucket in buckets.values():
        bucket["loadFactor"] = _ratio(bucket["passengers"], bucket["seats"])
        bucket["seatsPerDeparture"] = _ratio(bucket["seats"], bucket["departuresPerformed"])
        bucket["passengersPerDeparture"] = _ratio(bucket["passengers"], bucket["departuresPerformed"])
        bucket["departuresShare"] = _ratio(bucket["departuresPerformed"], totals["departuresPerformed"])
        bucket["equipmentRate"] = _ratio(bucket["mapped"], bucket["observations"])
    groups = sorted(buckets.values(), key=lambda item: (-item["departuresPerformed"], item["key"]))[:limit]
    series = []
    for item in index.get("months", []):
        counts = item.get("counts") or {}
        series.append({
            "month": item["month"],
            "rows": item.get("rows"),
            "departuresPerformed": counts.get("departuresPerformed"),
            "seats": counts.get("seats"),
            "passengers": counts.get("passengers"),
            "loadFactor": _ratio(counts.get("passengers") or 0, counts.get("seats") or 0),
        })
    manifest = _observation_manifest()
    return {
        "dataset": {
            "id": index.get("datasetId"),
            "version": index.get("version"),
            "month": wanted,
            "semantics": index.get("semantics"),
            "contentSha256": manifest.get("contentSha256"),
            "monthSha256": entry.get("sha256"),
            "source": index.get("source"),
        },
        "filters": {
            "carrier": carrier or None,
            "origin": origin or None,
            "destination": destination or None,
            "variant": variant or None,
            "class": service_class or None,
            "passenger": passenger,
        },
        "groupBy": group_by,
        "totals": {
            "candidates": len(selected),
            "observations": observed,
            "carriers": len(carriers_seen),
            "routes": len(routes_seen),
            "departuresPerformed": totals["departuresPerformed"],
            "seats": totals["seats"],
            "passengers": totals["passengers"],
            "loadFactor": _ratio(totals["passengers"], totals["seats"]),
            "seatsPerDeparture": _ratio(totals["seats"], totals["departuresPerformed"]),
            "passengersPerDeparture": _ratio(totals["passengers"], totals["departuresPerformed"]),
            "mapped": totals["mapped"],
            "unknown": totals["unknown"],
            "equipmentRate": _ratio(totals["mapped"], observed),
            "eligibility": eligibility_counts,
            "excluded": excluded,
        },
        "groups": groups,
        "groupCount": len(buckets),
        "series": series,
        "definitions": {
            "loadFactor": "reported passengers / reported seats for performed departures; not a booking or revenue measure",
            "seatsPerDeparture": "reported seats / performed departures",
            "passengersPerDeparture": "reported passengers / performed departures",
            "departuresShare": "group performed departures / filtered performed departures",
            "equipmentRate": "rows with a mapped ICAO designator / rows in the group",
            "eligible": "scheduled passenger service with reported seats",
            "series": "dataset-level monthly totals from the pinned pack; filters do not apply to the series",
        },
        "notes": [
            "Observed rows describe a past month, not a current schedule.",
            "A load factor is not a fare, a yield or a booking curve.",
            "Groups are ordered by performed departures, then key.",
        ],
        "truncatedGroups": len(buckets) > len(groups),
        "limit": limit,
    }

_OBSERVATION_COVERAGE_CACHE = OrderedDict()
_OBSERVATION_COVERAGE_LIMIT = 32
_OBSERVATION_COVERAGE_LOCK = threading.Lock()

def build_observation_coverage(carrier="", origin="", destination="", variant="", service_class="", passenger=False):
    """Cross-month coverage for one filter set.

    The observation query is month-bound by design. This index answers the
    complementary question: in which pinned months does this carrier, route,
    aircraft or class actually appear, and which months are explicit gaps? A
    missing month means the pack has no matching row, not that the route did not
    operate.
    """
    filters = _normalise_observation_filters(carrier, origin, destination, variant, service_class)
    passenger = _parse_passenger(passenger)
    index = _observation_index()
    try:
        stamp = (OBSERVATION_INDEX.stat().st_mtime_ns, OBSERVATION_INDEX.stat().st_size)
    except OSError as error:
        raise DomainError("Observation pack is not readable", 503) from error
    key = (stamp, tuple(filters.values()), passenger)
    with _OBSERVATION_COVERAGE_LOCK:
        cached = _OBSERVATION_COVERAGE_CACHE.get(key)
        if cached:
            _OBSERVATION_COVERAGE_CACHE.move_to_end(key)
            return cached
    months = []
    total_excluded = 0
    for entry in index.get("months", []):
        part = _observation_part(entry, index.get("columns") or [])
        candidates = 0
        observations = 0
        eligible = 0
        excluded = 0
        departures = seats = passengers = 0
        for raw in part["rows"]:
            if not _observation_matches(raw, filters):
                continue
            candidates += 1
            verdict = eligibility(raw[7], raw[10])
            if verdict["verdict"] == "eligible":
                eligible += 1
            if passenger and verdict["verdict"] != "eligible":
                excluded += 1
                continue
            observations += 1
            departures += raw[9]
            seats += raw[10]
            passengers += raw[11]
        if not candidates:
            continue
        total_excluded += excluded
        months.append({
            "month": entry["month"],
            "candidates": candidates,
            "observations": observations,
            "eligible": eligible,
            "excluded": excluded,
            "departuresPerformed": departures,
            "seats": seats,
            "passengers": passengers,
            "loadFactor": _ratio(passengers, seats),
        })
    covered = [item["month"] for item in months]
    all_months = [item["month"] for item in index.get("months", [])]
    manifest = _observation_manifest()
    result = {
        "dataset": {
            "id": index.get("datasetId"),
            "version": index.get("version"),
            "semantics": index.get("semantics"),
            "contentSha256": manifest.get("contentSha256"),
            "source": index.get("source"),
        },
        "filters": {
            "carrier": filters["carrier"] or None,
            "origin": filters["origin"] or None,
            "destination": filters["destination"] or None,
            "variant": filters["variant"] or None,
            "class": filters["class"] or None,
            "passenger": passenger,
        },
        "months": months,
        "coveredMonths": covered,
        "missingMonths": [month for month in all_months if month not in covered],
        "totalMonths": len(all_months),
        "earliestMonth": covered[0] if covered else None,
        "latestMonth": covered[-1] if covered else None,
        "passengerFilter": {"enabled": passenger, "excluded": total_excluded},
        "notes": [
            "A missing month means the pinned pack has no matching row, not that the route did not operate.",
            "Coverage does not imply a current schedule or bookable service.",
        ],
    }
    with _OBSERVATION_COVERAGE_LOCK:
        _OBSERVATION_COVERAGE_CACHE[key] = result
        _OBSERVATION_COVERAGE_CACHE.move_to_end(key)
        while len(_OBSERVATION_COVERAGE_CACHE) > _OBSERVATION_COVERAGE_LIMIT:
            _OBSERVATION_COVERAGE_CACHE.popitem(last=False)
    return result

DOMAIN_KINDS = {"airport": "airport", "airline": "airline", "aircraft": "aircraft"}
_DOMAIN_CACHE = OrderedDict()
_DOMAIN_CACHE_LIMIT = 16
_DOMAIN_LOCK = threading.Lock()

def _domain_match(raw, kind, code):
    carrier_code, from_code, from_country, to_code, to_country, type_code, config, klass, dep_sched, dep_perf, seats, pax, miles, variant_id = raw
    if kind == "airport":
        return from_code == code or to_code == code
    if kind == "airline":
        return carrier_code == code
    # Aircraft accepts a mapped ICAO type or, for unmapped equipment, the raw
    # BTS reporting code. The two spaces are never mixed for one row.
    return variant_id == code or (not variant_id and type_code == code)

def _domain_counterpart(raw, kind, code):
    carrier_code, from_code, from_code_country, to_code, to_code_country, type_code, config, klass, dep_sched, dep_perf, seats, pax, miles, variant_id = raw
    if kind == "airport":
        if from_code == code and to_code == code:
            return from_code, from_code
        return (to_code, to_code) if from_code == code else (from_code, from_code)
    if kind == "airline":
        return (from_code + "-" + to_code, from_code + " → " + to_code)
    return (carrier_code, carrier_code)

def build_domain(kind, code, month=None, passenger=False):
    """Typed, read-only view of one airport, airline or aircraft over the
    committed observation pack.

    The answer is deliberately narrower than a flight search: it reports what
    the pinned dataset observed, which months contain a matching row and which
    are explicit gaps. Identity resolution is attached when the code happens to
    resolve, but an unmapped code does not make the observation disappear.
    """
    kind = str(kind or "").strip().lower()
    if kind not in DOMAIN_KINDS:
        raise DomainError("kind must be airport, airline or aircraft", 400)
    code = str(code or "").strip()
    if not code:
        raise DomainError("code is required", 400)
    if len(code) > 100:
        raise DomainError("code is too long", 400)
    passenger = _parse_passenger(passenger)
    index = _observation_index()
    if month is None or str(month).strip() == "":
        entries = index.get("months", [])
        if not entries:
            raise DomainError("Observation pack is empty", 404)
        wanted = entries[-1]["month"]
    else:
        wanted = _month_value(month)
    target = next((entry for entry in index.get("months", []) if entry["month"] == wanted), None)
    if target is None:
        raise DomainError("Observation month is not covered", 404)
    try:
        stamp = (OBSERVATION_INDEX.stat().st_mtime_ns, OBSERVATION_INDEX.stat().st_size)
    except OSError as error:
        raise DomainError("Observation pack is not readable", 503) from error
    key = (stamp, kind, code.upper(), wanted, passenger)
    with _DOMAIN_LOCK:
        cached = _DOMAIN_CACHE.get(key)
        if cached:
            _DOMAIN_CACHE.move_to_end(key)
            return cached

    series = []
    month_summary = None
    month_groups = OrderedDict()
    covered = []
    for entry in index.get("months", []):
        part = _observation_part(entry, index.get("columns") or [])
        candidates = eligible = excluded = 0
        observations = departures = seats = passengers = 0
        groups = OrderedDict()
        for raw in part["rows"]:
            if not _domain_match(raw, kind, code):
                continue
            candidates += 1
            verdict = eligibility(raw[7], raw[10])
            if verdict["verdict"] == "eligible":
                eligible += 1
            if passenger and verdict["verdict"] != "eligible":
                excluded += 1
                continue
            observations += 1
            departures += raw[9]
            seats += raw[10]
            passengers += raw[11]
            group_key, group_label = _domain_counterpart(raw, kind, code)
            bucket = groups.setdefault(group_key, {"key": group_key, "label": group_label, "observations": 0, "departuresPerformed": 0, "seats": 0, "passengers": 0})
            bucket["observations"] += 1
            bucket["departuresPerformed"] += raw[9]
            bucket["seats"] += raw[10]
            bucket["passengers"] += raw[11]
        if not candidates:
            continue
        covered.append(entry["month"])
        row = {
            "month": entry["month"],
            "candidates": candidates,
            "observations": observations,
            "eligible": eligible,
            "excluded": excluded,
            "departuresPerformed": departures,
            "seats": seats,
            "passengers": passengers,
            "loadFactor": _ratio(passengers, seats),
            "groups": len(groups),
        }
        series.append(row)
        if entry["month"] == wanted:
            month_summary = row
            month_groups = groups

    groups = sorted(
        month_groups.values(),
        key=lambda item: (-item["departuresPerformed"], item["key"]),
    )
    total_departures = month_summary["departuresPerformed"] if month_summary else 0
    for group in groups:
        group["loadFactor"] = _ratio(group["passengers"], group["seats"])
        group["share"] = _ratio(group["departuresPerformed"], total_departures)
    all_months = [entry["month"] for entry in index.get("months", [])]
    manifest = _observation_manifest()
    try:
        identity = build_identity_resolution(kind, code)
    except DomainError:
        identity = None
    result = {
        "format": "aerion-domain-v1",
        "kind": kind,
        "code": code,
        "month": wanted,
        "dataset": {
            "id": index.get("datasetId"),
            "version": index.get("version"),
            "semantics": index.get("semantics"),
            "contentSha256": manifest.get("contentSha256"),
            "source": index.get("source"),
        },
        "identity": identity,
        "monthObservation": month_summary,
        "groups": {
            "by": "counterpart" if kind == "airport" else "route" if kind == "airline" else "carrier",
            "total": len(groups),
            "rows": groups[:20],
            "truncated": len(groups) > 20,
        },
        "series": series,
        "coveredMonths": covered,
        "missingMonths": [month for month in all_months if month not in covered],
        "totalMonths": len(all_months),
        "earliestMonth": covered[0] if covered else None,
        "latestMonth": covered[-1] if covered else None,
        "notes": [
            "Counts describe the pinned BTS T-100 month, not a current schedule or bookable service.",
            "Every row has a US endpoint by the pack's own country columns; 3,185 of 110,494 rows (415 pairs) have none by the airport registry's country field.",
            "A missing month is a pack gap, not proof of no operation.",
            "Load factor is reported passengers divided by reported seats for performed departures.",
            "An unmapped identity is a pack/code-space gap and does not invalidate the observed rows.",
        ],
    }
    with _DOMAIN_LOCK:
        _DOMAIN_CACHE[key] = result
        _DOMAIN_CACHE.move_to_end(key)
        while len(_DOMAIN_CACHE) > _DOMAIN_CACHE_LIMIT:
            _DOMAIN_CACHE.popitem(last=False)
    return result

_TAXONOMY_CACHE = {}
_TAXONOMY_LOCK = threading.Lock()

def _taxonomy():
    path = ROOT / "data/taxonomy.json"
    try:
        stamp = (path.stat().st_mtime_ns, path.stat().st_size)
    except OSError as error:
        raise DomainError("Taxonomy is not built", 404) from error
    with _TAXONOMY_LOCK:
        cached = _TAXONOMY_CACHE.get("data")
        if cached and cached[0] == stamp:
            return cached[1]
    try:
        data = json.loads(path.read_text())
    except (OSError, ValueError) as error:
        raise DomainError("Taxonomy is not readable", 503) from error
    if not isinstance(data, dict) or not isinstance(data.get("variants"), list):
        raise DomainError("Taxonomy has an unexpected contract", 503)
    with _TAXONOMY_LOCK:
        _TAXONOMY_CACHE["data"] = (stamp, data)
    return data

def _empty_aircraft_bucket(key, label):
    return {"key": key, "label": label, "observations": 0, "departuresPerformed": 0,
            "seats": 0, "passengers": 0, "seatMiles": 0, "passengerMiles": 0, "milesDepartures": 0}

def _finish_aircraft_bucket(bucket, total_departures=None):
    bucket["loadFactor"] = _ratio(bucket["passengers"], bucket["seats"])
    bucket["availableSeatMiles"] = bucket["seatMiles"]
    bucket["averageStageMiles"] = _ratio(bucket["milesDepartures"], bucket["departuresPerformed"])
    bucket.pop("seatMiles", None)
    bucket.pop("milesDepartures", None)
    if total_departures is not None:
        bucket["share"] = _ratio(bucket["departuresPerformed"], total_departures)
    return bucket

def build_aircraft_intelligence(code, month=None):
    """Aircraft-level intelligence from observed rows plus the local taxonomy.

    The report is intentionally descriptive: operator concentration, route
    exposure, capacity and average stage length for one variant, and a family
    comparison when the code is in the maintained taxonomy. It never claims a
    current fleet, cabin configuration or bookable schedule.
    """
    code = str(code or "").strip().upper()
    if not code:
        raise DomainError("code is required", 400)
    if len(code) > 20:
        raise DomainError("code is too long", 400)
    index = _observation_index()
    entries = index.get("months", [])
    if month is None or str(month).strip() == "":
        if not entries:
            raise DomainError("Observation pack is empty", 404)
        wanted = entries[-1]["month"]
    else:
        wanted = _month_value(month)
    if not any(entry["month"] == wanted for entry in entries):
        raise DomainError("Observation month is not covered", 404)
    try:
        stamp = (OBSERVATION_INDEX.stat().st_mtime_ns, OBSERVATION_INDEX.stat().st_size)
    except OSError as error:
        raise DomainError("Observation pack is not readable", 503) from error
    key = (stamp, code, wanted)
    with _DOMAIN_LOCK:
        cached = _DOMAIN_CACHE.get(key)
        if cached:
            _DOMAIN_CACHE.move_to_end(key)
            return cached

    taxonomy = _taxonomy()
    variants = [variant for variant in taxonomy.get("variants") or [] if isinstance(variant, dict) and variant.get("code")]
    by_code = {variant["code"]: variant for variant in variants}
    variant = by_code.get(code)
    family = variant.get("family") if variant else None
    siblings = [item["code"] for item in variants if family and item.get("family") == family]
    tracked = set(siblings) if siblings else {code}

    month_bucket = _empty_aircraft_bucket(code, variant.get("name") if variant else code)
    operators = {}
    routes = {}
    family_buckets = {sibling: _empty_aircraft_bucket(sibling, by_code.get(sibling, {}).get("name") or sibling) for sibling in tracked}
    family_total = {"observations": 0, "departuresPerformed": 0}
    unknown_equipment = {"observations": 0, "departuresPerformed": 0}
    series = []
    covered = []
    for entry in entries:
        part = _observation_part(entry, index.get("columns") or [])
        matched = False
        for raw in part["rows"]:
            variant_id = raw[13]
            if entry["month"] == wanted and variant_id in family_buckets:
                bucket = family_buckets[variant_id]
                bucket["observations"] += 1
                bucket["departuresPerformed"] += raw[9]
                bucket["seats"] += raw[10]
                bucket["passengers"] += raw[11]
                family_total["observations"] += 1
                family_total["departuresPerformed"] += raw[9]
            is_requested = variant_id == code or (not variant and raw[5] == code)
            if not is_requested:
                if entry["month"] == wanted and variant and not variant_id:
                    unknown_equipment["observations"] += 1
                    unknown_equipment["departuresPerformed"] += raw[9]
                continue
            matched = True
            if entry["month"] == wanted:
                for bucket in (month_bucket,):
                    bucket["observations"] += 1
                    bucket["departuresPerformed"] += raw[9]
                    bucket["seats"] += raw[10]
                    bucket["passengers"] += raw[11]
                    bucket["seatMiles"] += raw[10] * raw[12]
                    bucket["passengerMiles"] += raw[11] * raw[12]
                    bucket["milesDepartures"] += raw[12] * raw[9]
                operator = operators.setdefault(raw[0], _empty_aircraft_bucket(raw[0], raw[0]))
                operator["observations"] += 1
                operator["departuresPerformed"] += raw[9]
                operator["seats"] += raw[10]
                operator["passengers"] += raw[11]
                operator["seatMiles"] += raw[10] * raw[12]
                operator["passengerMiles"] += raw[11] * raw[12]
                operator["milesDepartures"] += raw[12] * raw[9]
                route_key = raw[1] + "-" + raw[3]
                route = routes.setdefault(route_key, _empty_aircraft_bucket(route_key, raw[1] + " → " + raw[3]))
                route["observations"] += 1
                route["departuresPerformed"] += raw[9]
                route["seats"] += raw[10]
                route["passengers"] += raw[11]
                route["seatMiles"] += raw[10] * raw[12]
                route["passengerMiles"] += raw[11] * raw[12]
                route["milesDepartures"] += raw[12] * raw[9]
        if matched:
            row = {
                "month": entry["month"],
                "observations": 0,
                "departuresPerformed": 0,
                "seats": 0,
                "passengers": 0,
            }
            for raw in part["rows"]:
                if raw[13] == code or (not variant and raw[5] == code):
                    row["observations"] += 1
                    row["departuresPerformed"] += raw[9]
                    row["seats"] += raw[10]
                    row["passengers"] += raw[11]
            row["loadFactor"] = _ratio(row["passengers"], row["seats"])
            series.append(row)
            covered.append(entry["month"])

    month_bucket = _finish_aircraft_bucket(month_bucket)
    operator_rows = [_finish_aircraft_bucket(item, month_bucket["departuresPerformed"]) for item in operators.values()]
    operator_rows.sort(key=lambda item: (-item["departuresPerformed"], item["key"]))
    route_rows = [_finish_aircraft_bucket(item, month_bucket["departuresPerformed"]) for item in routes.values()]
    route_rows.sort(key=lambda item: (-item["departuresPerformed"], item["key"]))
    family_rows = [_finish_aircraft_bucket(item, family_total["departuresPerformed"] or None) for item in family_buckets.values()]
    family_rows.sort(key=lambda item: (-item["departuresPerformed"], item["key"]))
    all_months = [entry["month"] for entry in entries]
    manifest = _observation_manifest()
    result = {
        "format": "aerion-aircraft-intelligence-v1",
        "code": code,
        "month": wanted,
        "dataset": {
            "id": index.get("datasetId"),
            "version": index.get("version"),
            "semantics": index.get("semantics"),
            "contentSha256": manifest.get("contentSha256"),
            "source": index.get("source"),
        },
        "taxonomy": {
            "version": taxonomy.get("version"),
            "scope": taxonomy.get("scope"),
            "variant": variant,
            "family": family,
        },
        "summary": month_bucket,
        "operators": {"total": len(operator_rows), "rows": operator_rows[:10], "truncated": len(operator_rows) > 10},
        "routes": {"total": len(route_rows), "rows": route_rows[:10], "truncated": len(route_rows) > 10},
        "family": {"total": len(family_rows), "rows": family_rows, "observed": sum(1 for item in family_rows if item["observations"]), "departuresPerformed": family_total["departuresPerformed"]},
        "unknownEquipment": unknown_equipment,
        "series": series,
        "coveredMonths": covered,
        "missingMonths": [month for month in all_months if month not in covered],
        "totalMonths": len(all_months),
        "earliestMonth": covered[0] if covered else None,
        "latestMonth": covered[-1] if covered else None,
        "notes": [
            "Aircraft attribution uses the committed equipment crosswalk; unmapped BTS rows are never assigned to a nearby type.",
            "Available seat miles and passenger miles are reported counts, not revenue or bookings.",
            "A month without a matching row is a pack gap, not proof that the type did not fly.",
            "The taxonomy is a maintained catalogue, not a live fleet register.",
        ],
    }
    with _DOMAIN_LOCK:
        _DOMAIN_CACHE[key] = result
        _DOMAIN_CACHE.move_to_end(key)
        while len(_DOMAIN_CACHE) > _DOMAIN_CACHE_LIMIT:
            _DOMAIN_CACHE.popitem(last=False)
    return result

def build_airline_intelligence(code, month=None):
    """Airline-level observed network, fleet mix and capacity for one month.

    The carrier code is the BTS reporting code. It may also exist in the
    Wikidata pack, but identity is attached only as context: the numbers come
    from the pinned observation rows, not from an airline profile.
    """
    code = str(code or "").strip().upper()
    if not code:
        raise DomainError("code is required", 400)
    if len(code) > 20:
        raise DomainError("code is too long", 400)
    index = _observation_index()
    entries = index.get("months", [])
    if month is None or str(month).strip() == "":
        if not entries:
            raise DomainError("Observation pack is empty", 404)
        wanted = entries[-1]["month"]
    else:
        wanted = _month_value(month)
    if not any(entry["month"] == wanted for entry in entries):
        raise DomainError("Observation month is not covered", 404)
    try:
        stamp = (OBSERVATION_INDEX.stat().st_mtime_ns, OBSERVATION_INDEX.stat().st_size)
    except OSError as error:
        raise DomainError("Observation pack is not readable", 503) from error
    key = (stamp, "airline-intel", code, wanted)
    with _DOMAIN_LOCK:
        cached = _DOMAIN_CACHE.get(key)
        if cached:
            _DOMAIN_CACHE.move_to_end(key)
            return cached

    summary = _empty_aircraft_bucket(code, code)
    types = {}
    routes = {}
    airports = {}
    series = []
    covered = []
    for entry in entries:
        part = _observation_part(entry, index.get("columns") or [])
        month_obs = month_dep = month_seats = month_pax = 0
        for raw in part["rows"]:
            if raw[0] != code:
                continue
            if entry["month"] == wanted:
                summary["observations"] += 1
                summary["departuresPerformed"] += raw[9]
                summary["seats"] += raw[10]
                summary["passengers"] += raw[11]
                summary["seatMiles"] += raw[10] * raw[12]
                summary["passengerMiles"] += raw[11] * raw[12]
                summary["milesDepartures"] += raw[12] * raw[9]
                type_key = raw[13] or raw[5]
                type_label = (part.get("types") or {}).get(raw[5]) or raw[5]
                type_bucket = types.setdefault(type_key, _empty_aircraft_bucket(type_key, type_label))
                type_bucket["observations"] += 1
                type_bucket["departuresPerformed"] += raw[9]
                type_bucket["seats"] += raw[10]
                type_bucket["passengers"] += raw[11]
                route_key = raw[1] + "-" + raw[3]
                route_bucket = routes.setdefault(route_key, _empty_aircraft_bucket(route_key, raw[1] + " → " + raw[3]))
                route_bucket["observations"] += 1
                route_bucket["departuresPerformed"] += raw[9]
                route_bucket["seats"] += raw[10]
                route_bucket["passengers"] += raw[11]
                for airport in (raw[1], raw[3]):
                    airport_bucket = airports.setdefault(airport, _empty_aircraft_bucket(airport, airport))
                    airport_bucket["departuresPerformed"] += raw[9]
            month_obs += 1
            month_dep += raw[9]
            month_seats += raw[10]
            month_pax += raw[11]
        if month_obs:
            series.append({"month": entry["month"], "observations": month_obs, "departuresPerformed": month_dep, "seats": month_seats, "passengers": month_pax, "loadFactor": _ratio(month_pax, month_seats)})
            covered.append(entry["month"])

    summary = _finish_aircraft_bucket(summary)
    type_rows = [_finish_aircraft_bucket(item, summary["departuresPerformed"]) for item in types.values()]
    type_rows.sort(key=lambda item: (-item["departuresPerformed"], item["key"]))
    route_rows = [_finish_aircraft_bucket(item, summary["departuresPerformed"]) for item in routes.values()]
    route_rows.sort(key=lambda item: (-item["departuresPerformed"], item["key"]))
    airport_rows = [_finish_aircraft_bucket(item) for item in airports.values()]
    airport_rows.sort(key=lambda item: (-item["departuresPerformed"], item["key"]))
    all_months = [entry["month"] for entry in entries]
    manifest = _observation_manifest()
    try:
        identity = build_identity_resolution("airline", code)
    except DomainError:
        identity = None
    result = {
        "format": "aerion-airline-intelligence-v1",
        "code": code,
        "month": wanted,
        "dataset": {
            "id": index.get("datasetId"),
            "version": index.get("version"),
            "semantics": index.get("semantics"),
            "contentSha256": manifest.get("contentSha256"),
            "source": index.get("source"),
        },
        "identity": identity,
        "summary": summary,
        "types": {"total": len(type_rows), "rows": type_rows[:10], "truncated": len(type_rows) > 10},
        "routes": {"total": len(route_rows), "rows": route_rows[:10], "truncated": len(route_rows) > 10},
        "airports": {"total": len(airport_rows), "rows": airport_rows[:10], "truncated": len(airport_rows) > 10},
        "series": series,
        "coveredMonths": covered,
        "missingMonths": [month for month in all_months if month not in covered],
        "totalMonths": len(all_months),
        "earliestMonth": covered[0] if covered else None,
        "latestMonth": covered[-1] if covered else None,
        "notes": [
            "The carrier is the BTS reporting code; identity is context and may be absent.",
            "Aircraft types use the equipment crosswalk; unmapped rows stay under their raw BTS code.",
            "A month without a matching row is a pack gap, not proof that the airline did not operate.",
            "Counts are historical reports, not a current network, schedule or fare.",
        ],
    }
    with _DOMAIN_LOCK:
        _DOMAIN_CACHE[key] = result
        _DOMAIN_CACHE.move_to_end(key)
        while len(_DOMAIN_CACHE) > _DOMAIN_CACHE_LIMIT:
            _DOMAIN_CACHE.popitem(last=False)
    return result

def build_airport_intelligence(code, month=None):
    """Airport-level observed traffic, carriers and destinations.

    An observation row counts once even though it names two airports. Both
    directions are included, so the airport summary reconciles with the domain
    query's origin + destination filters.
    """
    code = str(code or "").strip().upper()
    if not code:
        raise DomainError("code is required", 400)
    if len(code) > 20:
        raise DomainError("code is too long", 400)
    index = _observation_index()
    entries = index.get("months", [])
    if month is None or str(month).strip() == "":
        if not entries:
            raise DomainError("Observation pack is empty", 404)
        wanted = entries[-1]["month"]
    else:
        wanted = _month_value(month)
    if not any(entry["month"] == wanted for entry in entries):
        raise DomainError("Observation month is not covered", 404)
    try:
        stamp = (OBSERVATION_INDEX.stat().st_mtime_ns, OBSERVATION_INDEX.stat().st_size)
    except OSError as error:
        raise DomainError("Observation pack is not readable", 503) from error
    key = (stamp, "airport-intel", code, wanted)
    with _DOMAIN_LOCK:
        cached = _DOMAIN_CACHE.get(key)
        if cached:
            _DOMAIN_CACHE.move_to_end(key)
            return cached

    summary = _empty_aircraft_bucket(code, code)
    carriers = {}
    routes = {}
    destinations = {}
    types = {}
    series = []
    covered = []
    for entry in entries:
        part = _observation_part(entry, index.get("columns") or [])
        month_obs = month_dep = month_seats = month_pax = 0
        for raw in part["rows"]:
            if raw[1] != code and raw[3] != code:
                continue
            month_obs += 1
            month_dep += raw[9]
            month_seats += raw[10]
            month_pax += raw[11]
            if entry["month"] != wanted:
                continue
            summary["observations"] += 1
            summary["departuresPerformed"] += raw[9]
            summary["seats"] += raw[10]
            summary["passengers"] += raw[11]
            summary["seatMiles"] += raw[10] * raw[12]
            summary["passengerMiles"] += raw[11] * raw[12]
            summary["milesDepartures"] += raw[12] * raw[9]
            carrier_bucket = carriers.setdefault(raw[0], _empty_aircraft_bucket(raw[0], raw[0]))
            carrier_bucket["observations"] += 1
            carrier_bucket["departuresPerformed"] += raw[9]
            carrier_bucket["seats"] += raw[10]
            carrier_bucket["passengers"] += raw[11]
            route_key = raw[1] + "-" + raw[3]
            route_bucket = routes.setdefault(route_key, _empty_aircraft_bucket(route_key, raw[1] + " → " + raw[3]))
            route_bucket["observations"] += 1
            route_bucket["departuresPerformed"] += raw[9]
            route_bucket["seats"] += raw[10]
            route_bucket["passengers"] += raw[11]
            other = raw[3] if raw[1] == code else raw[1]
            destination_bucket = destinations.setdefault(other, _empty_aircraft_bucket(other, other))
            destination_bucket["observations"] += 1
            destination_bucket["departuresPerformed"] += raw[9]
            destination_bucket["seats"] += raw[10]
            destination_bucket["passengers"] += raw[11]
            type_key = raw[13] or raw[5]
            type_label = (part.get("types") or {}).get(raw[5]) or raw[5]
            type_bucket = types.setdefault(type_key, _empty_aircraft_bucket(type_key, type_label))
            type_bucket["observations"] += 1
            type_bucket["departuresPerformed"] += raw[9]
            type_bucket["seats"] += raw[10]
            type_bucket["passengers"] += raw[11]
        if month_obs:
            series.append({"month": entry["month"], "observations": month_obs, "departuresPerformed": month_dep, "seats": month_seats, "passengers": month_pax, "loadFactor": _ratio(month_pax, month_seats)})
            covered.append(entry["month"])

    summary = _finish_aircraft_bucket(summary)
    carrier_rows = [_finish_aircraft_bucket(item, summary["departuresPerformed"]) for item in carriers.values()]
    carrier_rows.sort(key=lambda item: (-item["departuresPerformed"], item["key"]))
    route_rows = [_finish_aircraft_bucket(item, summary["departuresPerformed"]) for item in routes.values()]
    route_rows.sort(key=lambda item: (-item["departuresPerformed"], item["key"]))
    destination_rows = [_finish_aircraft_bucket(item, summary["departuresPerformed"]) for item in destinations.values()]
    destination_rows.sort(key=lambda item: (-item["departuresPerformed"], item["key"]))
    type_rows = [_finish_aircraft_bucket(item, summary["departuresPerformed"]) for item in types.values()]
    type_rows.sort(key=lambda item: (-item["departuresPerformed"], item["key"]))
    all_months = [entry["month"] for entry in entries]
    manifest = _observation_manifest()
    try:
        identity = build_identity_resolution("airport", code)
    except DomainError:
        identity = None
    result = {
        "format": "aerion-airport-intelligence-v1",
        "code": code,
        "month": wanted,
        "dataset": {
            "id": index.get("datasetId"),
            "version": index.get("version"),
            "semantics": index.get("semantics"),
            "contentSha256": manifest.get("contentSha256"),
            "source": index.get("source"),
        },
        "identity": identity,
        "summary": summary,
        "carriers": {"total": len(carrier_rows), "rows": carrier_rows[:10], "truncated": len(carrier_rows) > 10},
        "destinations": {"total": len(destination_rows), "rows": destination_rows[:10], "truncated": len(destination_rows) > 10},
        "routes": {"total": len(route_rows), "rows": route_rows[:10], "truncated": len(route_rows) > 10},
        "types": {"total": len(type_rows), "rows": type_rows[:10], "truncated": len(type_rows) > 10},
        "series": series,
        "coveredMonths": covered,
        "missingMonths": [month for month in all_months if month not in covered],
        "totalMonths": len(all_months),
        "earliestMonth": covered[0] if covered else None,
        "latestMonth": covered[-1] if covered else None,
        "notes": [
            "Both directions are included; each segment row counts once for the airport.",
            "Aircraft types use the equipment crosswalk; unmapped rows keep their raw BTS code.",
            "A missing month is a pack gap, not proof that the airport had no international service.",
            "Counts are historical reports, not a current schedule, terminal or fare.",
        ],
    }
    with _DOMAIN_LOCK:
        _DOMAIN_CACHE[key] = result
        _DOMAIN_CACHE.move_to_end(key)
        while len(_DOMAIN_CACHE) > _DOMAIN_CACHE_LIMIT:
            _DOMAIN_CACHE.popitem(last=False)
    return result

def build_observed_atlas(month=None, limit=40):
    """Observed route network for the atlas, one month, both directions merged.

    The atlas draws great-circle arcs between reported endpoints. They are a
    schematic of where capacity was reported, not flown tracks, and every
    count is a historical report rather than a current schedule.
    """
    index = _observation_index()
    entries = index.get("months", [])
    if month is None or str(month).strip() == "":
        if not entries:
            raise DomainError("Observation pack is empty", 404)
        wanted = entries[-1]["month"]
    else:
        wanted = _month_value(month)
    if not any(entry["month"] == wanted for entry in entries):
        raise DomainError("Observation month is not covered", 404)
    try:
        limit = int(limit)
    except (TypeError, ValueError) as error:
        raise DomainError("limit must be an integer", 400) from error
    if limit < 1:
        raise DomainError("limit must be positive", 400)
    limit = min(limit, 100)
    try:
        stamp = (OBSERVATION_INDEX.stat().st_mtime_ns, OBSERVATION_INDEX.stat().st_size)
    except OSError as error:
        raise DomainError("Observation pack is not readable", 503) from error
    key = (stamp, "atlas", wanted, limit)
    with _DOMAIN_LOCK:
        cached = _DOMAIN_CACHE.get(key)
        if cached:
            _DOMAIN_CACHE.move_to_end(key)
            return cached

    routes = {}
    summary = {"routes": 0, "mappedRoutes": 0, "unmappedRoutes": 0, "observations": 0,
               "departuresPerformed": 0, "seats": 0, "passengers": 0}
    for entry in entries:
        if entry["month"] != wanted:
            continue
        part = _observation_part(entry, index.get("columns") or [])
        for raw in part["rows"]:
            codes = sorted((raw[1], raw[3]))
            route_key = codes[0] + "-" + codes[1]
            bucket = routes.setdefault(route_key, {
                "key": route_key,
                "from": codes[0],
                "to": codes[1],
                "observations": 0,
                "departuresPerformed": 0,
                "seats": 0,
                "passengers": 0,
                "milesDepartures": 0,
            })
            bucket["observations"] += 1
            bucket["departuresPerformed"] += raw[9]
            bucket["seats"] += raw[10]
            bucket["passengers"] += raw[11]
            bucket["milesDepartures"] += raw[12] * raw[9]
            summary["observations"] += 1
            summary["departuresPerformed"] += raw[9]
            summary["seats"] += raw[10]
            summary["passengers"] += raw[11]

    rows = []
    for bucket in routes.values():
        origin = AIRPORTS.get(bucket["from"])
        destination = AIRPORTS.get(bucket["to"])
        mapped = origin is not None and destination is not None
        if mapped:
            summary["mappedRoutes"] += 1
        else:
            summary["unmappedRoutes"] += 1
        departures = bucket["departuresPerformed"]
        average_miles = _ratio(bucket["milesDepartures"], departures)
        rows.append({
            "key": bucket["key"],
            "from": bucket["from"],
            "to": bucket["to"],
            "fromName": origin[1] if origin else None,
            "toName": destination[1] if destination else None,
            "fromPoint": [origin[3], origin[2]] if origin else None,
            "toPoint": [destination[3], destination[2]] if destination else None,
            "mapped": mapped,
            "observations": bucket["observations"],
            "departuresPerformed": departures,
            "seats": bucket["seats"],
            "passengers": bucket["passengers"],
            "loadFactor": _ratio(bucket["passengers"], bucket["seats"]),
            "averageMiles": average_miles,
            "km": round(average_miles * 1.609344, 1) if average_miles is not None else None,
        })
    summary["routes"] = len(rows)
    summary["loadFactor"] = _ratio(summary["passengers"], summary["seats"])
    rows.sort(key=lambda item: (-item["departuresPerformed"], item["key"]))
    manifest = _observation_manifest()
    result = {
        "format": "aerion-observed-atlas-v1",
        "month": wanted,
        "dataset": {
            "id": index.get("datasetId"),
            "version": index.get("version"),
            "semantics": index.get("semantics"),
            "contentSha256": manifest.get("contentSha256"),
            "source": index.get("source"),
        },
        "limit": limit,
        "summary": summary,
        "returned": len(rows[:limit]),
        "routes": rows[:limit],
        "notes": [
            "Both directions are merged; one observation row contributes to one route.",
            "Arcs are great-circle schematics between reported endpoints, not flown tracks.",
            "Airports without a local coordinate record are listed but not drawn.",
            "Counts are historical reports, not a current schedule, fare or bookable state.",
            "Load factor uses reported passengers over reported seats; a pure cargo row therefore reads 0%.",
        ],
    }
    with _DOMAIN_LOCK:
        _DOMAIN_CACHE[key] = result
        _DOMAIN_CACHE.move_to_end(key)
        while len(_DOMAIN_CACHE) > _DOMAIN_CACHE_LIMIT:
            _DOMAIN_CACHE.popitem(last=False)
    return result

TEMPORAL_RECENT_MONTHS = 3

def _month_ordinal(value):
    year, month = str(value).split("-")
    return int(year) * 12 + int(month) - 1

def _month_gap(reference, month):
    return _month_ordinal(reference) - _month_ordinal(month)

def _temporal_verdict(age):
    if age is None:
        return "unknown", "No usable reference month."
    if age < 0:
        return "unknown", "The observation month is after the reference month."
    if age == 0:
        return "current", "Newest month in this pinned pack; current means current in the pack, not a live feed."
    if age <= TEMPORAL_RECENT_MONTHS:
        return "recent", f"{age} month{'s' if age != 1 else ''} behind the reference month."
    return "historical", f"{age} months behind the reference month; use as history."

def build_temporal_verdicts(month=None, as_of=None):
    """Explicit temporal verdicts for the pinned observation months.

    The verdict is relative to a reference month, not to the wall clock. This
    keeps the answer deterministic and prevents the newest month in an old pack
    from silently reading as live. `unknown` stays available for a reference
    that precedes an observation or a month outside the pack.
    """
    index = _observation_index()
    entries = index.get("months", [])
    if not entries:
        raise DomainError("Observation pack is empty", 404)
    covered = [entry["month"] for entry in entries]
    latest = covered[-1]
    earliest = covered[0]
    if as_of is None or str(as_of).strip() == "":
        reference, reference_source = latest, "pack_latest"
    else:
        reference, reference_source = _month_value(as_of), "explicit"
    manifest = _observation_manifest()
    rows = []
    for entry in entries:
        age = _month_gap(reference, entry["month"])
        verdict, reason = _temporal_verdict(age)
        rows.append({
            "month": entry["month"],
            "ageMonths": age,
            "verdict": verdict,
            "reason": reason,
            "observations": entry.get("rows"),
        })
    selected = None
    if month is not None and str(month).strip() != "":
        wanted = _month_value(month)
        if wanted not in covered:
            raise DomainError("Observation month is not covered", 404)
        selected = next(row for row in rows if row["month"] == wanted)
    latest_available = manifest.get("latestAvailable")
    retrieved_at = manifest.get("retrievedAt")
    lag_months = None
    if isinstance(latest_available, str) and isinstance(retrieved_at, str) and len(latest_available) >= 7 and len(retrieved_at) >= 7:
        try:
            lag_months = _month_gap(retrieved_at[:7], latest_available[:7])
        except ValueError:
            lag_months = None
    if lag_months is None:
        lag_status, lag_reason = "unknown", "No usable retrieval or availability date."
    elif lag_months < 0:
        lag_status, lag_reason = "inconsistent", "Retrieval precedes the latest available month."
    elif lag_months == 0:
        lag_status, lag_reason = "on_time", "Retrieved in the latest available month."
    else:
        lag_status, lag_reason = "delayed", f"Retrieved {lag_months} month{'s' if lag_months != 1 else ''} after the latest available month."
    return {
        "format": "aerion-temporal-verdict-v1",
        "reference": {"month": reference, "source": reference_source},
        "thresholds": {"current": 0, "recent": TEMPORAL_RECENT_MONTHS},
        "dataset": {
            "id": index.get("datasetId"),
            "version": index.get("version"),
            "semantics": index.get("semantics"),
            "contentSha256": manifest.get("contentSha256"),
            "source": index.get("source"),
        },
        "latestMonth": latest,
        "earliestMonth": earliest,
        "totalMonths": len(covered),
        "selected": selected,
        "months": rows,
        "sourceLag": {
            "latestAvailable": latest_available,
            "retrievedAt": retrieved_at,
            "months": lag_months,
            "status": lag_status,
            "reason": lag_reason,
        },
        "notes": [
            "Verdicts are relative to the stated reference month, not the wall clock.",
            "current means the newest month in this pinned pack, not a live feed.",
            "historical is a bounded past month, not a claim that a route stopped operating.",
            "Source lag describes when the pack was retrieved, not the age of a single observation.",
        ],
    }

EVIDENCE_MONTHS = 6

# Measured on the pinned BTS T-100 International pack (dataset version
# 2026-09, 110,494 rows): by the pack's own country columns every row has
# exactly one U.S. endpoint, and the pack lists San Juan and Guam as the
# United States. The airport registry codes those territories separately (by
# its country field 3,185 rows in 415 pairs, for example PUJ<->SJU or
# GUM<->ICN, have no U.S. endpoint). The scope test below reads the pack, not
# the registry: a pair with two U.S. endpoints by the pack's columns (a
# domestic pair, or a mainland-to-territory pair such as JFK<->SJU) cannot
# appear in the pack, and an airport the pack has never listed is unknown.
# When the window holds no row for such a pair, the pair is reported as not
# covered and never as evidence of no operation. A row that is present is
# evidence whatever its endpoints.
OBSERVATION_SCOPE_COUNTRY = "US"


_PACK_COUNTRIES = OrderedDict()
_PACK_COUNTRIES_LOCK = threading.Lock()


def pack_countries(dataset):
    """Airport code -> country by the observation pack's own country columns.

    Every airport in every month of the pack the dataset names is listed,
    whichever month and direction it appears in. The map is built once per
    pack and the cache holds one pack: its key carries the dataset id and
    every month's recorded hash, so a reloaded pack is read again.
    """
    try:
        index = _observation_index()
    except DomainError:
        return {}
    months = index["months"]
    key = (str((dataset or {}).get("id")), index.get("datasetId"),
           tuple((entry.get("month"), entry.get("sha256")) for entry in months))
    if key[0] != key[1]:
        # The pack on this node is not the one the dataset names: nothing is known.
        return {}
    with _PACK_COUNTRIES_LOCK:
        if key not in _PACK_COUNTRIES:
            columns = index["columns"]
            try:
                origin, origin_country = columns.index("origin"), columns.index("originCountry")
                destination, destination_country = columns.index("destination"), columns.index("destinationCountry")
            except ValueError as error:
                raise DomainError("Observation pack has an unexpected contract", 503) from error
            countries = {}
            for entry in months:
                for row in _observation_part(entry, columns)["rows"]:
                    countries.setdefault(row[origin], row[origin_country])
                    countries.setdefault(row[destination], row[destination_country])
            _PACK_COUNTRIES.clear()
            _PACK_COUNTRIES[key] = countries
        return _PACK_COUNTRIES[key]


def pair_in_observation_scope(candidate, dataset):
    """Whether the stored observation could hold this pair.

    True only when both airports appear in the pack the dataset names and, by
    the pack's own country columns, exactly one of them is in the scope's
    country. The pack holds segments with one U.S. endpoint and counts a U.S.
    territory as the United States, so a pair with two U.S. endpoints by those
    columns (a domestic pair, or a mainland-to-territory pair) and any airport
    the pack has never listed are out of scope: no row of this pack can speak
    for them, and an absent row is never read as an absent operation.
    """
    countries = pack_countries(dataset)
    ends = [countries.get(code) for code in (candidate.get("origin"), candidate.get("code"))]
    return all(ends) and sum(country == OBSERVATION_SCOPE_COUNTRY for country in ends) == 1


def attach_observation(candidate, bucket):
    """Copy the bucket ``observation_evidence`` holds for one candidate onto it.

    ``scoped_observations`` reads ``candidate["observed"]``. A candidate with
    no bucket, or with an empty one, gets no field.
    """
    if bucket and bucket.get("segments"):
        candidate["observed"] = {"segments": bucket["segments"],
                                 "departuresPerformed": bucket["departuresPerformed"],
                                 "targetSegments": bucket["targetSegments"],
                                 "targetDepartures": bucket["targetDepartures"],
                                 "firstMonth": bucket["months"][0],
                                 "lastMonth": bucket["months"][-1],
                                 "months": bucket["months"][-3:],
                                 "carriers": bucket["carriers"][:6],
                                 "variants": bucket["variants"][:6]}


def observation_coverage(candidate, evidence, targeted, queried):
    """The coverage ``availability_assessment`` reads for one candidate.

    ``pairInScope`` is true only when the lookup could have read the pair: the
    research states a variant or an airline (``targeted``), the candidate is
    one of the airports the lookup was asked about (``queried``), and the pair
    is one the pack could hold. Otherwise the lookup fills no bucket for the
    pair, an absent bucket is not an absent row, and the pair is not covered.
    """
    in_scope = (bool(targeted) and candidate.get("code") in (queried or ())
                and pair_in_observation_scope(candidate, evidence["dataset"]))
    return {"available": evidence["available"],
            "originsCovered": evidence.get("originsCovered", []),
            "months": evidence["months"],
            "pairInScope": in_scope}


def observation_lookup(origins, candidates, variant=None, airline=None, months_limit=EVIDENCE_MONTHS):
    """One observation lookup together with the airports it was asked about.

    ``queried`` is returned beside the evidence it describes. A lookup that
    replaces an earlier one, as a resumed run does, brings its own set: an
    airport the earlier lookup was asked about and this one was not is left
    out of it.
    """
    evidence = observation_evidence(variant=variant, airline=airline, origins=origins,
                                    candidates=candidates, months_limit=months_limit)
    return evidence, {str(code) for code in candidates or ()}


def observation_evidence(variant=None, airline=None, origins=None, candidates=None, months_limit=EVIDENCE_MONTHS, limit=20, passenger_only=True):
    """Aggregate observed segments for a research target.

    Every row of the pack has a U.S. endpoint by the pack's own country
    columns, but the airport registry codes some U.S. territories separately
    (by that field, 3,185 of the 110,494 rows across the 12 loaded
    months have no U.S. endpoint), so this is deliberately a
    bounded evidence lookup rather than a route planner. Candidate evidence is directional
    (research origin -> candidate airport) and target evidence keeps the
    carrier, variant and month it came from. Nothing here becomes a current
    schedule, a fare or a bookable seat.
    """
    dataset = {"id": "bts-t100-intl", "semantics": "observed", "scope": "US-touching international segments by the pack's own country columns; every row has exactly one US endpoint, and the pack counts a US territory such as San Juan as the United States"}
    if not observations_available():
        return {"available": False, "dataset": dataset, "months": [], "routes": [], "candidateEvidence": {},
                "originsObserved": False, "reason": "observation_pack_missing"}
    index = _observation_index()
    entries = index["months"][-max(1, int(months_limit)):]
    columns = index["columns"]
    routes, target_destinations, origin_departures = {}, {}, {}
    origin_set = {code for code in (origins or []) if code}
    candidate_set = {code for code in (candidates or []) if code}
    eligibility_counts = {"eligible": 0, "needs_verification": 0, "ineligible": 0}
    exclusion_reasons = {}
    excluded_samples = []
    for entry in entries:
        part = _observation_part(entry, columns)
        for row in part["rows"]:
            carrier, from_code, from_country, to_code, to_country, type_code, config, klass, dep_sched, dep_perf, seats, pax, miles, variant_id = row
            verdict = eligibility(klass, seats)
            relevant = (from_code in origin_set or to_code in candidate_set
                        or from_code in candidate_set or to_code in origin_set)
            if relevant:
                eligibility_counts[verdict["verdict"]] = eligibility_counts.get(verdict["verdict"], 0) + 1
            if passenger_only and verdict["verdict"] != "eligible":
                if relevant:
                    for reason in verdict["reasons"]:
                        exclusion_reasons[reason] = exclusion_reasons.get(reason, 0) + 1
                    if len(excluded_samples) < 20:
                        excluded_samples.append({"carrier": carrier, "origin": from_code,
                                                 "destination": to_code, "serviceClass": klass,
                                                 "seats": seats, "verdict": verdict["verdict"],
                                                 "reasons": verdict["reasons"]})
                continue
            if from_code in origin_set:
                origin_departures[from_code] = origin_departures.get(from_code, 0) + dep_perf
            target_match = (not variant or variant_id == variant) and (not airline or carrier == airline)
            if target_match and from_code in origin_set and (variant or airline):
                bucket = target_destinations.setdefault(to_code, {"segments": 0, "departuresPerformed": 0,
                                                                  "targetSegments": 0, "targetDepartures": 0,
                                                                  "carriers": [], "months": [], "variants": []})
                bucket["segments"] += 1
                bucket["departuresPerformed"] += dep_perf
                bucket["targetSegments"] += 1
                bucket["targetDepartures"] += dep_perf
                for key, value in (("carriers", carrier), ("months", entry["month"]), ("variants", variant_id or "UNKNOWN")):
                    if value not in bucket[key]:
                        bucket[key].append(value)
            if not target_match or not (variant or airline):
                continue
            key = (carrier, from_code, to_code, variant_id)
            route = routes.get(key)
            if route is None:
                route = {"carrier": carrier, "origin": from_code, "destination": to_code,
                         "variantId": variant_id or None, "months": [], "departuresPerformed": 0,
                         "seats": 0, "passengers": 0}
                routes[key] = route
            if entry["month"] not in route["months"]:
                route["months"].append(entry["month"])
            route["departuresPerformed"] += dep_perf
            route["seats"] += seats
            route["passengers"] += pax
    ordered = sorted(routes.values(), key=lambda row: (-len(row["months"]), -row["departuresPerformed"], row["carrier"], row["origin"]))
    candidates_evidence = {code: bucket for code, bucket in target_destinations.items()
                           if not candidate_set or code in candidate_set}
    for bucket in target_destinations.values():
        bucket["carriers"] = sorted(bucket["carriers"])[:12]
        bucket["months"] = sorted(bucket["months"])
        bucket["variants"] = sorted(bucket["variants"])[:20]
    return {
        "available": True,
        "dataset": dataset,
        "months": [entry["month"] for entry in entries],
        "routes": ordered[:max(1, int(limit))],
        "matchedRoutes": len(routes),
        "candidateEvidence": candidates_evidence,
        "targetDestinations": target_destinations,
        "originsObserved": bool(origin_set) and all(origin_departures.get(code) for code in origin_set),
        "originsCovered": sorted(code for code, count in origin_departures.items() if count),
        "scope": "US-touching international segments by the pack's own country columns; a pair with two US endpoints by those columns, or an airport the pack has never listed, is not covered.",
        "eligibility": {
            "passengerOnly": bool(passenger_only),
            "counts": eligibility_counts,
            "excludedReasons": exclusion_reasons,
            "excludedSamples": excluded_samples,
            "note": "serviceClass F is a statistical category, not a first-class cabin; all-cargo and non-scheduled rows are excluded from passenger candidates.",
        },
    }

class Workspace:
    def __init__(self, path, readiness=None, migrate=True, cloud=False, artefacts_dir=None, *,
                 first_creation=False, tenant=LOCAL_TENANT, policy=None, tools=None):
        self.path = str(path)
        self.cloud = bool(cloud)
        # Tenant label of the agent event history: ``local`` on a personal node, the
        # workspace id under tenancy. The adapter stays off until the node start sets one.
        # A hosted workspace is opened before its row is registered, so a callable
        # label is read the first time it is needed rather than at start-up.
        self._tenant = tenant if callable(tenant) else str(tenant or LOCAL_TENANT)
        self.agent_adapter = InferenceAdapter(LocalModel())
        self.tools = tools
        if self.path != ":memory:":
            Path(path).parent.mkdir(parents=True, exist_ok=True)
        self.lock = threading.RLock()
        self.readiness = readiness
        self.migrations_applied = 0
        # What an audit row of this workspace may carry, and how long it may stay.
        self.audit_policy = policy or audit_policy.from_env()
        self._audit_writes = 0
        self.flight_reviews = flight_facts.PreparedReviews()
        self.db = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
        self.db.row_factory = sqlite3.Row
        self.db.executescript("""
        PRAGMA journal_mode=WAL;
        PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS schema_version(version INTEGER PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS state(id INTEGER PRIMARY KEY CHECK(id=1),revision INTEGER NOT NULL,body TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS snapshots(id INTEGER PRIMARY KEY,body TEXT NOT NULL,created TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY,event TEXT NOT NULL,created TEXT NOT NULL,
          actor_kind TEXT, actor_id TEXT, target_kind TEXT, target_id TEXT,
          outcome TEXT, request_id TEXT, detail TEXT NOT NULL DEFAULT '{}');
        CREATE TABLE IF NOT EXISTS research(id TEXT PRIMARY KEY,title TEXT NOT NULL,status TEXT NOT NULL,
          request TEXT NOT NULL,result TEXT,created TEXT NOT NULL,updated TEXT NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,error TEXT,lease REAL,selected TEXT,
          review TEXT NOT NULL DEFAULT '',evidence TEXT NOT NULL DEFAULT '[]',
          schedule_interval INTEGER,schedule_enabled INTEGER NOT NULL DEFAULT 0,next_run_at REAL,
          max_attempts INTEGER NOT NULL DEFAULT 3,fence INTEGER NOT NULL DEFAULT 0,
          failure_kind TEXT,cancel_requested INTEGER NOT NULL DEFAULT 0,checkpoint TEXT,
          last_run_at TEXT,finished_at TEXT,run_id TEXT);
        CREATE TABLE IF NOT EXISTS research_runs(id TEXT PRIMARY KEY,research_id TEXT NOT NULL,
          fence INTEGER NOT NULL,trigger TEXT NOT NULL,status TEXT NOT NULL,started TEXT NOT NULL,
          finished TEXT,attempt INTEGER NOT NULL,checkpoint TEXT,error TEXT,failure_kind TEXT,
          tool_calls INTEGER NOT NULL DEFAULT 0);
        CREATE INDEX IF NOT EXISTS research_runs_research ON research_runs(research_id,started);
        CREATE TABLE IF NOT EXISTS research_events(id INTEGER PRIMARY KEY AUTOINCREMENT,
          research_id TEXT NOT NULL,run_id TEXT,seq INTEGER NOT NULL,at TEXT NOT NULL,
          kind TEXT NOT NULL,payload TEXT NOT NULL DEFAULT '{}');
        CREATE INDEX IF NOT EXISTS research_events_research ON research_events(research_id,seq);
        CREATE TABLE IF NOT EXISTS research_approvals(id TEXT PRIMARY KEY,research_id TEXT NOT NULL,
          run_id TEXT,action TEXT NOT NULL,scope TEXT NOT NULL,approved INTEGER NOT NULL,
          note TEXT NOT NULL DEFAULT '',created TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS research_approvals_research ON research_approvals(research_id,created);
        CREATE TABLE IF NOT EXISTS profile(id INTEGER PRIMARY KEY CHECK(id=1),body TEXT NOT NULL,created TEXT NOT NULL,updated TEXT NOT NULL);
        """)
        # Local bookkeeping that is never part of the archive: when a new
        # empty local archive was created, when it was last restored from a
        # backup, and what an audit prune still keeps.  The table is additive
        # and stays out of the state body, the export, the backup archive and
        # sync.  It exists before the first audit row is written, so a prune
        # that runs early can record what it kept.
        self.db.execute("CREATE TABLE IF NOT EXISTS workspace_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL)")
        self._ensure_audit_schema()
        self._ensure_research_schema()
        ensure_workflow_schema(self.db)
        ensure_agent_schema(self.db)
        ensure_sentinel_schema(self.db)
        self.sentinel = SentinelService(
            self.db, lock=self.lock, observation_provider=self._sentinel_evidence,
            registry_provider=lambda: self.tools, log=emit)
        AgentHistory(self.db, self.lock).ensure_schema()
        try:
            if migrate:
                self.migrate()
        except Exception:
            self.db.close()
            raise
        self.db.execute("INSERT OR IGNORE INTO state VALUES(1,0,?)",(json.dumps(EMPTY),))
        # Only the node start says ``first_creation``, and only for a database
        # file that did not exist.
        if first_creation and self.path != ":memory:":
            self.db.execute("INSERT OR IGNORE INTO workspace_meta(key,value) VALUES('createdAt',?)",(now(),))
        self.sync=SyncStore(self.db)
        self.circle=CircleStore(self.db, validate_snapshot=self._public_snapshot_body)
        if artefacts_dir is None and self.path != ":memory:":
            artefacts_dir=Path(self.path).parent/"artefacts"
        self.artefacts=ArtefactStore(self.db, root=artefacts_dir)
        key_path = (None if self.path == ":memory:" else
                    Path(self.path).with_name(Path(self.path).stem + ".model.key"))
        self.billing=BillingStore(self.db, key_path=key_path, cloud=self.cloud)
        with self.lock:
            self.db.execute("BEGIN IMMEDIATE")
            try:
                self.sync.bootstrap(self.state()["state"])
                self.db.execute("COMMIT")
            except Exception:
                self.db.execute("ROLLBACK")
                raise
        if self.path != ":memory:":
            os.chmod(path, 0o600)
    RESEARCH_COLUMNS = (
        ("schedule_interval", "INTEGER"),
        ("schedule_enabled", "INTEGER NOT NULL DEFAULT 0"),
        ("next_run_at", "REAL"),
        ("max_attempts", "INTEGER NOT NULL DEFAULT 3"),
        ("fence", "INTEGER NOT NULL DEFAULT 0"),
        ("failure_kind", "TEXT"),
        ("cancel_requested", "INTEGER NOT NULL DEFAULT 0"),
        ("checkpoint", "TEXT"),
        ("last_run_at", "TEXT"),
        ("finished_at", "TEXT"),
        ("run_id", "TEXT"),
    )
    def _ensure_research_schema(self):
        """Add runtime columns to an existing database without a schema bump.

        These columns describe execution, not the ledger contract, so they are
        additive and idempotent. Existing rows keep their status and result.
        """
        with self.lock:
            present = {row["name"] for row in self.db.execute("PRAGMA table_info(research)")}
            for name, ddl in self.RESEARCH_COLUMNS:
                if name not in present:
                    self.db.execute("ALTER TABLE research ADD COLUMN %s %s" % (name, ddl))
    # ------------------------------------------------------------------ audit
    def _ensure_audit_schema(self):
        """Add the audit columns to a database written by an older build.

        The columns are additive and idempotent, and nothing is rewritten: a row
        written before them carries no outcome, which a reader shows as unknown.
        """
        with self.lock:
            present = {row["name"] for row in self.db.execute("PRAGMA table_info(audit)")}
            for name, ddl in (("actor_kind", "TEXT"), ("actor_id", "TEXT"), ("target_kind", "TEXT"),
                              ("target_id", "TEXT"), ("outcome", "TEXT"), ("request_id", "TEXT"),
                              ("detail", "TEXT NOT NULL DEFAULT '{}'")):
                if name not in present:
                    self.db.execute("ALTER TABLE audit ADD COLUMN %s %s" % (name, ddl))
    def audit(self, event, *, actor=None, target=None, outcome="ok", detail=None, stamp=None):
        """One row in this workspace's own audit table, inside the caller's transaction.

        The row names who acted, what was acted on, how it ended and the request
        it belonged to. The detail is allow-listed and scalar-only, so a row can
        never become a copy of a leg, a note or a token.
        """
        fields = audit_policy.columns(actor=actor, target=target, outcome=outcome)
        self.db.execute(
            "INSERT INTO audit(event,created,actor_kind,actor_id,target_kind,target_id,outcome,request_id,detail)"
            " VALUES(?,?,?,?,?,?,?,?,?)",
            (event, stamp or now(), fields["actor_kind"], fields["actor_id"], fields["target_kind"],
             fields["target_id"], fields["outcome"], fields["request_id"],
             audit_policy.detail_json(detail)))
        self._after_audit(fields["outcome"])
    def _after_audit(self, outcome):
        """Bound what a refused caller and a long-lived workspace can leave behind."""
        if outcome in ("denied", "failed"):
            excess = self.db.execute("SELECT COUNT(*) FROM audit WHERE outcome IN ('denied','failed')"
                                     ).fetchone()[0] - audit_policy.MAX_DENIED_ROWS
            if excess > 0:
                self.db.execute(
                    "DELETE FROM audit WHERE id IN (SELECT id FROM audit WHERE outcome IN ('denied','failed')"
                    " ORDER BY id LIMIT ?)", (excess,))
        self._audit_writes += 1
        if self._audit_writes % audit_policy.PRUNE_EVERY == 0:
            self.prune_audit()
    def prune_audit(self):
        """Apply the retention policy; when rows went, record what is still kept."""
        deleted = self.audit_policy.prune(self.db)
        if deleted:
            oldest = self.db.execute("SELECT MIN(created) FROM audit").fetchone()[0]
            self.db.execute("INSERT INTO workspace_meta(key,value) VALUES('auditOldestRetained',?) "
                            "ON CONFLICT(key) DO UPDATE SET value=excluded.value", (oldest or now(),))
        return deleted
    def _rollback(self):
        """Undo the open transaction; the error that stopped it stays the one reported."""
        try:
            if self.db.in_transaction:
                self.db.execute("ROLLBACK")
        except sqlite3.Error as failure:
            emit("workspace.rollback_failed", code=type(failure).__name__)
    def _audit_failure(self, event, error, *, target=None, detail=None):
        """A row for an attempt that did not happen; a lost row never replaces the error."""
        outcome, code = audit_policy.outcome_for(error)
        try:
            self.audit(event, target=target, outcome=outcome, detail=dict(detail or {}, code=code))
        except Exception as failure:
            emit("audit.write_failed", code=type(failure).__name__)
    @contextlib.contextmanager
    def _auditing(self, event, *, target=None, detail=None):
        """An ok row when the block completes; a denied or failed row when it raises."""
        try:
            yield
        except Exception as error:
            self._audit_failure(event, error, target=target, detail=detail)
            raise
        else:
            self.audit(event, target=target, detail=detail)
    def _schema_version(self):
        row = self.db.execute("SELECT MAX(version) FROM schema_version").fetchone()
        return row[0] or 0
    def _set_schema_version(self, version):
        self.db.execute("DELETE FROM schema_version")
        self.db.execute("INSERT INTO schema_version VALUES(?)",(version,))
    @contextlib.contextmanager
    def _migration_lock(self):
        """Serialise migrations across processes sharing one database file.

        SQLite already serialises writes, but the read version → migrate →
        write sequence must also be exclusive or two containers can both try
        to apply the same upgrade. The lock file stays in place: unlinking it
        would let a second process lock a new inode while the first holds the
        old one.
        """
        if self.path == ":memory:" or fcntl is None:
            yield
            return
        lock_path = Path(self.path).with_name(Path(self.path).name + ".migration.lock")
        handle = open(lock_path, "a+")
        try:
            os.chmod(lock_path, 0o600)
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
            yield
        finally:
            try:
                fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
            finally:
                handle.close()
    def _pre_migration_backup(self, stored):
        """Copy the database before changing it so a failed upgrade is recoverable."""
        if self.path == ":memory:":
            return None
        stamp = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
        name = Path(self.path).name
        target = Path(self.path).with_name(f"{name}.pre-migration-v{stored}-{stamp}.db")
        with sqlite3.connect(target) as destination:
            self.db.backup(destination)
        os.chmod(target, 0o600)
        emit("migration.backup", schema=stored)
        return target
    def migrate(self):
        """Apply pending schema migrations once and publish readiness."""
        self._ensure_research_schema()
        stored = self._schema_version()
        if self.readiness is not None:
            self.readiness.migrate(SCHEMA_VERSION)
        try:
            if stored > SCHEMA_VERSION:
                raise SchemaError("unsupported_future_version",
                    "Database schema v%d is newer than this build (v%d). See docs/MIGRATIONS.md." % (stored, SCHEMA_VERSION),
                    {"version": stored, "supported": SCHEMA_VERSION})
            with self._migration_lock():
                stored = self._schema_version()
                if stored > SCHEMA_VERSION:
                    raise SchemaError("unsupported_future_version",
                        "Database schema v%d is newer than this build (v%d). See docs/MIGRATIONS.md." % (stored, SCHEMA_VERSION),
                        {"version": stored, "supported": SCHEMA_VERSION})
                if stored < SCHEMA_VERSION:
                    if stored:
                        self._pre_migration_backup(stored)
                    if stored == 0:
                        self._set_schema_version(SCHEMA_VERSION)
                    else:
                        row = self.db.execute("SELECT body FROM state WHERE id=1").fetchone()
                        body = json.loads(row["body"]) if row else EMPTY
                        migrated = normalize_archive(body, AIRPORTS)
                        self.db.execute("BEGIN IMMEDIATE")
                        try:
                            self.db.execute("UPDATE state SET revision=revision+1,body=? WHERE id=1",(json.dumps(migrated),))
                            self._set_schema_version(SCHEMA_VERSION)
                            self.audit("schema.migrated",actor=("system",None),target=("schema",None))
                            self.db.execute("COMMIT")
                        except Exception:
                            self.db.execute("ROLLBACK")
                            raise
                    if stored:
                        self.migrations_applied = 1
                        emit("migration.applied", schema=SCHEMA_VERSION, migrations=1)
        except Exception as error:
            if self.readiness is not None:
                self.readiness.fail(type(error).__name__)
            emit("migration.failed", code=type(error).__name__)
            raise
        if self.readiness is not None:
            self.readiness.mark_ready(SCHEMA_VERSION, self.migrations_applied)
        if getattr(self, "sync", None) is not None:
            with self.lock:
                self.db.execute("BEGIN IMMEDIATE")
                try:
                    self.sync.bootstrap(self.state()["state"])
                    self.db.execute("COMMIT")
                except Exception:
                    self.db.execute("ROLLBACK")
                    raise
        return self.migrations_applied
    def close(self):
        # A worker may already be reading this workspace when a tenant is
        # deleted. Never close SQLite underneath that read.
        with self.lock:
            self.flight_reviews.clear()
            self.artefacts.close()
            self.db.close()
    def flight_revision(self):
        with self.lock:
            return self.db.execute("SELECT revision FROM state").fetchone()[0]
    def state(self):
        with self.lock:
            r = self.db.execute("SELECT * FROM state").fetchone()
            return {"revision":r["revision"],"state":json.loads(r["body"])}
    @staticmethod
    def _snapshot_body(body):
        data = json.loads(body) if isinstance(body,str) else body
        if isinstance(data,dict):
            data = dict(data)
            data["memory"] = []
            data["entityFacts"] = []
        return json.dumps(data)
    def _remember_snapshot(self, body):
        self.db.execute("INSERT INTO snapshots(body,created) VALUES(?,?)",(self._snapshot_body(body),now()))
        self.db.execute("DELETE FROM snapshots WHERE id NOT IN (SELECT id FROM snapshots ORDER BY id DESC LIMIT 20)")
        for row in self.db.execute("SELECT id,body FROM snapshots").fetchall():
            try:
                data = json.loads(row["body"])
            except (TypeError,ValueError):
                continue
            if not isinstance(data,dict) or (not data.get("memory") and not data.get("entityFacts")):
                continue
            cleaned = dict(data)
            cleaned["memory"] = []
            cleaned["entityFacts"] = []
            self.db.execute("UPDATE snapshots SET body=? WHERE id=?",(json.dumps(cleaned),row["id"]))
    def save(self, state, revision):
        # Validation runs without the lock, so the row that says the save did
        # not happen takes it for itself.
        try:
            state = validate_state(state)
        except Exception as error:
            with self.lock:
                self._audit_failure("state.saved",error,target=("state",None))
            raise
        with self.lock:
            self.db.execute("BEGIN IMMEDIATE")
            try:
                old = self.db.execute("SELECT * FROM state").fetchone()
                if revision != old["revision"]:
                    raise DomainError("Workspace changed. Reload before saving.",409)
                self._remember_snapshot(old["body"])
                self.db.execute("UPDATE state SET revision=revision+1,body=? WHERE id=1",(json.dumps(state),))
                self.sync.record(json.loads(old["body"]),state)
                self.audit("state.saved",target=("state",None))
                self.db.execute("COMMIT")
            except Exception as error:
                self._rollback()
                self._audit_failure("state.saved",error,target=("state",None))
                raise
        return self.state()
    def sync_status(self):
        with self.lock:
            return self.sync.status()
    def sync_bundle(self, since=0):
        with self.lock:
            return self.sync.bundle(since)
    def merge_sync(self, bundle):
        with self.lock:
            self.db.execute("BEGIN IMMEDIATE")
            try:
                result=self.sync.merge(bundle)
                stats=result["stats"]
                state_changed=False
                revision=None
                if result["touched"]:
                    current=self.state()
                    merged=self.sync.materialize(current["state"],result["touched"])
                    if merged is not current:
                        merged=validate_state(merged)
                        body=json.dumps(merged)
                        old=self.db.execute("SELECT body FROM state WHERE id=1").fetchone()
                        if body!=old["body"]:
                            self._remember_snapshot(old["body"])
                            self.db.execute("UPDATE state SET revision=revision+1,body=? WHERE id=1",(body,))
                            self.audit("sync.merged",target=("sync",None),
                                       detail={"applied":stats["applied"],"skipped":stats["skipped"],
                                               "conflicts":stats["conflicts"]})
                            state_changed=True
                            revision=self.db.execute("SELECT revision FROM state WHERE id=1").fetchone()[0]
                self.db.execute("COMMIT")
            except Exception as error:
                self._rollback()
                self._audit_failure("sync.merged",error,target=("sync",None))
                raise
        return {"applied":stats["applied"],"skipped":stats["skipped"],
                "conflicts":stats["conflicts"],"stateChanged":state_changed,
                "revision":revision,
                "cursor":self.db.execute("SELECT COALESCE(MAX(seq),0) FROM sync_ops").fetchone()[0]}
    def resolve_sync_conflict(self, ident, action):
        with self.lock:
            info=self.sync.resolve(ident,action)
            if info["resolved"]!="restored":
                self.sync.mark_resolved(info["id"],info["resolved"])
                return info
            current=self.state()
            flight=next((item for item in current["state"]["flights"]
                         if item["id"]==info["flightId"]),None)
            if flight is None:
                raise DomainError("The flight in this conflict no longer exists",409)
            updated=dict(flight)
            if info["restored"] is None:
                updated.pop(info["field"],None)
            else:
                updated[info["field"]]=info["restored"]
            state=dict(current["state"])
            state["flights"]=[updated if item["id"]==flight["id"] else item for item in current["state"]["flights"]]
            self.save(state,current["revision"])
            self.sync.mark_resolved(info["id"],"restored")
            info.pop("restored",None)
            return info
    def sync_create_peer(self,label):
        with self.lock:
            return self.sync.create_peer(label)
    def sync_peers(self):
        with self.lock:
            return self.sync.peers()
    def sync_revoke_peer(self,ident):
        with self.lock:
            return self.sync.revoke_peer(ident)
    def authenticate_sync_peer(self,token):
        with self.lock:
            return self.sync.authenticate_peer(token)
    # -------------------------------------------------------------- circle
    def circle_status(self):
        with self.lock:
            state=self.state()["state"]
            return self.circle.status(state,flight_months(state))
    def circle_identity(self,body):
        with self.lock:
            return self.circle.set_identity(body.get("handle"),body.get("displayName"),
                                            body.get("avatarTone"))
    def circle_publish(self,snapshot):
        with self.lock, self._auditing("circle.passport.published",target=("passport",None)):
            months=flight_months(self.state()["state"])
            return self.circle.publish(snapshot,months)
    def circle_revoke_passport(self):
        with self.lock, self._auditing("circle.passport.revoked",target=("passport",None)):
            return self.circle.revoke_passport()
    def circle_rotate_key(self):
        with self.lock, self._auditing("circle.passport.rotated",target=("passport",None)):
            return self.circle.rotate_key()
    def circle_passport(self):
        with self.lock:
            return self.circle.passport_document()
    def circle_import_passport(self,document,confirm_pin=False):
        with self.lock, self._auditing("circle.passport.imported",target=("passport",None)):
            return self.circle.import_passport(document,confirm_pin=bool(confirm_pin))
    def circle_delist_passport(self,peer_id):
        with self.lock, self._auditing("circle.passport.delisted",target=("passport",peer_id)):
            return self.circle.delist_passport(peer_id)
    def circle_passports(self):
        with self.lock:
            return {"passports":self.circle.passports()}
    def circle_follows(self):
        with self.lock:
            return {"follows":self.circle.follows()}
    def circle_follow_request(self,peer):
        with self.lock:
            return self.circle.request_follow(peer)
    def circle_follow_accept(self,peer):
        with self.lock:
            return self.circle.accept_follow(peer)
    def circle_follow_import(self,document):
        with self.lock, self._auditing("circle.follow.imported",target=("follow",None)):
            return self.circle.import_follow(document)
    def circle_follow_revoke(self,peer,direction=None):
        with self.lock:
            return self.circle.revoke_follow(peer,direction)
    def circle_blocks(self):
        with self.lock:
            return {"blocks":self.circle.blocks()}
    def circle_block(self,body):
        with self.lock, self._auditing("circle.block",target=("block",body.get("peerId"))):
            return self.circle.block(body.get("peerId"),body.get("reason") or "")
    def circle_unblock(self,peer):
        with self.lock:
            return self.circle.unblock(peer)
    def circle_report(self,body):
        with self.lock:
            return self.circle.report(body.get("peerId"),body.get("reason"),
                                      body.get("detail") or "",body.get("evidence") or "passport")
    def circle_moderation(self):
        with self.lock:
            return self.circle.moderation()
    def circle_resolve_report(self,ident,action):
        with self.lock:
            return self.circle.resolve_report(ident,action)
    def circle_trips(self):
        with self.lock:
            return {"trips":self.circle.trips()}
    def circle_save_trip(self,body):
        with self.lock:
            return self.circle.save_trip(body.get("flightId"),body.get("title"),
                                         body.get("body"),self.state()["state"])
    def circle_delete_trip(self,ident):
        with self.lock:
            return self.circle.delete_trip(ident)
    def circle_shares(self):
        with self.lock:
            return {"shares":self.circle.shares()}
    def circle_share(self,flight_ids):
        with self.lock:
            try:
                document=self.circle.share(flight_ids,self.state()["state"])
            except Exception as error:
                self._audit_failure("circle.share.created",error,target=("share",None))
                raise
            # The row names the share the node itself issued, never one a caller sent.
            self.audit("circle.share.created",target=("share",document.get("shareId")))
            return document
    def circle_import_share(self,document):
        with self.lock:
            try:
                result=self.circle.import_share(document)
            except Exception as error:
                self._audit_failure("circle.share.imported",error,target=("share",None))
                raise
            # The id is the one the node validated and stored, not the one that was sent.
            self.audit("circle.share.imported",target=("share",result.get("shareId")))
            return result
    def circle_revoke_share(self,ident):
        with self.lock, self._auditing("circle.share.revoked",target=("share",ident)):
            return self.circle.revoke_share(ident)
    def circle_twins(self):
        with self.lock:
            return {"twins":self.circle.twins(self.state()["state"])}
    # ------------------------------------------------------------- billing
    def billing_status(self):
        with self.lock:
            return self.billing.status()
    def billing_subscription(self):
        with self.lock:
            return self.billing.subscription()
    def billing_set_plan(self,plan):
        with self.lock, self._auditing("billing.plan.changed",target=("plan",None),detail={"plan":plan}):
            return self.billing.change_plan(plan)
    def billing_cancel_subscription(self):
        with self.lock, self._auditing("billing.plan.cancelled",target=("plan",None)):
            return self.billing.cancel()
    def billing_budget(self):
        with self.lock:
            return self.billing.budget_state()
    def billing_set_budget(self,value):
        with self.lock, self._auditing("billing.budget.updated",target=("budget",None)):
            return self.billing.set_budget(value)
    def billing_issue_statement(self,month=None):
        with self.lock, self._auditing("billing.invoice.issued",target=("invoice",month)):
            return self.billing.issue(month)
    billing_issue_invoice=billing_issue_statement
    def billing_statements(self):
        with self.lock:
            return {"statements":self.billing.statements(),"invoices":self.billing.statements()}
    billing_invoices=billing_statements
    def billing_statement(self,month):
        with self.lock:
            return self.billing.statement(month)
    billing_invoice=billing_statement
    def billing_reconcile(self,month):
        with self.lock:
            return self.billing.reconcile(month)
    def billing_key_status(self):
        with self.lock:
            return self.billing.key_status()
    def billing_set_key(self,value):
        # The row says that a key was set, never what the key is.
        with self.lock, self._auditing("billing.key.set",target=("key",None)):
            return self.billing.set_model_key(value)
    def billing_revoke_key(self):
        with self.lock, self._auditing("billing.key.revoked",target=("key",None)):
            return self.billing.revoke_model_key()
    def backup(self):
        with self.lock:
            research=self.list_research()
            for item in research:
                item["request"]=json.loads(self.db.execute("SELECT request FROM research WHERE id=?",(item["id"],)).fetchone()[0])
            return {"format":"aerion-workspace-v1","state":self.state()["state"],"research":research,"exported":now()}
    def restore_backup(self, archive, revision):
        if archive.get("format") != "aerion-workspace-v1":
            raise DomainError("Unsupported workspace backup")
        state=validate_state(archive.get("state"))
        research=archive.get("research")
        if not isinstance(research,list) or len(research)>500:
            raise DomainError("Invalid research archive")
        identifiers=set()
        for r in research:
            if not isinstance(r,dict) or not isinstance(r.get("id"),str) or not r["id"] or r["id"] in identifiers:
                raise DomainError("Invalid research identity")
            identifiers.add(r["id"])
            if r.get("status") not in ["queued","running","ready","selected","reviewed","failed","cancelled"]:
                raise DomainError("Invalid research status")
            if not isinstance(r.get("request"),dict) or not isinstance(r.get("title"),str):
                raise DomainError("Invalid research request")
            req=r["request"]
            if not isinstance(req.get("origins"),list) or not req["origins"] or any(c not in AIRPORTS for c in req["origins"]):
                raise DomainError("Invalid research origins")
            if not isinstance(req.get("maxKm"),int) or not 100<=req["maxKm"]<=20000:
                raise DomainError("Invalid research range")
            targets=req.get("targets")
            if targets is not None:
                if not isinstance(targets,dict):raise DomainError("Invalid research targets")
                for key in ("variant","airline","cabin"):
                    value=targets.get(key)
                    if value is not None and (not isinstance(value,str) or len(value)>16):
                        raise DomainError("Invalid research targets")
            if not isinstance(r.get("evidence",[]),list):
                raise DomainError("Invalid evidence")
            for e in r.get("evidence",[]):
                if not isinstance(e,dict) or urlparse(str(e.get("url",""))).scheme!="https" or not isinstance(e.get("claim"),str):
                    raise DomainError("Invalid evidence source")
        with self.lock:
            self.db.execute("BEGIN IMMEDIATE")
            try:
                old=self.db.execute("SELECT * FROM state").fetchone()
                if old["revision"]!=revision:raise DomainError("Workspace changed before restore",409)
                # Retain a complete recovery file before replacing either ledger or research.
                recovery=Path(self.path).with_name("before-restore-"+str(time.time_ns())+".private.json")
                with open(recovery,"x",encoding="utf-8") as out:json.dump(self.backup(),out,ensure_ascii=False)
                os.chmod(recovery,0o600)
                self._remember_snapshot(old["body"])
                self.db.execute("UPDATE state SET revision=revision+1,body=? WHERE id=1",(json.dumps(state),))
                self.sync.record(json.loads(old["body"]),state)
                self.db.execute("DELETE FROM research")
                for r in research:
                    req=dict(r["request"])
                    req.setdefault("ledger",state["flights"])
                    # Imported pending jobs require explicit retry so they never execute implicitly.
                    status=r["status"] if r["status"] not in ["queued","running"] else "cancelled"
                    self.db.execute("""INSERT INTO research(id,title,status,request,result,created,updated,attempts,error,selected,review,evidence)
                      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)""",
                      (r["id"],r["title"],status,json.dumps(req),json.dumps(r.get("result")),r.get("created",now()),now(),
                       0,None,r.get("selected"),str(r.get("review","")),json.dumps(r.get("evidence",[]))))
                # A restore keeps the creation time and marks the restore.
                self.db.execute("INSERT INTO workspace_meta(key,value) VALUES('restoredAt',?) "
                                "ON CONFLICT(key) DO UPDATE SET value=excluded.value",(now(),))
                self.audit("workspace.restored",target=("state",None))
                self.db.execute("COMMIT")
            except Exception as error:
                self._rollback()
                self._audit_failure("workspace.restored",error,target=("state",None))
                raise
        return self.state()

    @staticmethod
    def _iso(epoch):
        if epoch is None:
            return None
        return dt.datetime.fromtimestamp(float(epoch), dt.timezone.utc).isoformat()

    def workflow(self, principal=None):
        """Return the durable workflow kernel scoped to the authenticated principal.

        In single-user mode the bearer token already authenticated the local
        principal, whose tenant is ``local``.  With tenancy enabled the caller
        passes the principal resolved from the session, and the tenant is its
        workspace id; a principal without a workspace is refused.
        """
        tenant = LOCAL_TENANT if principal is None else principal_tenant(principal)
        return WorkflowRuntime(self.db, self.lock, tenant)

    def agent_team(self, principal=None, config=None):
        """Return the L0-L4 level router scoped to the authenticated principal.

        The tenant is derived exactly as for :meth:`workflow`; per-level
        budgets come only from ``config`` and stay unset when not supplied.
        """
        tenant = LOCAL_TENANT if principal is None else principal_tenant(principal)
        return AgentTeam(self.db, self.lock, tenant, config=config)

    def _append_event(self, research_id, kind, payload=None, run_id=None, at=None):
        """Append one bounded event. The newest 200 events per brief are kept."""
        stamp = at or now()
        body = json.dumps(payload or {}, ensure_ascii=False, sort_keys=True)
        with self.lock:
            row = self.db.execute("SELECT COALESCE(MAX(seq),0)+1 FROM research_events WHERE research_id=?",
                                  (research_id,)).fetchone()
            seq = int(row[0])
            self.db.execute("INSERT INTO research_events(research_id,run_id,seq,at,kind,payload) VALUES(?,?,?,?,?,?)",
                            (research_id, run_id, seq, stamp, kind, body))
            self.db.execute("DELETE FROM research_events WHERE research_id=? AND id NOT IN "
                            "(SELECT id FROM research_events WHERE research_id=? ORDER BY id DESC LIMIT 200)",
                            (research_id, research_id))
        return seq

    def _events(self, research_id, limit=50):
        rows = self.db.execute("SELECT * FROM research_events WHERE research_id=? ORDER BY seq DESC LIMIT ?",
                               (research_id, max(1, int(limit)))).fetchall()
        return [{"seq": row["seq"], "at": row["at"], "kind": row["kind"], "runId": row["run_id"],
                 "payload": json.loads(row["payload"])} for row in reversed(rows)]

    def _runs(self, research_id, limit=20):
        rows = self.db.execute("SELECT * FROM research_runs WHERE research_id=? ORDER BY started DESC LIMIT ?",
                               (research_id, max(1, int(limit)))).fetchall()
        return [{"id": row["id"], "researchId": row["research_id"], "fence": row["fence"],
                 "trigger": row["trigger"], "status": row["status"], "started": row["started"],
                 "finished": row["finished"], "attempt": row["attempt"], "error": row["error"],
                 "failureKind": row["failure_kind"], "toolCalls": row["tool_calls"],
                 "checkpointStage": (json.loads(row["checkpoint"]).get("stage")
                                     if row["checkpoint"] else None)} for row in rows]

    def _approvals(self, research_id, limit=20):
        rows = self.db.execute("SELECT * FROM research_approvals WHERE research_id=? ORDER BY created DESC LIMIT ?",
                               (research_id, max(1, int(limit)))).fetchall()
        return [{"id": row["id"], "action": row["action"], "scope": row["scope"],
                 "approved": bool(row["approved"]), "note": row["note"],
                 "created": row["created"], "runId": row["run_id"]} for row in rows]

    def _checkpoint(self, research_id, run_id, fence, checkpoint):
        with self.lock:
            self.db.execute("UPDATE research SET checkpoint=?,updated=? WHERE id=? AND fence=? AND status='running'",
                            (json.dumps(checkpoint, ensure_ascii=False), now(), research_id, fence))
            self.db.execute("UPDATE research_runs SET checkpoint=? WHERE id=?",
                            (json.dumps(checkpoint, ensure_ascii=False), run_id))

    def _finish_run(self, research_id, run_id, fence, status, result=None, error=None,
                    failure_kind=None, now_epoch=None, finished=None):
        """Write a result only if this run still owns the fence."""
        stamp = finished or now()
        epoch = time.time() if now_epoch is None else now_epoch
        result_status = {"ready", "selected", "reviewed", "no_covered_path", "budget_exhausted"}
        with self.lock:
            row = self.db.execute("SELECT * FROM research WHERE id=?", (research_id,)).fetchone()
            if row is None:
                return False
            owns = row["fence"] == fence and row["status"] == "running" and row["run_id"] == run_id
            if not owns:
                self.db.execute("UPDATE research_runs SET status='discarded',finished=?,error=? WHERE id=?",
                                (stamp, "fence mismatch: a newer run owns the brief", run_id))
                self._append_event(research_id, "run.discarded",
                                   {"reason": "fence", "runId": run_id}, run_id, stamp)
                return False
            if status in result_status and result is not None:
                interval = row["schedule_interval"] if row["schedule_enabled"] else None
                next_run = (epoch + interval) if interval else None
                self.db.execute("UPDATE research SET status=?,result=?,error=NULL,failure_kind=NULL,"
                                "lease=NULL,run_id=?,checkpoint=NULL,last_run_at=?,finished_at=?,updated=? "
                                "WHERE id=? AND fence=? AND status='running'",
                                (status, json.dumps(result), run_id, stamp, stamp, stamp, research_id, fence))
                self.db.execute("UPDATE research SET next_run_at=? WHERE id=?",
                                (next_run, research_id))
                outcome = {"status": status, "nextRunAt": self._iso(next_run)}
            else:
                self.db.execute("UPDATE research SET status=?,error=?,failure_kind=?,lease=NULL,"
                                "finished_at=?,updated=? WHERE id=? AND fence=? AND status='running'",
                                (status, error, failure_kind, stamp, stamp, research_id, fence))
                outcome = {"status": status, "error": error, "failureKind": failure_kind}
            self.db.execute("UPDATE research_runs SET status=?,finished=?,error=?,failure_kind=? WHERE id=?",
                            (status, stamp, error, failure_kind, run_id))
        self._append_event(research_id, "run." + ("completed" if status in result_status else "failed"),
                           outcome, run_id, stamp)
        return True

    def _retry_or_fail(self, research_id, run_id, fence, error, failure_kind, retryable,
                       now_epoch=None, retry_in=None):
        stamp = now()
        epoch = time.time() if now_epoch is None else now_epoch
        with self.lock:
            row = self.db.execute("SELECT * FROM research WHERE id=?", (research_id,)).fetchone()
            if row is None or row["fence"] != fence or row["status"] != "running":
                self.db.execute("UPDATE research_runs SET status='discarded',finished=?,error=? WHERE id=?",
                                (stamp, "fence mismatch after failure", run_id))
                return False
            attempts = int(row["attempts"] or 0)
            maximum = int(row["max_attempts"] or 3)
            can_retry = bool(retryable) and attempts < maximum and not row["cancel_requested"]
            if can_retry:
                delay = retry_delay(attempts) if retry_in is None else max(0, int(retry_in))
                next_run = epoch + delay
                self.db.execute("UPDATE research SET status='queued',lease=NULL,error=?,failure_kind=?,"
                                "next_run_at=?,updated=? WHERE id=? AND fence=? AND status='running'",
                                (error, failure_kind, next_run, stamp, research_id, fence))
                self.db.execute("UPDATE research_runs SET status='retry_wait',finished=?,error=?,failure_kind=? WHERE id=?",
                                (stamp, error, failure_kind, run_id))
                outcome = {"error": error, "failureKind": failure_kind, "attempts": attempts,
                           "maxAttempts": maximum, "retryInSeconds": delay}
            else:
                self.db.execute("UPDATE research SET status='failed',lease=NULL,error=?,failure_kind=?,"
                                "next_run_at=NULL,finished_at=?,updated=? WHERE id=? AND fence=? AND status='running'",
                                (error, failure_kind, stamp, stamp, research_id, fence))
                self.db.execute("UPDATE research_runs SET status='failed',finished=?,error=?,failure_kind=? WHERE id=?",
                                (stamp, error, failure_kind, run_id))
                outcome = {"error": error, "failureKind": failure_kind, "attempts": attempts,
                           "maxAttempts": maximum, "retryInSeconds": None}
        self._append_event(research_id, "run.retry" if can_retry else "run.failed",
                           outcome, run_id, stamp)
        return can_retry

    def _brief(self, body):
        title = str(body.get("title","")).strip()
        origins = body.get("origins",[])
        if not title or len(title)>160 or not isinstance(origins,list) or not 1<=len(origins)<=5 or any(x not in AIRPORTS for x in origins):
            raise DomainError("Provide a title and 1–5 valid departure airports")
        try:
            maximum=int(body.get("maxKm",5000))
        except (TypeError,ValueError):
            raise DomainError("Invalid distance")
        if not 100<=maximum<=20000:
            raise DomainError("Distance must be 100–20000 km")
        variant = _yes(body.get("targetVariant"))
        airline = _yes(body.get("targetAirline"))
        cabin = _yes(body.get("cabin"))
        if variant and not _VARIANT_PATTERN.match(variant):
            raise DomainError("targetVariant must be an ICAO aircraft designator")
        if airline and not _CARRIER_PATTERN.match(airline):
            raise DomainError("targetAirline must be a 2-3 character airline code")
        if cabin and cabin not in ("F", "J", "W", "Y"):
            raise DomainError("cabin must be F, J, W or Y")
        notes = str(body.get("notes",""))[:1000]
        try:
            mission = compile_mission({
                "title":title,"origins":origins,"maxKm":maximum,"notes":notes,
                "targetVariant":variant or None,"targetAirline":airline or None,
                "cabin":cabin or None,
                "destination":body.get("destination") or body.get("destinations"),
                "category":body.get("category"),"text":body.get("text"),
                "researchPolicy":body.get("researchPolicy"),
                "schedule":body.get("schedule"),
            },airports=AIRPORTS)
        except MissionError as error:
            raise DomainError(str(error),400) from error
        return {"title":title,"origins":origins,"maxKm":maximum,"notes":notes,
                "variant":variant or None,"airline":airline or None,
                "cabin":cabin or None,"mission":mission}
    @staticmethod
    def _draft_view(mission):
        constraints = {}
        for item in mission.get("constraints") or []:
            constraints.setdefault(item["kind"], item["value"])
        return {
            "origins": constraints.get("origin") or [],
            "destination": constraints.get("destination") or [],
            "maxKm": constraints.get("distance"),
            "targetVariant": constraints.get("aircraft") or "",
            "targetAirline": constraints.get("airline") or "",
            "cabin": constraints.get("cabin") or "",
            "category": (mission.get("goal") or {}).get("completion", {}).get("category") or "",
            "target": (mission.get("goal") or {}).get("completion", {}).get("target") or 1,
            "text": (mission.get("goal") or {}).get("text") or "",
            "unresolvedEntities": mission.get("unresolvedEntities") or [],
        }
    def draft(self, body, model=None):
        """Compile a Mission DSL draft. Never executes research or returns evidence."""
        base = self._brief(body)
        mission = base["mission"]
        status = model.status() if model is not None else {}
        result = {"source": "deterministic", "draft": self._draft_view(mission),
                  "model": None, "reason": None, "ignored": [], "unknowns": []}
        if model is None or not model.enabled:
            result["reason"] = status.get("reason") or ("disabled" if not status.get("configured") else "unavailable")
            return result
        try:
            proposal = model.draft(body, key=self.billing.model_key())
        except LocalModelError as error:
            result["reason"] = error.code
            return result
        fields = proposal.get("fields") or {}
        explicit = {item["kind"] for item in mission.get("constraints") or []}
        merged = dict(body)
        ignored = []
        for kind, key in (("origin", "origins"), ("destination", "destination"),
                          ("distance", "maxKm"), ("aircraft", "targetVariant"),
                          ("airline", "targetAirline"), ("cabin", "cabin")):
            if kind in explicit:
                if key in fields:
                    ignored.append(key)
                continue
            if key in fields:
                merged[key] = fields[key]
        for key in ("category", "text"):
            if key in fields:
                merged[key] = fields[key]
        if "target" in fields and not body.get("target"):
            merged["target"] = fields["target"]
        try:
            refined = self._brief(merged)
        except DomainError:
            result["reason"] = "invalid_draft"
            result["ignored"] = ignored
            return result
        if (refined["mission"].get("unresolvedEntities") or []) != (mission.get("unresolvedEntities") or []):
            result["reason"] = "unresolved_entity"
            result["ignored"] = ignored
            return result
        with self.lock:
            self.billing.record_model_draft(proposal.get("model"))
        return {"source": "model", "draft": self._draft_view(refined["mission"]),
                "model": proposal.get("model"), "reason": None,
                "ignored": ignored, "unknowns": proposal.get("unknowns") or []}
    # Keys of a stored research request that only the server writes (#230). A
    # request body that carries one is refused before anything is compiled.
    RESERVED_REQUEST_KEYS = ("preview", "derivedFrom", "blocked", "briefSha256")

    def enqueue(self, body, now_epoch=None):
        if not isinstance(body, dict):
            raise DomainError("A research request must be an object")
        reserved = [key for key in self.RESERVED_REQUEST_KEYS if key in body]
        if reserved:
            raise DomainError("A research request cannot set " + ", ".join(reserved), 422)
        base = self._brief(body)
        title = base["title"]
        request={"origins":base["origins"],"maxKm":base["maxKm"],
                 "notes":base["notes"],
                 "targets":{"variant":base["variant"],"airline":base["airline"],"cabin":base["cabin"]},
                 "mission":base["mission"]}
        try:
            max_attempts=int(body.get("maxAttempts",3))
        except (TypeError,ValueError):
            raise DomainError("maxAttempts must be an integer between 1 and 5")
        if not 1<=max_attempts<=5:
            raise DomainError("maxAttempts must be an integer between 1 and 5")
        schedule=request["mission"].get("schedule") or {}
        enabled=bool(schedule.get("enabled"))
        interval=int(schedule["intervalSeconds"]) if enabled else None
        epoch=time.time() if now_epoch is None else float(now_epoch)
        # An optional client confirmation UUID doubles as the existing job
        # identifier. It expires with the job, never bypasses workspace auth,
        # and needs neither a second store nor a copy of the private brief.
        rid = body["submissionId"] if "submissionId" in body else str(uuid.uuid4())
        try:
            parsed = uuid.UUID(rid) if isinstance(rid, str) else None
        except ValueError:
            parsed = None
        if not parsed or parsed.version != 4 or str(parsed) != rid:
            raise DomainError("submissionId must be a canonical UUIDv4", 400)
        # A worker must never claim a job before its first timeline event.
        # This connection uses autocommit, so begin the transaction explicitly.
        with self.lock, self.db:
            self.db.execute("BEGIN IMMEDIATE")
            prior = self.db.execute(
                "SELECT title,request,max_attempts FROM research WHERE id=?", (rid,)
            ).fetchone()
            if prior is not None:
                stored = json.loads(prior["request"])
                stored.pop("ledger", None)
                # Compilation assigns a new mission UUID on every call.
                # Keep the original snapshot and compare all caller inputs.
                stored.get("mission", {}).pop("missionId", None)
                request["mission"].pop("missionId", None)
                if (prior["title"] != title or prior["max_attempts"] != max_attempts
                        or stored != request):
                    raise DomainError("Confirmation already used for a different brief", 409)
            else:
                self._insert_job(rid, title, request, max_attempts, interval, enabled, epoch)
        return self.get(rid)
    def _insert_job(self, rid, title, request, max_attempts, interval, enabled, epoch):
        """Store one queued job and its first event.

        The caller holds the lock and an open transaction, so a job is never
        visible before its first timeline event, and the consent event and the
        preview job of a re-plan (#230) are stored together or not at all.
        """
        self.billing.assert_brief_allowed()
        request["ledger"] = self.state()["state"]["flights"]
        stamp = now()
        self.db.execute(
            "INSERT INTO research(id,title,status,request,created,updated,"
            "schedule_interval,schedule_enabled,next_run_at,max_attempts) "
            "VALUES(?,?,'queued',?,?,?,?,?,?,?)",
            (rid, title, json.dumps(request), stamp, stamp, interval, int(enabled),
             epoch, max_attempts))
        self._append_event(rid, "research.enqueued",
                            {"trigger": "schedule" if enabled else "manual",
                             "intervalSeconds": interval}, at=stamp)
    def get(self,rid,history=True):
        with self.lock:
            row=self.db.execute("SELECT * FROM research WHERE id=?",(rid,)).fetchone()
            if row is None: raise DomainError("Research not found",404)
            r=dict(row)
            checkpoint=r.pop("checkpoint",None)
            for k in ["request","result","evidence"]:
                r[k]=json.loads(r[k]) if r[k] else None
            # Captured private ledger is used by worker, never needed by the research UI.
            r["request"].pop("ledger",None)
            r["failureKind"]=r.get("failure_kind")
            r["maxAttempts"]=r.get("max_attempts") or 3
            r["nextRunAt"]=self._iso(r.get("next_run_at"))
            r["lastRunAt"]=r.get("last_run_at")
            r["finishedAt"]=r.get("finished_at")
            r["schedule"]={"enabled":bool(r.get("schedule_enabled")),
                           "intervalSeconds":r.get("schedule_interval"),
                           "nextRunAt":r["nextRunAt"],
                           "timezone":((r["request"] or {}).get("mission") or {}).get("schedule",{}).get("timezone","UTC")}
            stage=None
            if checkpoint:
                try: stage=json.loads(checkpoint).get("stage")
                except (TypeError,ValueError): stage=None
            r["checkpointStage"]=stage
            if history:
                r["runCount"]=self.db.execute("SELECT COUNT(*) FROM research_runs WHERE research_id=?",
                                              (rid,)).fetchone()[0]
                r["runs"]=self._runs(rid)
                r["events"]=self._events(rid)
                r["approvals"]=self._approvals(rid)
            return r
    def list_research(self):
        with self.lock:
            ids=[r[0] for r in self.db.execute("SELECT id FROM research ORDER BY created DESC LIMIT 500")]
            # A re-plan preview stays out of the list until it is submitted (#230).
            return [job for job in (self.get(x,history=False) for x in ids)
                    if job["request"].get("preview") is not True]
    def events(self,rid,limit=50):
        with self.lock:
            if self.db.execute("SELECT 1 FROM research WHERE id=?",(rid,)).fetchone() is None:
                raise DomainError("Research not found",404)
            try: count=max(1,min(200,int(limit)))
            except (TypeError,ValueError): raise DomainError("limit must be an integer")
            return self._events(rid,count)
    def _public_snapshot_body(self, snapshot):
        if not isinstance(snapshot, dict):
            raise DomainError("Invalid public snapshot")
        allowed = {"snapshotVersion", "kind", "generatedAt", "taxonomyVersion", "aggregates", "coverage", "airlines", "aircraft", "revokedAt", "signature"}
        if set(snapshot) != allowed:
            raise DomainError("Public snapshot fields must exactly match the allow-list")
        if not isinstance(snapshot.get("generatedAt"), str) or not snapshot["generatedAt"]:
            raise DomainError("Public snapshot needs a generation time")
        if snapshot.get("revokedAt") is not None and not isinstance(snapshot["revokedAt"], str):
            raise DomainError("Invalid public snapshot revocation time")
        if snapshot.get("snapshotVersion") != 3 or snapshot.get("kind") != "aerion-public":
            raise DomainError("Invalid public snapshot version or kind")
        if not isinstance(snapshot.get("taxonomyVersion"), str) or not snapshot["taxonomyVersion"]:
            raise DomainError("Public snapshot needs a taxonomy version")
        aggregates = snapshot.get("aggregates")
        if not isinstance(aggregates, dict) or set(aggregates) != {"flights", "airports", "airlines", "aircraft", "km"}:
            raise DomainError("Invalid public snapshot aggregates")
        for value in aggregates.values():
            if not isinstance(value, int) or isinstance(value, bool) or value < 0:
                raise DomainError("Invalid public snapshot aggregates")
        coverage = snapshot.get("coverage")
        if not isinstance(coverage, dict) or set(coverage) != {"airlines", "aircraft", "families"}:
            raise DomainError("Invalid public snapshot coverage")
        for entry in coverage.values():
            if (not isinstance(entry, dict) or set(entry) != {"seen", "total"}
                    or not isinstance(entry["seen"], int) or isinstance(entry["seen"], bool) or entry["seen"] < 0
                    or not isinstance(entry["total"], int) or isinstance(entry["total"], bool) or entry["total"] < 0
                    or entry["seen"] > entry["total"]):
                raise DomainError("Invalid public snapshot coverage")
        for field in ("airlines", "aircraft"):
            pairs = snapshot.get(field)
            if not isinstance(pairs, list):
                raise DomainError("Invalid public snapshot collections")
            for pair in pairs:
                if (not isinstance(pair, list) or len(pair) != 2
                        or not isinstance(pair[0], str) or not pair[0]
                        or not isinstance(pair[1], int) or isinstance(pair[1], bool) or pair[1] < 1):
                    raise DomainError("Invalid public snapshot collections")
        signature = snapshot.get("signature")
        if not isinstance(signature, str) or not re.fullmatch(r"[0-9a-f]{64}", signature):
            raise DomainError("Public snapshot needs a content-consistency hash")
        if self._snapshot_signature(snapshot) != signature:
            raise DomainError("Public snapshot content-consistency hash does not match its content")
        body = json.dumps(snapshot, ensure_ascii=False, sort_keys=True)
        if len(body.encode()) > 64 * 1024:
            raise DomainError("Public snapshot exceeds 64 KB", 413)
        return body
    @staticmethod
    def _snapshot_signature(snapshot):
        canonical = {
            "snapshotVersion": snapshot["snapshotVersion"],
            "kind": snapshot["kind"],
            "generatedAt": snapshot["generatedAt"],
            "taxonomyVersion": snapshot["taxonomyVersion"],
            "aggregates": {key: snapshot["aggregates"][key] for key in ("flights", "airports", "airlines", "aircraft", "km")},
            "coverage": {key: {"seen": int(snapshot["coverage"][key]["seen"]), "total": int(snapshot["coverage"][key]["total"])}
                         for key in ("airlines", "aircraft", "families")},
            "airlines": [[str(pair[0]), int(pair[1])] for pair in snapshot["airlines"]],
            "aircraft": [[str(pair[0]), int(pair[1])] for pair in snapshot["aircraft"]],
            "revokedAt": snapshot.get("revokedAt") or None,
        }
        payload = json.dumps(canonical, ensure_ascii=False, separators=(",", ":"))
        return hashlib.sha256(payload.encode()).hexdigest()
    def publish_profile(self, snapshot):
        with self.lock, self._auditing("profile.published",target=("profile",None)):
            body = self._public_snapshot_body(snapshot)
            stamp = now()
            self.db.execute("INSERT INTO profile(id,body,created,updated) VALUES(1,?,?,?) "
                            "ON CONFLICT(id) DO UPDATE SET body=excluded.body,updated=excluded.updated",
                            (body, stamp, stamp))
        return {"publishedAt": stamp, "signature": snapshot["signature"], "revokedAt": snapshot.get("revokedAt")}
    def profile_snapshot(self):
        with self.lock:
            row = self.db.execute("SELECT body FROM profile WHERE id=1").fetchone()
        if row is None:
            raise DomainError("Public profile has not been published", 404)
        return json.loads(row["body"])
    def profile_state(self):
        with self.lock:
            row = self.db.execute("SELECT body,created,updated FROM profile WHERE id=1").fetchone()
        if row is None:
            return {"published": False}
        body = json.loads(row["body"])
        return {"published": True, "publishedAt": row["created"], "updatedAt": row["updated"],
                "revokedAt": body.get("revokedAt"), "signature": body.get("signature")}
    def action(self,rid,body):
        with self.lock:
            job=self.get(rid,history=False)
            action=body.get("action")
            stamp=now()
            target=rid
            if action in ("select","review","evidence","schedule") and job["request"].get("preview") is True:
                # A re-plan preview is not a research job until it is submitted (#230).
                raise DomainError("Submit or cancel this re-plan preview first",409)
            if action=="cancel":
                # A ready re-plan preview can be discarded (#230); a ready report still cannot.
                discardable=job["request"].get("preview") is True and job["status"]=="ready"
                if job["status"] not in ["queued","running","failed"] and not discardable: raise DomainError("Cannot cancel this state",409)
                self.db.execute("UPDATE research SET status='cancelled',updated=?,schedule_enabled=0,"
                                "next_run_at=NULL,cancel_requested=1,fence=fence+1,lease=NULL WHERE id=?",(stamp,rid))
                if job.get("run_id"):
                    self.db.execute("UPDATE research_runs SET status='cancelled',finished=?,error=? "
                                    "WHERE id=? AND status IN ('running','retry_wait')",
                                    (stamp,"cancelled by the user",job["run_id"]))
                self._append_event(rid,"research.cancelled",{"from":job["status"]})
            elif action=="retry":
                if job["status"] not in ["failed","cancelled","no_covered_path","budget_exhausted"]: raise DomainError("Only failed, cancelled or uncovered research can retry",409)
                self.db.execute("UPDATE research SET status='queued',error=NULL,failure_kind=NULL,lease=NULL,"
                                "attempts=0,checkpoint=NULL,cancel_requested=0,fence=fence+1,run_id=NULL,"
                                "next_run_at=?,updated=? WHERE id=?",(time.time(),stamp,rid))
                self._append_event(rid,"research.retried",{"previousStatus":job["status"]})
            elif action=="select":
                code=body.get("airport")
                if job["status"] not in ["ready","selected"] or not job["result"] or code not in [x["code"] for x in job["result"]["candidates"]]:
                    raise DomainError("Select a candidate from this report",409)
                self.db.execute("UPDATE research SET selected=?,status='selected',updated=?,"
                                "schedule_enabled=0,next_run_at=NULL WHERE id=?",(code,stamp,rid))
                if job["schedule"]["enabled"]:
                    self._append_event(rid,"schedule.paused",{"reason":"candidate selected"})
            elif action=="review":
                if job["status"] not in ["selected","reviewed"]: raise DomainError("Select a candidate first",409)
                flights=self.state()["state"]["flights"]
                created=str(job.get("created",""))[:10]
                targets=job["request"].get("targets") or {}
                matching=[f for f in flights
                          if job["selected"] in (f.get("from"),f.get("to"))
                          and is_confirmed(f)
                          and str(f.get("date",""))>=created]
                if not matching:
                    raise DomainError("Record a leg with a confirmed passenger experience involving the selected airport on or after this research was created",409)
                if targets.get("variant") and not any(f.get("aircraftActual")==targets["variant"] for f in matching):
                    raise DomainError("The recorded leg does not confirm the target aircraft; record the actual aircraft first",409)
                if targets.get("airline") and not any(targets["airline"] in (f.get("marketingCarrier"),f.get("operatingCarrier")) for f in matching):
                    raise DomainError("The recorded leg does not include the target airline",409)
                review=str(body.get("review","")).strip()
                if not review or len(review)>2000: raise DomainError("Provide a review (1–2000 characters)")
                self.db.execute("UPDATE research SET review=?,status='reviewed',updated=?,"
                                "schedule_enabled=0,next_run_at=NULL WHERE id=?",(review,stamp,rid))
                if job["schedule"]["enabled"]:
                    self._append_event(rid,"schedule.paused",{"reason":"post-flight review recorded"})
            elif action=="evidence":
                url=str(body.get("url",""));claim=str(body.get("claim","")).strip()
                try:
                    url=validate_https_url(url)
                except UnsafeURLError as error:
                    raise DomainError("Unsafe source URL: "+str(error),400)
                if not claim or len(claim)>1500 or len(url)>2000:
                    raise DomainError("Provide HTTPS source and a concise claim")
                evidence=job["evidence"] or []
                evidence.append({"url":url,"claim":claim,"observed":stamp,"status":"user-supplied"})
                self.db.execute("UPDATE research SET evidence=?,updated=? WHERE id=?",(json.dumps(evidence[-100:]),stamp,rid))
            elif action=="schedule":
                enabled=bool(body.get("enabled"))
                interval=body.get("intervalSeconds",job["schedule"].get("intervalSeconds") or 86400)
                try:
                    interval=int(interval)
                except (TypeError,ValueError):
                    raise DomainError("intervalSeconds must be an integer between 60 and 86400")
                if not 60<=interval<=86400:
                    raise DomainError("intervalSeconds must be an integer between 60 and 86400")
                if enabled:
                    if job["status"] in ["running","selected","reviewed"]:
                        raise DomainError("Pause or finish the current state before scheduling",409)
                    next_run=time.time()+interval if job["status"]=="ready" else time.time()
                    status="ready" if job["status"]=="ready" else "queued"
                    attempts=job["attempts"] if job["status"]=="ready" else 0
                    self.db.execute("UPDATE research SET schedule_interval=?,schedule_enabled=1,"
                                    "status=?,attempts=?,error=NULL,failure_kind=NULL,next_run_at=?,updated=? WHERE id=?",
                                    (interval,status,attempts,next_run,stamp,rid))
                    self._append_event(rid,"schedule.enabled",{"intervalSeconds":interval,"nextRunAt":self._iso(next_run)})
                else:
                    self.db.execute("UPDATE research SET schedule_enabled=0,next_run_at=NULL,updated=? WHERE id=?",
                                    (stamp,rid))
                    self._append_event(rid,"schedule.disabled",{})
            elif action=="replan":
                target=self._replan(rid,job,body,stamp)
            elif action=="submit":
                self._submit(rid,job,stamp)
            else: raise DomainError("Unknown research action")
        return self.get(target)

    # The brief of a re-plan (#230) is the brief the report carries: exactly
    # these seven fields. A preview is unfinished while queued, running or
    # ready, and a source report never has more than one unfinished preview.
    REPLAN_BRIEF_FIELDS = ("title", "origins", "maxKm", "notes", "targetVariant", "targetAirline", "cabin")
    PREVIEW_UNFINISHED = ("queued", "running", "ready")

    def _replan_brief(self, brief):
        """Check the brief of a re-plan (#230). Its values are kept as received."""
        fields = self.REPLAN_BRIEF_FIELDS
        if not isinstance(brief, dict) or set(brief) != set(fields):
            raise DomainError("A re-plan brief holds exactly " + ", ".join(fields), 422)
        if (not isinstance(brief["title"], str) or not isinstance(brief["origins"], list)
                or not all(isinstance(origin, str) for origin in brief["origins"])
                or not isinstance(brief["maxKm"], int) or isinstance(brief["maxKm"], bool)):
            raise DomainError("Invalid re-plan brief: title, origins and maxKm have the wrong type", 422)
        for field in ("notes", "targetVariant", "targetAirline", "cabin"):
            if brief[field] is not None and not isinstance(brief[field], str):
                raise DomainError("Invalid re-plan brief: %s must be text or null" % field, 422)
        # Every field is present so that none is filled by a default the traveller never saw.
        if len(brief["notes"] or "") > 1000:
            raise DomainError("Invalid re-plan brief: notes is longer than 1000 characters", 422)
        return brief

    def _previews_of(self, source_id):
        """The preview jobs of one source report, oldest first."""
        rows = self.db.execute("SELECT id,status,request FROM research WHERE instr(request, '\"derivedFrom\"')>0 "
                               "ORDER BY created, rowid").fetchall()
        previews = []
        for row in rows:
            request = json.loads(row["request"])
            derived = request.get("derivedFrom") or {}
            if request.get("preview") is True and derived.get("researchId") == source_id:
                previews.append({"id": row["id"], "status": row["status"], "derivedFrom": derived})
        return previews

    def _replan(self, rid, job, body, stamp):
        """Record one consent on the source report and start its preview job (#230).

        The caller holds the lock. The source job is not written, except for
        the appended ``replan.consent`` event. The id of the preview job is
        returned; a repeated request returns the preview that already exists.
        """
        if job["request"].get("preview") is True:
            raise DomainError("Submit or cancel this preview before planning from it", 409)
        result = job["result"]
        if job["status"] not in ("ready", "selected") or not result:
            raise DomainError("Re-plan needs a ready or selected report", 409)
        # result.run.runId is the run that produced the report. agentResult.runId
        # holds the research id, which cannot show that the job ran again.
        report = result.get("run") or {}
        if body.get("runId") != report.get("runId") or \
                body.get("missionRevision") != (result.get("mission") or {}).get("revision"):
            raise DomainError("stale_report: the report changed since it was shown; reload it", 409)
        candidate = body.get("candidate")
        constraint = body.get("constraint")
        explanation = next((item.get("explanation") for item in (result.get("agentResult") or {}).get("candidates") or []
                            if item.get("code") == candidate and isinstance(item.get("explanation"), dict)), None)
        blocker = (explanation or {}).get("blocker") or {}
        # A re-plan is offered per suggestion only: without a proposal there is none.
        if blocker.get("constraintId") != constraint or not (
                blocker.get("adjustment") is not None and explanation.get("proposedBrief") is not None
                and explanation.get("changed") is not None and explanation.get("conflict") is None):
            raise DomainError("The report offers no re-plan for this blocker", 422)
        brief = self._replan_brief(body.get("brief"))
        try:
            base = self._brief(brief)
            canonical = canonical_json(brief)
        except DomainError as error:
            raise DomainError("Invalid re-plan brief: " + str(error), 422) from error
        except (TypeError, ValueError, UnicodeEncodeError) as error:
            raise DomainError("Invalid re-plan brief: " + str(error), 422) from error
        digest = brief_digest(canonical)
        for preview in self._previews_of(rid):
            if preview["status"] in self.PREVIEW_UNFINISHED:
                if preview["derivedFrom"].get("briefSha256") == digest:
                    return preview["id"]
                raise DomainError("A re-plan of this report is already running or waiting for a decision", 409,
                                  {"previewId": preview["id"]})
        stopped = [preview for preview in self._previews_of(rid)
                   if preview["derivedFrom"].get("briefSha256") == digest]
        if stopped:
            # A stopped preview is not created again for the same text: Retry it.
            raise DomainError("This re-plan was stopped; retry it instead of consenting again", 409,
                              {"previewId": stopped[-1]["id"]})
        mutations = constraint_mutations(job["request"].get("mission"), base["mission"])
        preview_id = str(uuid.uuid4())
        derived = {"researchId": rid, "runId": body.get("runId"),
                   "missionRevision": body.get("missionRevision"),
                   "candidateCode": candidate, "constraintId": constraint, "consentEventId": None,
                   # Copied at consent: the source report keeps its newest 200 events only.
                   "blocked": {"candidateCode": candidate, "constraintId": constraint,
                               "status": blocker.get("status"), "reason": blocker.get("reason")},
                   "briefSha256": digest, "canonicalBrief": canonical, "mutations": mutations}
        consent = {"canonicalBrief": canonical, "briefSha256": digest, "candidate": candidate,
                   "constraint": constraint, "missionRevision": body.get("missionRevision"),
                   "runId": body.get("runId"), "mutations": mutations, "previewId": preview_id}
        request = {"origins": base["origins"], "maxKm": base["maxKm"], "notes": base["notes"],
                   "targets": {"variant": base["variant"], "airline": base["airline"], "cabin": base["cabin"]},
                   "mission": base["mission"], "preview": True, "derivedFrom": derived}
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            derived["consentEventId"] = self._append_event(rid, "replan.consent", consent, body.get("runId"), stamp)
            self._insert_job(preview_id, base["title"], request, job["maxAttempts"], None, False, time.time())
        return preview_id

    def _submit(self, rid, job, stamp):
        """Turn a finished re-plan preview into a research job (#230), a decision of its own."""
        if job["request"].get("preview") is not True:
            raise DomainError("Only a re-plan preview can be submitted", 409)
        if job["status"] != "ready":
            raise DomainError("Wait until the re-plan preview is ready, then submit it", 409)
        stored = json.loads(self.db.execute("SELECT request FROM research WHERE id=?", (rid,)).fetchone()[0])
        stored["preview"] = False
        derived = stored.get("derivedFrom") or {}
        self.db.execute("UPDATE research SET request=?,updated=? WHERE id=?", (json.dumps(stored), stamp, rid))
        self._append_event(rid, "replan.submitted",
                           {"researchId": derived.get("researchId"), "candidateCode": derived.get("candidateCode"),
                            "constraintId": derived.get("constraintId"), "briefSha256": derived.get("briefSha256")})

    def _consent_for_replan_run(self, row, run_id, attempt, prior_runs, stamp):
        """Record the consent of a re-plan run that a Retry started (#230).

        The ``replan`` action writes the consent of a preview's first run. A
        later run cycle of the preview, attempt 1 after a Retry, gets one event
        of its own on the source report: the same canonical brief text and
        digest, with this run's id. Automatic retries and runs after
        ``submit`` write nothing, and one run id never gets two events.
        """
        request = json.loads(row["request"])
        derived = request.get("derivedFrom")
        if not derived or request.get("preview") is not True or attempt != 1 or prior_runs == 0:
            return
        source = derived.get("researchId")
        if self.db.execute("SELECT 1 FROM research WHERE id=?", (source,)).fetchone() is None:
            return
        if self.db.execute("SELECT 1 FROM research_events WHERE research_id=? AND kind='replan.consent' "
                           "AND run_id=? LIMIT 1", (source, run_id)).fetchone():
            return
        self._append_event(source, "replan.consent",
                           {"canonicalBrief": derived.get("canonicalBrief"), "briefSha256": derived.get("briefSha256"),
                            "candidate": derived.get("candidateCode"), "constraint": derived.get("constraintId"),
                            "missionRevision": derived.get("missionRevision"), "runId": run_id,
                            "mutations": derived.get("mutations"), "previewId": row["id"]}, run_id, stamp)
    def _sentinel_evidence(self, watch_id, watch_type, filter_body):
        """One month of the pinned observation pack for a sentinel watch."""
        if not observations_available():
            return {"available": False, "reason": "observation pack is not built"}
        index = _observation_index()
        months = [entry["month"] for entry in index.get("months", [])]
        month = filter_body.get("month") or (months[-1] if months else None)
        entry = next((item for item in index.get("months", []) if item["month"] == month), None)
        if entry is None:
            return {"available": False, "reason": "observation month %s is not in the pack" % month}
        part = _observation_part(entry, index.get("columns") or [])
        single = filter_body.get("airport")
        rows = []
        for raw in part.get("rows") or []:
            carrier, origin, destination = raw[0], raw[1], raw[3]
            type_code = raw[5]
            variant_id = raw[13] if len(raw) > 13 else None
            if single:
                if single not in (origin, destination):
                    continue
            else:
                if filter_body.get("origin") and origin != filter_body["origin"]:
                    continue
                if filter_body.get("destination") and destination != filter_body["destination"]:
                    continue
            rows.append({"carrier": carrier, "origin": origin, "destination": destination,
                         "typeCode": type_code, "variantId": variant_id or None})
        rows.sort(key=lambda item: (item["carrier"], item["origin"], item["destination"],
                                    item["typeCode"] or "", item["variantId"] or ""))
        manifest = _observation_manifest()
        return {"available": True, "month": month, "rows": rows,
                "dataset": {"id": index.get("datasetId"), "version": index.get("version"),
                            "semantics": index.get("semantics"), "month": month,
                            "source": index.get("source"), "contentSha256": manifest.get("contentSha256"),
                            "monthSha256": entry.get("sha256")}}
    def tick(self, now_epoch=None, clock=time.monotonic):
        epoch = time.time() if now_epoch is None else float(now_epoch)
        sentinel_ran = False
        try:
            sentinel_ran = self.sentinel.tick(now=epoch)
        except Exception:
            emit("worker.error", code="sentinel_tick_failed")
        stamp = now()
        with self.lock:
            # Recover runs whose process died before writing a result. The old
            # fence is kept, so a late worker still cannot publish.
            stale = self.db.execute("SELECT * FROM research WHERE status='running' AND lease<?",
                                    (epoch - 120,)).fetchall()
            for old in stale:
                self._append_event(old["id"], "run.expired",
                                   {"lease": old["lease"], "runId": old["run_id"]}, old["run_id"], stamp)
                self._retry_or_fail(old["id"], old["run_id"], old["fence"],
                                    "lease expired before the run produced a result",
                                    "lease_expired", True, epoch, retry_in=0)
            row = self.db.execute(
                "SELECT * FROM research WHERE "
                "(status='queued' AND (next_run_at IS NULL OR next_run_at<=?)) OR "
                "(status IN ('ready','no_covered_path','budget_exhausted') AND schedule_enabled=1 "
                "AND next_run_at IS NOT NULL AND next_run_at<=?) "
                "ORDER BY COALESCE(next_run_at,0),created LIMIT 1", (epoch, epoch)).fetchone()
            if row is None:
                return sentinel_ran
            previous_status = row["status"]
            fence = int(row["fence"] or 0) + 1
            run_id = str(uuid.uuid4())
            prior_runs = self.db.execute("SELECT COUNT(*) FROM research_runs WHERE research_id=?",
                                         (row["id"],)).fetchone()[0]
            # A scheduled brief starts a fresh attempt cycle; a queued retry
            # keeps its attempt count and checkpoint.
            attempts = 0 if previous_status == "ready" else int(row["attempts"] or 0)
            checkpoint = None
            if previous_status == "queued" and row["checkpoint"]:
                try:
                    checkpoint = json.loads(row["checkpoint"])
                except (TypeError, ValueError):
                    checkpoint = None
            updated = self.db.execute(
                "UPDATE research SET status='running',attempts=?,lease=?,fence=?,run_id=?,"
                "cancel_requested=0,checkpoint=?,updated=? WHERE id=? AND fence=? AND status=?",
                (attempts + 1, epoch, fence, run_id,
                 json.dumps(checkpoint, ensure_ascii=False) if checkpoint else None,
                 stamp, row["id"], row["fence"], previous_status))
            if updated.rowcount != 1:
                return False
            trigger = "schedule" if row["schedule_enabled"] else "manual"
            attempt = attempts + 1
            self.db.execute("INSERT INTO research_runs(id,research_id,fence,trigger,status,started,attempt,checkpoint) "
                            "VALUES(?,?,?,?,?,?,?,?)",
                            (run_id, row["id"], fence, trigger, "running", stamp, attempt,
                             json.dumps(checkpoint, ensure_ascii=False) if checkpoint else None))
            self.db.execute("DELETE FROM research_runs WHERE research_id=? AND id NOT IN "
                            "(SELECT id FROM research_runs WHERE research_id=? ORDER BY started DESC, id DESC LIMIT 100)",
                            (row["id"], row["id"]))
            self._append_event(row["id"], "run.started",
                               {"trigger": trigger, "attempt": attempt, "maxAttempts": row["max_attempts"],
                                "resumed": bool(checkpoint),
                                "stage": (checkpoint or {}).get("stage")},
                               run_id, stamp)
            self._consent_for_replan_run(row, run_id, attempt, prior_runs, stamp)

        registry = None
        history = AgentHistory(self.db, self.lock, self.tenant, clock=now)
        self._propose_with_model(history, run_id, row["title"])
        try:
            req = json.loads(row["request"])
            mission = self._mission_for(row["title"], req)
            policy = mission.get("researchPolicy") or {}
            deadline = Deadline(policy.get("maxWallSeconds", 30), clock)
            approvals = self._approvals(row["id"], limit=20)
            def record_tool(record):
                payload = {key: record.get(key) for key in
                           ("tool", "kind", "ok", "durationMs", "outcome", "reused", "error") if key in record}
                self._append_event(row["id"], "tool", payload, run_id)
                history.record(run_id, "tool.call", record)
            registry = ToolRegistry(mission, deadline, approvals=approvals, clock=clock, on_call=record_tool,
                                    on_decision=lambda decision: history.record(run_id, "allowlist.decision", decision),
                                    approval_resolver=registry_resolver(ApprovalPolicy(history), run_id))
            resume = checkpoint or {}
            resume_stage = resume.get("stage")
            has_context = resume_stage in ("candidates", "evidence")
            if resume.get("toolCalls"):
                registry.seed(resume["toolCalls"])

            visited = confirmed_visited(req.get("ledger"))
            if not has_context:
                registry.invoke("ledger.read", lambda: visited,
                                outcome="%d flights, %d confirmed airports" % (len(req.get("ledger") or []), len(visited)))
                coverage = registry.invoke("coverage.read", build_coverage,
                                           outcome="read the manifest-derived capability matrix")
                def compile_and_plan():
                    return plan_mission(mission, coverage, AIRPORTS)
                planned = compile_and_plan()
                registry.invoke("mission.plan", lambda: planned,
                                outcome="planned %d tool step(s)" % len(planned["steps"]))
                plan = planned
            else:
                coverage = resume.get("coverage") or build_coverage()
                plan = resume.get("plan") or plan_mission(mission, coverage, AIRPORTS)
            origins = constraint_value(mission, "origin") or req.get("origins") or []
            maximum = constraint_value(mission, "distance") or req.get("maxKm", 5000)
            targets = req.get("targets") or {}
            variant = targets.get("variant")
            airline = targets.get("airline")
            cabin = targets.get("cabin")
            if not has_context:
                registry.invoke("entity.resolve", lambda: (origins, targets),
                                outcome="%d origin(s), %d target(s)" % (len(origins), len([x for x in targets.values() if x])))

            seeded = resume.get("candidates")
            if seeded:
                candidates = []
                for item in seeded:
                    airport = AIRPORTS.get(item.get("code"))
                    if airport is None:
                        continue
                    candidates.append({"code": airport[0], "name": airport[1], "country": airport[4],
                                       "origin": item.get("origin"), "km": item.get("km"),
                                       "reason": "未到访的大型机场，位于研究距离内",
                                       "aircraft": "unknown", "schedule": "unknown", "price": "unknown"})
            else:
                def filter_airports():
                    result = []
                    for a in AIRPORTS.values():
                        if a[0] in origins or a[0] in visited or (len(a) > 5 and a[5] != "large_airport"):
                            continue
                        origin = min(origins, key=lambda x: km(AIRPORTS[x], a))
                        distance = km(AIRPORTS[origin], a)
                        if distance <= maximum:
                            result.append({"code": a[0], "name": a[1], "country": a[4], "origin": origin,
                                           "km": distance,
                                           "reason": "未到访的大型机场，位于研究距离内",
                                           "aircraft": "unknown", "schedule": "unknown", "price": "unknown"})
                    return result
                candidates = registry.invoke("airport.filter", filter_airports,
                                             outcome="filtered large, unvisited airports within %d km" % maximum)
                registry.invoke("distance.rank", lambda: candidates,
                                outcome="evidence-weighted, then great-circle ascending")
            meta = json.loads((ROOT / "data/airports.metadata.json").read_text())
            adaptive = resume.get("adaptive") or {"enabled": bool(variant or airline), "widened": False,
                                                  "attempts": [], "stop": "no_target"}
            seed_candidates = [{"code": c["code"], "origin": c["origin"], "km": c["km"]} for c in candidates]
            resumed_evidence = resume.get("evidence") if resume_stage == "evidence" else None
            resumed_windows = resume.get("windows") if resume_stage == "evidence" else None
            resumed_index = int(resume.get("windowIndex", -1)) if resume_stage == "evidence" else -1
            resumed_terminal = bool(resume.get("terminal")) if resume_stage == "evidence" else False
            if resumed_evidence is not None and resumed_windows:
                windows = [int(x) for x in resumed_windows]
                start_index = resumed_index + 1
            elif resumed_windows:
                windows = [int(x) for x in resumed_windows]
                start_index = 0
            elif adaptive["enabled"] and observations_available():
                total_months = len(_observation_index().get("months", []))
                windows = adaptive_evidence_windows(total_months)
                start_index = 0
            else:
                windows = [EVIDENCE_MONTHS]
                start_index = 0
            evidence = resumed_evidence
            lookup_codes = [c["code"] for c in candidates[:60]]
            # A resumed run asked about the airports its record names. A record
            # that names none was written before the set was stored, and then
            # no pair is in scope. A lookup the run makes itself brings the
            # airports it asked about and replaces this set.
            queried = ({str(code) for code in resume.get("queried") or ()}
                       if resumed_evidence is not None else set(lookup_codes))

            def record_adaptive_stop(window):
                if not adaptive["enabled"]:
                    return
                if len(adaptive["attempts"]) > 1:
                    adaptive["widened"] = True
                outcome = ("widened to %d months; %s" % (window, adaptive["stop"])
                           if adaptive["widened"] else "recent window hit; no widening")
                registry.invoke("observation.adapt", lambda: adaptive, outcome=outcome)

            if resumed_terminal:
                record_adaptive_stop(int(resume.get("window") or windows[-1]))
            else:
                for window_index, window in enumerate(windows):
                    if window_index < start_index:
                        continue
                    evidence, queried = registry.invoke(
                        "observation.match",
                        lambda w=window: observation_lookup(origins, lookup_codes, variant, airline, w),
                        outcome="observed window %d month(s)" % window)
                    adaptive["attempts"].append({"months": window,
                                                 "targetDestinations": len(evidence.get("targetDestinations") or {}),
                                                 "matchedRoutes": evidence.get("matchedRoutes", 0)})
                    stop_now = False
                    if not adaptive["enabled"]:
                        adaptive["stop"] = "no_target"
                        stop_now = True
                    elif not evidence.get("available"):
                        adaptive["stop"] = "observation_unavailable"
                        stop_now = True
                    elif evidence.get("targetDestinations"):
                        adaptive["stop"] = "target_evidence"
                        stop_now = True
                    elif window_index == len(windows) - 1:
                        adaptive["stop"] = "no_target_evidence"
                        stop_now = True
                    self._checkpoint(row["id"], run_id, fence,
                                     {"stage": "evidence", "plan": plan, "coverage": coverage,
                                      "candidates": seed_candidates, "adaptive": adaptive,
                                      "windows": windows, "windowIndex": window_index,
                                      "queried": sorted(queried),
                                      "window": window, "evidence": evidence, "terminal": stop_now,
                                      "toolCalls": registry.calls})
                    deadline.check("observation.adapt")
                    if stop_now:
                        record_adaptive_stop(window)
                        break
            if evidence is None:
                evidence, queried = observation_lookup(origins, [c["code"] for c in candidates[:60]],
                                                       variant, airline, EVIDENCE_MONTHS)
            adaptive["widened"] = len(adaptive["attempts"]) > 1

            for candidate in candidates:
                attach_observation(candidate, evidence["candidateEvidence"].get(candidate["code"]))
            # Observed target routes can point at airports beyond the nearest
            # distance band. They are real candidates and must not be dropped
            # just because they are farther than the 60 closest airports.
            by_code = {candidate["code"]: candidate for candidate in candidates}
            for code, bucket in (evidence.get("targetDestinations") or {}).items():
                if code in origins or code in visited:
                    continue
                airport = AIRPORTS.get(code)
                if airport is None:
                    continue
                origin = min(origins, key=lambda x: km(AIRPORTS[x], airport))
                distance = km(AIRPORTS[origin], airport)
                if distance > maximum:
                    continue
                candidate = by_code.get(code)
                if candidate is None:
                    candidate = {"code": code, "name": airport[1], "country": airport[4], "origin": origin,
                                 "km": distance, "reason": "目标机型 / 航司在历史观测中出现过的机场",
                                 "aircraft": "unknown", "schedule": "unknown", "price": "unknown"}
                    by_code[code] = candidate
                    candidates.append(candidate)
                attach_observation(candidate, bucket)
            candidates.sort(key=lambda x: (0 if (x.get("observed") or {}).get("targetSegments")
                                           else 1 if x.get("observed") else 2,
                                           x["km"], x["code"]))
            # The brief the report carries. It is also the base of the single
            # change a blocker explanation may propose (#230).
            brief = {"title": row["title"], "origins": list(origins), "maxKm": maximum,
                     "targetVariant": variant, "targetAirline": airline, "cabin": cabin,
                     "notes": req.get("notes", "")}
            # A job created by a re-plan carries no suggestion (#230). derivedFrom
            # outlives submit, so a later scheduled run carries none either.
            derived = req.get("derivedFrom") or {}
            generated = now()
            def rank_candidates():
                for candidate in candidates[:40]:
                    candidate["constraints"] = constraint_checks(mission, candidate)
                    candidate["verdict"] = candidate_verdict(mission, candidate["constraints"])
                    if candidate["verdict"]["verdict"] != "eligible" and not derived:
                        # Computed once, from the checks this report already
                        # carries. Reading it in the workspace spends nothing.
                        candidate["explanation"] = explain_blocker(
                            mission, candidate["constraints"], candidate, brief)
                    candidate["claims"] = annotate_claims(
                        build_claims(mission, candidate, evidence["dataset"], generated),
                        evidence["dataset"], generated)
                    # Availability is derived beside eligibility, from the
                    # stored observation only: this node loads no schedule.
                    date = constraint_value(mission, "date")
                    candidate["availability"] = availability_assessment(
                        candidate, scoped=scoped_observations(candidate, evidence["dataset"]),
                        coverage=observation_coverage(candidate, evidence, variant or airline, queried),
                        requested={"date": date if isinstance(date, str) else (date or {}).get("from"),
                                   "dateEnd": None if isinstance(date, str) else (date or {}).get("to"),
                                   "airline": airline})
                    seen = candidate.get("observed") or {}
                    candidate["selectable"] = candidate["verdict"]["verdict"] == "eligible"
                    candidate["evidenceBadge"] = (
                        {"status": "target_observed", "label": "目标机型/航司历史观测"} if seen.get("targetSegments")
                        else {"status": "route_observed", "label": "航段历史观测"} if seen.get("segments")
                        else {"status": "not_covered", "label": "未覆盖"})
                return rank_by_evidence(candidates)[:12]
            top = registry.invoke("candidate.rank", rank_candidates,
                                  outcome="ranked %d candidate(s); the report keeps 12" % len(candidates))
            claims = [claim for candidate in top for claim in candidate.get("claims", [])]
            verified = sum(1 for claim in claims if (claim.get("verification") or {}).get("status") == "verified")
            registry.invoke("evidence.verify", lambda: verified,
                            outcome="%d of %d claims verified against the stored dataset" % (verified, len(claims)))
            observed = {"available": evidence["available"],
                        "datasetId": evidence["dataset"]["id"],
                        "semantics": evidence["dataset"]["semantics"],
                        "scope": evidence["dataset"]["scope"],
                        "months": evidence["months"],
                        "routes": evidence["routes"],
                        "matchedRoutes": evidence.get("matchedRoutes", 0),
                        "originsObserved": evidence["originsObserved"],
                        "eligibility": evidence.get("eligibility"),
                        "adaptive": adaptive,
                        "note": evidence.get("scope", "")}
            if not evidence["available"]:
                observed["reason"] = "observation_pack_missing"
            unknown = ["当前是否直飞", "日期、余票与机票价格", "舱位产品与座位配置"]
            if variant:
                unknown.append("目标机型当前是否执飞；观测月份只代表过去运营")
            if airline:
                unknown.append("目标航司当前是否仍执飞该航段")
            if cabin:
                unknown.append("观测数据不含舱位产品，无法确认 " + cabin + " 舱可用")
            steps = [{"tool": "ledger.read",
                      "outcome": str(len(req.get("ledger") or [])) + " flights, " + str(len(visited)) + " confirmed airports"},
                     {"tool": "mission.plan",
                      "outcome": plan["status"] + " · " + str(len(plan["steps"])) + " planned step(s)"},
                     {"tool": "airport.filter", "outcome": str(len(candidates)) + " matching airports"},
                     {"tool": "distance.rank", "outcome": "grouped by route evidence level, strongest first, then great-circle ascending"},
                     {"tool": "observation.match",
                      "outcome": ("%d observed route(s) for the target" % evidence.get("matchedRoutes", 0))
                      if evidence["available"] else "observation pack unavailable"}]
            if adaptive["enabled"]:
                steps.append({"tool": "observation.adapt", "outcome": "widened to %d months; %s" % (
                    adaptive["attempts"][-1]["months"], adaptive["stop"]) if adaptive["widened"]
                    else "recent window hit; no widening"})
            steps.append({"tool": "evidence.check",
                          "outcome": "Airport coordinates sourced; schedules, equipment and prices unknown"})
            next_steps = ["核对航司或机场官方时刻信息", "保存原文 URL 和核验摘要", "选定候选后记录实际飞行并复盘"]
            if not observed["originsObserved"]:
                next_steps.insert(0, "当前出发地不在 BTS 观测覆盖内；亚洲航段需要另行核验官方来源")
            if plan["status"] != "planned":
                next_steps.insert(0, "研究计划未完全覆盖：" + ("；".join(plan["reasons"]) or plan["status"]))
            status = "ready"
            if plan["status"] == "no_covered_path":
                status = "no_covered_path"
            elif plan["status"] == "budget_exhausted":
                status = "budget_exhausted"
            comparison = None
            blocked = derived.get("blocked")
            if blocked:
                # The blocked check was copied at consent, so the comparison does
                # not depend on an event of the source report.
                code = blocked.get("candidateCode")
                target = next((candidate for candidate in top if candidate.get("code") == code), None)
                comparison = compare_replan(blocked, (target or {}).get("constraints") or [], code)
            agent = build_agent_result(mission, row["id"], status, brief, top, claims, plan, coverage,
                                       steps, AIRPORTS, mission.get("unresolvedEntities") or [], unknown, observed,
                                       replan_comparison=comparison)
            result = {"version": 5, "generated": generated, "candidates": top,
                      "targets": {"variant": variant, "airline": airline, "cabin": cabin},
                      "mission": {"missionId": mission["missionId"], "revision": mission["revision"],
                                  "kind": mission["goal"]["kind"],
                                  "completion": mission["goal"]["completion"],
                                  "entityIds": mission["goal"]["entityIds"],
                                  "unresolvedEntities": mission.get("unresolvedEntities", [])},
                      "agentResult": agent,
                      "plan": plan,
                      "policy": policy,
                      "coverage": coverage,
                      "claims": claims,
                      "observed": observed,
                      "steps": steps,
                      "run": {"runId": run_id, "attempt": attempt, "trigger": trigger,
                              "toolCalls": registry.executed,
                              "checkpointStage": "report"},
                      "source": meta, "requestHash": hashlib.sha256(row["request"].encode()).hexdigest(),
                      "unknown": unknown,
                      "next": next_steps}
            self._finish_run(row["id"], run_id, fence, status, result=result, now_epoch=epoch)
            with self.lock:
                self.db.execute("UPDATE research_runs SET tool_calls=? WHERE id=?", (registry.executed, run_id))
        except ToolBudgetExhausted as error:
            self._finish_run(row["id"], run_id, fence, "budget_exhausted", error=str(error),
                             failure_kind="tool_budget", now_epoch=epoch)
            self._record(history, run_id, "failure", {"code": "tool_budget_exhausted", "message": str(error),
                                                      "stage": "tools", "retryable": False})
            with self.lock:
                self.db.execute("UPDATE research_runs SET tool_calls=? WHERE id=?",
                                (registry.executed if registry else 0, run_id))
        except (ApprovalRequired, ToolNotAllowed) as error:
            self._finish_run(row["id"], run_id, fence, "failed", error=error.code,
                             failure_kind="approval", now_epoch=epoch)
            self._record(history, run_id, "failure", {"code": error.code, "message": str(error), "stage": "tools",
                                                      "retryable": False, "tool": error.details.get("tool")})
        except ResearchTimeout as error:
            self._retry_or_fail(row["id"], run_id, fence, str(error), "timeout", True, epoch)
            self._record(history, run_id, "failure", {"code": "timeout", "message": str(error), "stage": "tools",
                                                      "retryable": True})
            with self.lock:
                self.db.execute("UPDATE research_runs SET tool_calls=? WHERE id=?",
                                (registry.executed if registry else 0, run_id))
        except MissionError as error:
            self._finish_run(row["id"], run_id, fence, "failed", error=error.code,
                             failure_kind="mission", now_epoch=epoch)
            self._record(history, run_id, "failure", {"code": error.code, "message": str(error), "stage": "mission",
                                                      "retryable": False})
        except Exception as error:  # pragma: no cover - defensive
            self._retry_or_fail(row["id"], run_id, fence, type(error).__name__, "internal", True, epoch)
            self._record(history, run_id, "failure", {"code": type(error).__name__, "message": str(error),
                                                      "stage": "run", "retryable": True})
        return True

    @property
    def tenant(self):
        """The tenant label of this workspace's agent history."""
        if callable(self._tenant):
            self._tenant = str(self._tenant() or LOCAL_TENANT)
        return self._tenant

    def adopt_tenant(self, tenant):
        """Give this workspace the tenant label of the workspace it was adopted as.

        A hosted node builds its own instance before the registry exists and
        adopts it as the first workspace afterwards; the label follows the
        adoption, not the start-up.
        """
        self._tenant = str(tenant or LOCAL_TENANT)

    def delete_agent_history(self, run_id=None, note=None):
        """Delete this workspace's agent event history, or one run's part of it.

        The route lets only the owner ask for this. The deletion and the audit
        row that records it are one transaction: the history that would hold the
        record is what gets deleted, so a row that cannot be written undoes the
        deletion. ``note``, when the route passes one, is called with the event
        and what it removed once the writes have succeeded; a transaction this
        method opened has been committed by then.
        """
        history = AgentHistory(self.db, self.lock, self.tenant)
        if run_id is not None and (not isinstance(run_id, str) or not run_id.strip()):
            raise DomainError("runId must be a non-empty string", 400)
        event, scope = (("agent.history.deleted", "all") if run_id is None
                        else ("agent.history.run.deleted", "run"))
        with self.lock:
            # A transaction the caller has open is joined; otherwise the two writes are one unit.
            own = not self.db.in_transaction
            if own:
                self.db.execute("BEGIN IMMEDIATE")
            try:
                removed = history.delete_all_locked() if run_id is None else history.delete_locked(run_id)
                # One row through the workspace's own audit writer, so the row names
                # who asked, what was acted on, how it ended and the request it
                # belonged to. It stays inside this transaction: a row that cannot
                # be written still undoes the deletion.
                self.audit(event, target=("history", None))
                if own:
                    self.db.execute("COMMIT")
            except Exception:
                if own:
                    self.db.execute("ROLLBACK")
                raise
        if note is not None:
            note(event, dict(removed, scope=scope, runId=None if run_id is None else run_key(run_id)))
        return dict(removed, scope=scope, runId=run_id)
    def _propose_with_model(self, history, run_id, title):
        """Ask the local model for a plan and record it; the run never depends on the answer.

        The model only proposes read-only steps. The deterministic worker runs the same
        tools whatever the answer is, and a failed call is recorded and ignored.
        """
        adapter = getattr(self, "agent_adapter", None)
        if adapter is None or adapter.reason is not None:
            return None
        base = {"model": None, "endpoint": None, "durationMs": None}
        try:
            proposal = adapter.propose(title, TOOL_SPECS)
        except AdapterError as error:
            self._record(history, run_id, "model.output",
                         dict(base, output=error.output, ok=False, reason=error.code))
            return None
        self._record(history, run_id, "model.output", dict(
            base, model=proposal["model"], endpoint=proposal["endpoint"], output=proposal["output"],
            ok=True, reason=None, durationMs=proposal["durationMs"], steps=proposal["steps"],
            briefChars=proposal["briefChars"], toolCount=proposal["toolCount"]))
        return proposal

    @staticmethod
    def _record(history, run_id, kind, payload):
        """Write a diagnostic event; a history problem must not mask the run's own outcome."""
        try:
            return history.record(run_id, kind, payload)
        except Exception:  # pragma: no cover - defensive
            return None

    def _mission_for(self, title, request):
        mission=request.get("mission")
        if mission:
            try:
                return validate_mission(mission)
            except MissionError:
                pass
        targets=request.get("targets") or {}
        return compile_mission({
            "title":title,"origins":request.get("origins") or [],
            "maxKm":request.get("maxKm",5000),"notes":request.get("notes",""),
            "targetVariant":targets.get("variant"),"targetAirline":targets.get("airline"),
            "cabin":targets.get("cabin"),
        },airports=AIRPORTS)

# The only values the GitHub navigations may put in a redirect. Anything else
# becomes "failed", so nothing an attacker sends can be reflected.
GITHUB_ERRORS=frozenset({"denied","state","invalid_request","unconfigured","auth_required","identity_unbound",
                         "identity_already_linked","identity_in_use","link_session_expired","rate_limited",
                         "node_unclaimed","workspace_limit","node_full","workspace_suspended"})

RESTORE_MARKER=".aerion-restore-incomplete"


def refuse_incomplete_restore(database):
    """A data directory a restore did not finish writing is never served.

    ``deploy/hosted/backup.sh --restore`` creates this marker before it writes
    the first file and removes it only when every file is in place. A node that
    started on a directory still carrying it would serve half an archive.
    """
    marker=Path(database).resolve().parent/RESTORE_MARKER
    if marker.exists():
        raise SystemExit("%s is present: a restore into %s did not finish. Clear the directory and restore again."
                         % (RESTORE_MARKER,marker.parent))


def write_export(directory,name,archive):
    """Write one private export and return its path.

    Private from its first byte and complete before it has a name: the file is
    created 0600 under a temporary name, written, fsynced, read back and
    parsed, and only then linked to its final name. A process killed half way,
    or a full disk, leaves nothing the deletion could point at, and a name that
    already exists is never overwritten.
    """
    target=Path(directory)/name
    scratch=Path(directory)/("."+name+".tmp-"+secrets.token_hex(6))
    try:
        with os.fdopen(os.open(str(scratch),os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600),"w",encoding="utf-8") as out:
            json.dump(archive,out,ensure_ascii=False)
            out.flush()
            os.fsync(out.fileno())
        with open(scratch,encoding="utf-8") as check:
            written=json.dumps(json.load(check),ensure_ascii=False,sort_keys=True)
        if written!=json.dumps(archive,ensure_ascii=False,sort_keys=True):
            raise DomainError("The export did not read back as it was written",500)
        try:
            os.link(str(scratch),str(target))
        except FileExistsError:
            raise
        except OSError:
            # A filesystem without hard links: rename instead, never over a file that exists.
            if target.exists():
                raise
            os.rename(str(scratch),str(target))
    finally:
        try:scratch.unlink()
        except FileNotFoundError:pass
    _fsync_dir(directory)
    return target


def _fsync_dir(path):
    """Make a rename or a link durable. A directory that cannot be opened is left alone."""
    try:
        fd=os.open(str(path),os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass
    finally:
        os.close(fd)


def refresh_targets(registry,log=emit):
    """The workspaces the background worker ticks: every live one, and nothing else.

    Which workspaces are live is re-read on every tick, so a suspension or a
    deletion stops a workspace's jobs within one tick rather than at the next
    refresh. The registry owns the instances: it opens each workspace once and
    closes it when the workspace is deleted, so a workspace a request already
    opened is not opened twice, and nothing is closed here while a request that
    was already accepted may still be using it.
    """
    targets=[]
    for row in registry.live_workspaces():
        try:
            targets.append(registry.open(row["id"]))
        except Exception:
            log("worker.error",code="workspace_open_failed")
    return targets


def _operator_link(name):
    """An operator-supplied link the product may show a traveller, or "".

    A hosted node shows it on a sign-in failure and on a server error, so a
    traveller has something to quote besides a request id. It is the operator's
    own address: the repository never supplies one, and a node without the
    setting says so instead of inventing a contact. Only `https` and `mailto`
    are accepted, so a configured value can never become a script or a
    `data:` address in the page.
    """
    raw=os.environ.get(name,"").strip()
    if not raw:
        return ""
    parts=urlparse(raw)
    usable=(len(raw)<=200 and not any(ord(ch)<33 or ord(ch)==127 for ch in raw)
            and not parts.fragment and not parts.username and not parts.password)
    if usable and parts.scheme=="https":
        usable=bool(parts.netloc)
    elif usable and parts.scheme=="mailto":
        usable=not parts.netloc and "@" in parts.path
    else:
        usable=False
    if not usable:
        raise SystemExit("%s must be one https or mailto link of at most 200 characters, "
                         "without credentials or a fragment" % name)
    return raw


BACKUP_RESULT="last-backup.json"
_ARCHIVE_NAME=re.compile(r"^aerion-backup-\d{8}T\d{6}Z(-\d+)?\.tar\.gz$")
_RESULT_CODE=re.compile(r"^[a-z_]{1,40}$")


def _iso(epoch):
    return dt.datetime.fromtimestamp(epoch,dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3]+"Z"


def _backup_state(directory):
    """What the node can see of its backups: the scheduler's last result.

    `deploy/hosted/scheduled-backup.sh` writes one small file beside the
    archives after each run; this reads it and adds the age. A file that is
    missing, unreadable or not the shape the scheduler writes is reported as
    unknown — never as "no backup" and never as a success — and the archive
    name, the error code and the byte count are the scheduler's own fixed
    vocabulary, so nothing a file contains can reach the operator as a path.
    """
    base=Path(directory)
    try:
        archives=[item for item in base.iterdir()
                  if item.is_file() and item.name.startswith("aerion-backup-") and item.name.endswith(".tar.gz")]
    except FileNotFoundError:
        # The scheduler has not run yet: no directory, no archive, no result.
        return {"known":False,"reason":"no_result","archives":0}
    except OSError:
        return {"known":False,"reason":"directory_not_readable"}
    state={"known":False,"reason":"no_result","archives":len(archives)}
    if archives:
        newest=max(archives,key=lambda item:item.stat().st_mtime)
        state["newestArchiveAt"]=_iso(newest.stat().st_mtime)
    try:
        raw=json.loads((base/BACKUP_RESULT).read_text(encoding="utf-8"))
    except FileNotFoundError:
        return state
    except (OSError,ValueError):
        state["reason"]="result_unreadable"
        return state
    if not isinstance(raw,dict) or raw.get("result") not in ("ok","failed"):
        state["reason"]="result_unreadable"
        return state
    try:
        moment=dt.datetime.strptime(str(raw.get("at")),"%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=dt.timezone.utc)
    except (TypeError,ValueError):
        state["reason"]="result_unreadable"
        return state
    verified=raw.get("verified")
    size=raw.get("bytes")
    state.update({
        "known":True,
        "reason":None,
        "result":raw["result"],
        "verified":verified if isinstance(verified,bool) else None,
        "at":_iso(moment.timestamp()),
        "ageSeconds":round(max(0.0,time.time()-moment.timestamp()),3),
        "error":raw.get("error") if isinstance(raw.get("error"),str) and _RESULT_CODE.match(raw["error"]) else None,
        "archive":raw.get("archive") if isinstance(raw.get("archive"),str) and _ARCHIVE_NAME.match(raw["archive"]) else None,
        "bytes":size if isinstance(size,int) and not isinstance(size,bool) and size>=0 else None,
    })
    return state


def accepts_gzip(values):
    """Only compress for explicit support, respecting a gzip veto over *."""
    wildcard = False
    for item in ",".join(values or ()).lower().split(","):
        coding, *params = (part.strip() for part in item.split(";"))
        if coding not in ("gzip", "*"):
            continue
        enabled = not params or (len(params) == 1 and
            re.fullmatch(r"q=(?:0(?:\.[0-9]{0,3})?|1(?:\.0{0,3})?)", params[0]) is not None
            and float(params[0][2:]) > 0)
        if coding == "gzip":
            return enabled
        wildcard = enabled
    return wildcard


def serve(database,port,host="127.0.0.1",allowed_hosts=None,log=None,tenancy=False,cloud=False,github=None,on_listening=None,tools=None):
    refuse_incomplete_restore(database)
    log=log or emit
    if tenancy and database==":memory:":
        raise SystemExit("Local tenancy needs a database file, not :memory:")
    if github is None:
        try:
            github=GitHubAuth.from_env(loopback_origin="http://127.0.0.1:%d" % port)
        except ValueError as error:
            raise SystemExit("AERION_PUBLIC_ORIGIN is not usable: %s" % error)
    hosted=github.public_origin is not None
    if hosted and not tenancy:
        raise SystemExit("AERION_PUBLIC_ORIGIN needs the identity layer: start with --tenancy")
    bootstrap_token=os.environ.get("AERION_BOOTSTRAP_TOKEN","") if hosted else ""
    if bootstrap_token and len(bootstrap_token)<32:
        raise SystemExit("AERION_BOOTSTRAP_TOKEN must be at least 32 characters")
    signup_mode="invite"
    max_workspaces=5
    max_tenants=0
    if tenancy:
        signup_mode=os.environ.get("AERION_SIGNUP","invite").strip().lower() or "invite"
        if signup_mode not in ("open","invite"):
            raise SystemExit("AERION_SIGNUP must be open or invite")
        def env_count(name,default):
            raw=os.environ.get(name,"").strip()
            if not raw:return default
            try:value=int(raw)
            except ValueError:raise SystemExit("%s must be a whole number" % name)
            if value<0:raise SystemExit("%s must not be negative" % name)
            return value
        max_workspaces=env_count("AERION_MAX_WORKSPACES",5)
        max_tenants=env_count("AERION_MAX_TENANTS",0)
    # The operator's tokens enable /api/admin/*. Without a configured token
    # source the routes do not exist; with one they are the only way to
    # suspend, resume or delete a tenant. A mode-checked 0600 file is re-read
    # on every request (rotation without restart); AERION_ADMIN_TOKEN is the
    # fallback when no file is configured. An unusable configuration fails
    # closed before the database is opened.
    try:
        admin_auth=AdminAuth()
    except AdminAuthError as error:
        raise SystemExit(str(error))
    if admin_auth.enabled and not tenancy:
        raise SystemExit("operator token configuration needs the identity layer: start with --tenancy")
    # #383: the rate-limit budgets, read before the database is opened so a
    # value the node cannot use is a refusal and not a half-configured node.
    try:
        rate_limits.limits_from_env()
    except rate_limits.RateLimitConfigError as error:
        raise SystemExit(str(error))
    # The traveller's support path and the directory the node looks into for the
    # newest backup. Both are read before the database is opened, so a value
    # the node cannot use is a refusal and not a half-configured node.
    support_url=_operator_link("AERION_SUPPORT_URL")
    status_url=_operator_link("AERION_STATUS_URL")
    try:
        validate_vapid_subject(os.environ.get("AERION_VAPID_SUBJECT",""))
    except SentinelError as error:
        raise SystemExit(str(error))
    backup_dir=os.environ.get("AERION_BACKUP_DIR","").strip() or str(Path(database).parent/"backup")
    artefacts_dir=(os.environ.get("AERION_ARTEFACT_DIR","").strip() or
                   (None if database==":memory:" else str(Path(database).parent/"artefacts")))
    # A companion package uploaded ahead of a restore waits here, under a name
    # no caller chooses; a start removes what an earlier run left behind.
    artefact_root=artefacts_dir or str(Path(database).parent/"artefacts")
    staged_packages=StagedPackages(Path(artefact_root).with_name("artefact-staging"), artefact_root)
    staged_packages.reset()
    # What the node counted, kept as a bounded ring beside the database so a
    # window can be judged after a restart. Read before the database is
    # opened: a value the node cannot use is a refusal, not a half-configured
    # node. Nothing here is a traveller's data and nothing leaves this node.
    history=MetricsHistory.from_env(database)
    readiness=Readiness()
    # A local database that does not exist yet is a new empty archive, and
    # this is the only place its creation time is recorded.  A hosted node
    # runs with tenancy and keeps its own record of the creation time.
    first_creation=bool(not tenancy and database!=":memory:" and not Path(database).exists())
    workspace=Workspace(database,readiness=readiness,migrate=False,cloud=cloud,artefacts_dir=artefacts_dir,
                        first_creation=first_creation)
    local_model=LocalModel.from_env()
    # The agent uses the same local model only when AERION_AGENT_ADAPTER=1.
    workspace.agent_adapter=InferenceAdapter.from_env(model=local_model)
    token=secrets.token_urlsafe(32)
    # A report is a deliberate act: five a minute from one session is plenty,
    # and the key is a digest of the session id, never the id itself. This one
    # budget stays in the process; every other budget is counted in the
    # control database (see `limits` below), so a restart does not forget a
    # window that was already spent.
    report_limiter=RateLimiter(limit=5,window=60.0)
    # The queue of data reports, opened with the control database below.
    reports=None
    # Counts and latency buckets since the process started: fixed memory, no
    # history, nothing written anywhere.
    metrics=Metrics()
    # The aviation tool registry ships no provider: every tool answers
    # not_configured until an adapter is registered and a traveller enables it.
    tools=tools if tools is not None else AviationToolRegistry()
    workspace.tools=tools
    trusted_hosts={f"127.0.0.1:{port}",f"localhost:{port}"}
    trusted_hosts.update(allowed_hosts or ())
    origins={"http://127.0.0.1:"+str(port),"http://localhost:"+str(port)}
    if hosted:
        # The proxy must preserve the original Host header, so the public name
        # is the one a browser sends on the callback.
        trusted_hosts.add(github.public_netloc)
        origins.add(github.public_origin)
    registry=None
    if tenancy:
        database_path=Path(database)
        registry=Registry(
            database_path.with_name(database_path.name+".control.db"),
            workspace_dir=database_path.parent/"workspaces",
            exports_dir=database_path.parent/"exports",
            factory=lambda path: Workspace(path,migrate=True,cloud=cloud,artefacts_dir=artefacts_dir,tools=tools,
                                            tenant=lambda: registry.workspace_id_for_path(path) or LOCAL_TENANT),
            hosted=hosted,
            signup=signup_mode,
            max_workspaces=max_workspaces,
            max_tenants=max_tenants,
        )
        adopted=registry.adopt(database,"私人航空档案")
        registry.attach(adopted["id"],workspace)
        workspace.adopt_tenant(adopted["id"])
        # The pending sign-in state lives in the control database, so a second
        # process that opens the same database and a process that starts after a
        # restart can complete a sign-in this one started.
        github.use_state_store(oauth_state.DurableStateStore(registry.db,registry.lock))
        # The queue exists only where an operator can read it: without the
        # operator's token nothing could ever answer a report.
        reports=ReportStore(registry.db,registry.lock) if admin_auth.enabled else None
        if admin_auth.enabled:
            # The operator's credentials are recorded in the control database:
            # a digest, a label and the moments of the credential's life. The
            # secret itself is never written anywhere. A record the node writes
            # about a credential is the node's own bookkeeping, so it names the
            # node as the actor and the credential's label as the target.
            admin_auth.bind(CredentialStore(
                registry.db,registry.lock,ttl_days=admin_auth.credential_ttl_days,
                record=lambda action,detail,label: registry.record_outcome(
                    None,None,action,"ok",detail,actor=("system",None),target=("key",label))))
    # #383: the budgets that outlive the process. They are counted in the
    # control database when there is one, so a restart does not forget a spent
    # window and two processes that open this database cannot both spend one
    # budget. A node without the identity layer has no control database and
    # keeps its counters in the process, which docs/DEPLOY.md records.
    limits=RateLimits(registry.db if registry is not None else None,
                      registry.lock if registry is not None else None)
    if hasattr(tools,"set_spend_gate"):
        # #81: node-level operator configuration (environment/file), checked
        # before any provider egress. The quota is node-wide across every
        # workspace database on this node, including deleted workspaces whose
        # usage was carried into the node-level ledger. A missing or unreadable
        # store fails closed instead of being skipped.
        def provider_billing_store(scope):
            if scope in (None,"local"):
                return workspace.billing
            if registry is not None:
                try:return registry.provider_spend_store(scope)
                except Exception:return None
            return None
        def provider_billing_stores():
            if registry is None:
                return [workspace.billing]
            return registry.provider_spend_stores()
        tools.set_spend_gate(provider_spend.ProviderSpendGate(provider_billing_store,provider_billing_stores))
    def write_export_package(directory,name,manifest,state,carried):
        """Write one companion export package and return its path, size and manifest hash.

        The same discipline as ``write_export``: private from its first byte
        under a temporary name, fsynced, read back entry by entry, and only then
        given its final name, so a process killed half way leaves nothing the
        JSON export could point at.
        """
        target=Path(directory)/name
        scratch=Path(directory)/("."+name+".tmp-"+secrets.token_hex(6))
        try:
            with os.fdopen(os.open(str(scratch),os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600),"wb") as out:
                write_package(out,manifest,state,carried)
                out.flush()
                os.fsync(out.fileno())
            digest=check_package(scratch,manifest,state,carried)
            size=scratch.stat().st_size
            try:
                os.link(str(scratch),str(target))
            except FileExistsError:
                raise
            except OSError:
                # A filesystem without hard links: rename instead, never over a file that exists.
                if target.exists():
                    raise
                os.rename(str(scratch),str(target))
        finally:
            try:scratch.unlink()
            except FileNotFoundError:pass
        _fsync_dir(directory)
        return target,size,digest
    def export_workspace(workspace_id):
        instance=registry.open(workspace_id)
        archive=instance.backup()
        now=dt.datetime.now(dt.timezone.utc)
        stem="workspace-"+workspace_id+"-"+now.strftime("%Y%m%dT%H%M%S%fZ")
        # The package carries the attachments the archive still names. The JSON export stays
        # beside it and names the package, its exact size and the hash of its manifest; a
        # workspace with nothing retained gets no package and no `artefacts` key.
        records={record.get("id"):record for record in archive["state"].get("artifacts",[])
                 if isinstance(record,dict)}
        carried,orphans,failed=instance.artefacts.exportable(workspace_id,records)
        if carried:
            manifest=export_manifest(carried,now.isoformat(timespec="milliseconds").replace("+00:00","Z"))
            package,size,digest=write_export_package(registry.exports_dir,stem+".artefacts.zip",
                                                     manifest,archive["state"],carried)
            archive["artefacts"]={"file":package.name,"bytes":size,"manifestSha256":digest}
        target=write_export(registry.exports_dir,stem+".private.json",archive)
        log("workspace.exported",status="ok")
        return Exported(target,orphans,len(carried),failed)
    def cleanup_workspace(path):
        key=Path(path).with_name(Path(path).stem+".model.key")
        try:key.unlink()
        except FileNotFoundError:pass
        if registry is not None:
            ident=registry.workspace_id_for_path(path)
            if ident:
                purge_tenant(artefacts_dir,ident)
    stop=threading.Event()
    failure={"exit":1}
    def worker():
        turn=0
        targets=[workspace] if registry is None else []
        while not stop.wait(.5):
            if registry is not None:
                targets=refresh_targets(registry,log)
            for target in targets:
                try:
                    target.tick()
                except Exception:
                    log("worker.error", code="tick_failed")
            if targets and os.getenv("AERION_FLIGHT_INDEX") and not stop.is_set():
                target=targets[turn % len(targets)]
                turn+=1
                try:
                    target.flight_reviews.advance(target.flight_revision,target.state,AIRPORTS)
                except Exception:
                    log("worker.error",code="flight_review_failed")
    class Handler(BaseHTTPRequestHandler):
        # Per request, set in begin(); the class attributes are what a response
        # sees if the base class asks for one before a handler runs.
        request_id=None
        started=None
        label="other"
        settled=False
        head_only=False
        # The one audit row an operator request owes, set by admin_route and
        # written by send before the answer leaves; every other route has none.
        admin_record=None
        def log_message(self,fmt,*args): pass
        def begin(self):
            # One id per request, made here and never taken from the caller, so
            # an id in a log line can never be a string somebody sent. The
            # label is derived from the path alone, so a request that never
            # reaches a route is still counted under a fixed name.
            self.request_id=secrets.token_hex(8)
            # The audit context of this request starts with the id and no
            # actor: a row written before anything authenticates names nobody.
            audit_policy.begin_request(self.request_id)
            self.started=time.monotonic()
            self.settled=False
            # A HEAD never writes a body; do_HEAD turns this on for the one
            # kind of answer it gives, and every other request starts at False.
            self.head_only=False
            self.label=route_label(urlparse(getattr(self,"path","") or "").path)
            if getattr(self,"request_version","HTTP/1.0")=="HTTP/0.9":
                # A request line the standard library could not read has no
                # version yet, and an HTTP/0.9 answer carries no header at all.
                # The node answers HTTP/1.0, so every response — including a
                # refusal of a line it could not parse — can carry the id.
                self.request_version="HTTP/1.0"
        def require(self,principal,minimum):
            """Enforce the role matrix, and record a refusal the node decided.

            A 403 for a principal the node authenticated is an action that did
            not happen, so it is recorded; an unauthenticated caller writes
            nothing, because the node does not know who it is. The route is the
            node's own label, never a path a caller sent.
            """
            try:
                return require_role(principal,minimum)
            except TenancyError as error:
                if error.status==403 and principal and registry is not None:
                    member=(principal.get("member") or {}).get("id")
                    registry.record_denial(principal["workspace"]["id"],member,"role.denied",
                                           {"route":self.label,"required":minimum,"role":principal.get("role")})
                raise
        def settle(self,status=None):
            """Record the one response of this request: one metric, one log line.

            Called by `send` with the status it wrote and by `do_GET`'s finally
            with none, so a request whose response never left the process is
            still counted — as status 0, the `other` class — instead of being
            dropped. A second call is ignored: one request is one response.
            """
            if self.settled:return
            self.settled=True
            if status is None:status=0
            duration=(time.monotonic()-self.started)*1000.0
            metrics.record(self.label,status,duration)
            log("request",route=self.label,method=getattr(self,"command",None) or "",status=status,
                durationMs=round(duration,1),requestId=self.request_id)
        def end_headers(self):
            # Every response the process writes — a route's answer, a redirect,
            # or a protocol-level refusal from the standard library — carries
            # the id of the request that caused it.
            if self.request_id is None:self.begin()
            self.send_header("X-Request-Id",self.request_id)
            BaseHTTPRequestHandler.end_headers(self)
        def send_error(self,code,message=None,explain=None):
            # A malformed request line or an unknown HTTP version is answered
            # before any route runs; it gets the same id, metric and log line.
            if self.request_id is None:self.begin()
            try:
                BaseHTTPRequestHandler.send_error(self,code,message,explain)
            finally:
                self.settle(code)
        def _extra_headers(self,content_type,length,headers=None):
            # A 304 names no representation: it carries neither a type nor a
            # length, because a client that saw a length would wait for bytes
            # that never come. Every other answer names both.
            extra={}
            if content_type is not None:extra["Content-Type"]=content_type
            if length is not None:extra["Content-Length"]=str(length)
            extra.update({"Cache-Control":"no-store",
                          "X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer",
                          "Content-Security-Policy":"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'self'"})
            if hosted:extra["Strict-Transport-Security"]="max-age=31536000"
            extra.update(headers or {})
            # The id is the node's own, whatever a caller passed in `headers`.
            extra.pop("X-Request-Id",None)
            return extra
        def _write_headers(self,status,content_type,length,headers=None):
            self.send_response(status)
            for key,value in self._extra_headers(content_type,length,headers).items():
                for item in (value if isinstance(value,(list,tuple)) else (value,)):
                    self.send_header(key,item)
            self.end_headers()
        def send(self,status,data,content_type="application/json",headers=None):
            if self.request_id is None:self.begin()
            payload=json.dumps(data,ensure_ascii=False).encode() if content_type=="application/json" and not isinstance(data,bytes) else data
            # An operator request's own audit row is written before the answer
            # leaves, so a reader never holds an answer whose record is not
            # there yet. One request writes one row: the hook is taken here.
            record,self.admin_record=self.admin_record,None
            if record is not None:record(status)
            self._write_headers(status,content_type,len(payload),headers)
            # The headers of a HEAD are the headers of the GET; the body is not
            # sent, and only a document-root answer ever sets head_only.
            if not self.head_only:self.wfile.write(payload)
            self.settle(status)
        def send_not_modified(self,headers):
            # 304: the validators the caller already holds, and nothing else.
            if self.request_id is None:self.begin()
            self._write_headers(304,None,None,headers)
            self.settle(304)
        def send_file(self,status,path,content_type,headers=None):
            if self.request_id is None:self.begin()
            size=path.stat().st_size
            self._write_headers(status,content_type,size,headers)
            with path.open("rb") as stream:
                while True:
                    chunk=stream.read(65536)
                    if not chunk:break
                    self.wfile.write(chunk)
            self.settle(status)
        def redirect(self,location,headers=None):
            # A redirect carries no body: nothing about the request is echoed.
            self.send(302,b"",content_type="text/plain; charset=utf-8",headers=dict(headers or {},Location=location))
        def client_ip(self):
            # Behind the one trusted proxy the socket address is the proxy's;
            # the right-most forwarded hop is the client the proxy saw.
            if hosted:
                forwarded=self.headers.get("X-Forwarded-For","")
                candidate=forwarded.rsplit(",",1)[-1].strip() if forwarded else ""
                try:ipaddress.ip_address(candidate)
                except ValueError:pass
                else:return candidate
            return self.client_address[0]
        def budget_class(self):
            """The one budget class this request is counted against (#383).

            It is read from the path, the method and whether a pairing token
            was offered, so a caller cannot choose the class it is charged to.
            """
            return rate_limits.classify(urlparse(self.path).path,self.command,
                                        self.headers.get("Authorization",""))
        def authenticate(self):
            """The principal of this request, counted against its workspace's budget.

            The workspace dimension can only be spent once the node knows which
            workspace the caller is, so it is counted here and never before.
            """
            principal=registry.authenticate(self.session_token())
            limits.spend("workspace",self.budget_class(),principal["workspace"]["id"])
            return principal
        def cookie(self,value,max_age):
            return "aerion_session=%s; Path=/; HttpOnly; SameSite=Strict; Max-Age=%d%s" % (value,max_age,"; Secure" if hosted else "")
        def oauth_cookie(self,name,value,max_age):
            return "%s=%s; Path=/api/auth/github; HttpOnly; SameSite=Lax; Max-Age=%d%s" % (name,value,max_age,"; Secure" if hosted else "")
        def cookie_value(self,name):
            for part in self.headers.get("Cookie","").split(";"):
                key,_,value=part.strip().partition("=")
                if key==name:return value
            return None
        def session_token(self):
            header=self.headers.get("Authorization","")
            if header.startswith("Bearer "):return header[7:]
            for part in self.headers.get("Cookie","").split(";"):
                key,_,value=part.strip().partition("=")
                if key=="aerion_session" and value:return value
            return None
        def expose_token(self):
            # Browsers always send Fetch Metadata; CLI, tests and scripts do not.
            # A browser therefore only ever receives the HttpOnly cookie, never the token.
            return self.headers.get("Sec-Fetch-Site") is None and self.headers.get("Origin") is None
        def sync_peer_route(self,path,query):
            """Read-only bundle access with a workspace-scoped pairing token."""
            header=self.headers.get("Authorization","")
            if not header.startswith("Bearer aer1p_"):return False
            token=header[7:]
            # Charged before a single workspace is opened: a caller with no
            # token at all must not be able to make the node open every one.
            limits.spend("ip","sync_peer",self.client_ip())
            if registry is None:
                candidates=[workspace]
            else:
                candidates=[registry.open(row["id"]) for row in registry.live_workspaces()]
            for candidate in candidates:
                try:
                    peer = candidate.authenticate_sync_peer(token)
                except Exception:
                    peer = None
                if peer:
                    if path == "/api/sync/changes" and self.command == "GET":
                        return self.send(200, candidate.sync_bundle(query.get("since", ["0"])[0]))
                    raise DomainError("Sync tokens can only read a changes bundle", 403)
            raise DomainError("Unauthorized",401)
        def import_workspace(self,principal,body,package):
            """Create a workspace from an export and, when ``package`` is given, its attachments."""
            created=registry.create_workspace(principal,body.get("name"))
            ident=created["workspace"]["id"]
            try:
                instance=registry.open(ident)
                instance.restore_backup(body.get("archive"),0)
                if package is not None:
                    try:
                        self.import_package(instance,package)
                    except Exception:
                        # No attachment outlives the workspace that was refused.
                        purge_tenant(instance.artefacts.root,ident)
                        raise
            except DomainError:
                registry.discard(ident,"import_rejected")
                raise
            except (AttributeError,ValueError,TypeError,KeyError):
                registry.discard(ident,"import_rejected")
                raise DomainError("Invalid workspace archive")
            except Exception:
                registry.discard(ident,"import_failed")
                raise
            registry.note(ident,created["memberId"],"workspace.imported",{"name":created["workspace"]["name"]})
            return {"workspace":registry.describe(ident),"imported":True}
        def claimed_package(self,principal,body):
            """Check the companion package an import claims, before anything is created.

            The claim names a package this session staged, and the package must be
            the one the archive's ``artefacts`` key describes: the same size, the
            same manifest hash and the same state. Every file must be importable as
            the record names it, and the artefact volume must have room for all of
            them. The claim is spent here; the caller removes the package's file.
            """
            claim=body.get("artefacts")
            if not isinstance(claim,dict) or not isinstance(claim.get("import"),str):
                raise ArtefactError("The import names no staged package",400,"invalid_import")
            package=staged_packages.take(claim["import"],principal["session"]["id"])
            try:
                archive=body.get("archive")
                declared=(archive or {}).get("artefacts")
                if not isinstance(declared,dict) or declared.get("bytes")!=package["bytes"] \
                        or declared.get("manifestSha256")!=package["manifestSha256"] \
                        or (archive or {}).get("state")!=package["archive"]:
                    raise ArtefactError("The staged package is not the companion of this export",409,
                                        "artefact_import_mismatch")
                named={item.get("id"):item for item in ((archive.get("state") or {}).get("artifacts") or [])
                       if isinstance(item,dict)}
                plan=[]
                for ident,file in package["files"].items():
                    item=named.get(ident) or {}
                    kind=item.get("kind") if item.get("kind") is not None else file["kind"]
                    try:
                        content_type=validate_content_type(file["contentType"],kind)
                    except ArtefactError:
                        # A package the browser wrote names the binding's type, or none; the entry's extension then says.
                        guessed=EXPORT_TYPES.get(str(file["fileName"]).rsplit(".",1)[-1].lower())
                        if guessed is None:
                            raise
                        content_type=validate_content_type(guessed,kind)
                    if not ARTEFACT_ID.match(ident):
                        raise ArtefactError("Invalid upload id",400,"invalid_id")
                    if file["bytes"]>min(MAX_BYTES,PRODUCT_MAX_BYTES):
                        raise ArtefactError("Upload exceeds the product attachment cap",413,"too_large")
                    try:
                        created=dt.datetime.fromisoformat(str(item.get("receivedAt")).replace("Z","+00:00")).timestamp()
                    except ValueError:
                        raise ArtefactError("Invalid upload time",400,"invalid_created")
                    plan.append({"id":ident,"kind":kind,"contentType":content_type,"bytes":file["bytes"],
                                 "sha256":file["sha256"],"fileName":file["fileName"],"created":created})
                if sum(step["bytes"] for step in plan)>_volume_free(artefact_root):
                    raise ArtefactError("Not enough space to restore the attachments",507,"insufficient_storage")
                return dict(package,plan=plan)
            except Exception:
                StagedPackages.discard(package)
                raise
        def import_package(self,instance,package):
            """Put every file of a checked package back under the id the restored archive names.

            Each file is read out of the package to a private temporary file and
            stored by ``import_file`` with workspace retention, whatever retention
            it had before (signed off by Chief acting for Owner, 2026-12-30), so
            the attachment outlives the session that restored it.
            """
            tenant=registry.workspace_id_for_path(instance.path)
            for step in package["plan"]:
                temp=staged_packages.directory/(".restore-"+secrets.token_hex(16))
                try:
                    with zipfile.ZipFile(package["path"]) as bundle, \
                            os.fdopen(os.open(str(temp),os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600),"wb") as out:
                        with bundle.open(step["fileName"]) as member:
                            shutil.copyfileobj(member,out,1<<20)
                    instance.artefacts.import_file(tenant,step["id"],kind=step["kind"],
                                                   content_type=step["contentType"],source=temp,length=step["bytes"],
                                                   sha256=step["sha256"],retention="workspace",created=step["created"])
                finally:
                    try:temp.unlink()
                    except FileNotFoundError:pass
        def stage_package(self,principal,query):
            """Stage one companion package the client streams for a later restore.

            Owner only, as the import route is, behind the origin checks of
            ``/api/uploads``. The body is streamed to a private file, never held
            in memory, with or without ``Content-Length``. The client declares
            the package's exact size and the hash of its manifest: the size is
            compared first and the hash second. The only guard on size is the
            space the volumes have; a package they cannot hold is refused with
            507. What was written is removed for every refusal.
            """
            self.require(principal,"owner")
            if self.headers.get("Origin") not in [None,*origins]:raise DomainError("Invalid origin",403)
            if self.headers.get("Sec-Fetch-Site")=="cross-site":raise DomainError("Forbidden",403)
            try:length=int(query.get("bytes",[""])[0])
            except ValueError:raise ArtefactError("Invalid bytes",400,"invalid_length")
            if length<0:raise ArtefactError("Invalid bytes",400,"invalid_length")
            digest=query.get("manifestSha256",[""])[0]
            if not SHA256.match(digest):raise ArtefactError("Invalid manifestSha256",400,"invalid_digest")
            if "chunked" in self.headers.get("Transfer-Encoding","").lower():
                source,content_length=_chunked(self.rfile),None
            else:
                # Without chunked framing the size is announced, or there is no body to read.
                if self.headers.get("Content-Length") is None:
                    raise ArtefactError("Content-Length is required",400,"length_required")
                try:content_length=int(self.headers["Content-Length"])
                except ValueError:raise ArtefactError("Invalid Content-Length",400,"invalid_length")
                source=_exact(self.rfile,length)
            try:
                token,record=staged_packages.stage(source,length,digest,principal["session"]["id"],content_length)
            except ArtefactError as error:
                if error.code in ("insufficient_storage","length_mismatch"):
                    # The body may not have been read to its end, so this connection
                    # cannot serve another request. What the client still sends is
                    # read and dropped for a moment, so it can read the refusal.
                    self.close_connection=True
                    try:
                        self.connection.settimeout(2)
                        dropped=0
                        while dropped<256*1024*1024:
                            chunk=self.rfile.read(1<<20)
                            if not chunk:break
                            dropped+=len(chunk)
                    except OSError:pass
                raise
            if registry is not None:
                # One row per staged package, as an upload writes one, scoped to
                # the workspace of the member who staged it: the package itself
                # belongs to no workspace until the import claims it. The row
                # carries two counts only. The import token, the members' names,
                # hashes and content and the manifest hash stay out of it; a
                # staging that is refused above writes nothing.
                registry.note(principal["workspace"]["id"],principal["member"]["id"],"artefact.staged",
                              {"bytes":record["bytes"],"files":len(record["files"])})
            return self.send(200,{"import":token,"bytes":record["bytes"],"manifestSha256":record["manifestSha256"]})
        def upload_route(self,path,query,active,principal):
            """Artefact bytes and metadata for the authenticated tenant only.

            The tenant is derived from the authenticated principal (or the local
            single-user tenant), never from the path or query; every lookup
            filters by that tenant. No public URL and no storage path is returned.
            The optional workspace/session binding pair is validated here before
            any bytes are read, written or deleted, so a stale page cannot act on
            the session that replaced it.
            """
            from next_session import binding_matches
            if not binding_matches(self.headers,principal):
                return self.send(409,{"error":"Session changed. Reload.","code":"session_binding_changed"})
            if path=="/api/import/artefacts":
                # Only POST stages a package, as docs/DEPLOY.md section 14
                # documents the route. Another method that reaches it is refused
                # before anything is read or written, with the node's answer for a
                # method it does not serve. The body it may carry is not read, so
                # this connection cannot serve another request.
                if self.command!="POST":
                    log("request.error", status=405, method=self.command, route=self.label, requestId=self.request_id)
                    self.close_connection=True
                    return self.send(405,{"error":"Method not allowed"},headers={"Allow":"POST"})
                return self.stage_package(principal,query)
            tenant=LOCAL_TENANT if registry is None else principal["workspace"]["id"]
            store=active.artefacts
            parts=[part for part in path.strip("/").split("/") if part]
            if self.command=="GET":
                if path=="/api/uploads":
                    return self.send(200,{"uploads":store.list(tenant)})
                if len(parts)==3 and parts[2]:
                    view=store.get(tenant,parts[2])
                    if view is None:raise DomainError("Not found",404)
                    return self.send(200,view)
                if len(parts)==4 and parts[3]=="content":
                    found=store.content(tenant,parts[2])
                    if found is None:raise DomainError("Not found",404)
                    target,view=found
                    ident=view["artifact"]["id"]
                    return self.send_file(200,target,view["contentType"],
                                          headers={"Content-Disposition":'attachment; filename="%s"' % ident})
                raise DomainError("Not found",404)
            if path=="/api/uploads":
                if self.headers.get("Origin") not in [None,*origins]:raise DomainError("Invalid origin",403)
                if self.headers.get("Sec-Fetch-Site")=="cross-site":raise DomainError("Forbidden",403)
                if self.headers.get("Transfer-Encoding"):
                    raise ArtefactError("Content-Length is required",400,"length_required")
                raw=self.headers.get("Content-Length")
                if raw is None:
                    raise ArtefactError("Content-Length is required",400,"length_required")
                try:length=int(raw)
                except (TypeError,ValueError):
                    raise ArtefactError("Invalid Content-Length",400,"invalid_length")
                if length<0 or length>PRODUCT_MAX_BYTES:
                    raise ArtefactError("Upload exceeds the product attachment cap",413,"too_large")
                session_expires=None
                if registry is not None:
                    try:
                        session_expires=dt.datetime.fromisoformat(
                            principal["session"]["expiresAt"].replace("Z","+00:00")).timestamp()
                    except (KeyError,TypeError,ValueError):
                        session_expires=None
                view=store.create(tenant,kind=query.get("kind",[""])[0],
                                  content_type=self.headers.get("Content-Type",""),
                                  source=self.rfile,length=length,
                                  retention=query.get("retention",[""])[0],
                                  session_expires=session_expires)
                if registry is not None:
                    registry.note(tenant,principal["member"]["id"],"artefact.uploaded",
                                  {"kind":view["artifact"]["kind"],"bytes":view["artifact"]["bytes"]})
                return self.send(200,view)
            if len(parts)==4 and parts[3]=="delete":
                if self.headers.get("Origin") not in [None,*origins]:raise DomainError("Invalid origin",403)
                if self.headers.get("Sec-Fetch-Site")=="cross-site":raise DomainError("Forbidden",403)
                # A concurrent revision can relink a file between metadata
                # removal and cleanup. Serialize this check with archive saves.
                with active.lock:
                    if self.headers.get("X-Aerion-Require-Unlinked") == "1" and any(
                        item.get("id") == parts[2] for item in active.state()["state"].get("artifacts", [])
                    ):
                        raise ArtefactError("Attachment is still linked",409,"attachment_linked")
                    view=store.delete(tenant,parts[2])
                if view is None:raise DomainError("Not found",404)
                if registry is not None:
                    registry.note(tenant,principal["member"]["id"],"artefact.deleted",
                                  {"kind":view["artifact"]["kind"],
                                   "bytes":view["artifact"]["bytes"]})
                return self.send(200,{"deleted":view["artifact"]["id"]})
            raise DomainError("Not found",404)
        def read_body(self):
            if self.command!="POST":return {}
            if self.headers.get("Origin") not in [None,*origins]:raise DomainError("Invalid origin",403)
            try:
                n=int(self.headers.get("Content-Length","0"))
                if not 0<n<=5*1024*1024:raise DomainError("Request exceeds 5 MB",413)
                body=json.loads(self.rfile.read(n))
                if not isinstance(body,dict):raise ValueError()
            except (ValueError,TypeError):raise DomainError("Invalid JSON")
            return body
        def session_payload(self,principal):
            payload={"mode":"workspace","workspace":principal["workspace"],"member":principal["member"],
                     "role":principal["role"],"session":principal["session"],
                     "workspaces":registry.workspaces_for(principal),
                     "deployment":"cloud" if cloud else "self-hosted",
                     "hosted":hosted,
                     "signup":registry.signup_mode,
                     "localModel":local_model.status(),
                     "github":github.status(),
                     "support":support_url or None,"statusPage":status_url or None,
                     # The bound the node actually enforces, advertised so the
                     # client refuses a file before it reads it.
                     "uploadMaxBytes":PRODUCT_MAX_BYTES,
                     # Whether an operator console exists on this node. A
                     # traveller's report is handed to an operator, so the
                     # page offers that button only when there is one.
                     "operator":admin_auth.enabled}
            if self.expose_token():payload["token"]=principal["token"]
            return payload
        def github_route(self,path,query):
            """The two browser navigations of the GitHub flow. Always a redirect."""
            if self.command!="GET":raise DomainError("Not found",404)
            def back(code,state=None,retry_after=None):
                # The nonce cookie is named for the state it belongs to, so a
                # refusal clears the one this attempt used and leaves the nonce
                # of another tab alone. The name is a digest of the state and a
                # state that is not one this node issues names no cookie at all.
                name=GITHUB_NONCE_COOKIE(state) if state and GITHUB_STATE.match(state) else None
                headers={"Set-Cookie":self.oauth_cookie(name,"",0)} if name else {}
                # #383: a spent budget stays a redirect and says when to retry.
                if retry_after is not None:headers["Retry-After"]=str(retry_after)
                return self.redirect("/?github_error="+code,headers=headers or None)
            try:
                limits.spend("ip","auth",self.client_ip())
            except RateLimitError as error:
                # The two sign-in navigations are browser navigations: a spent
                # budget stays a redirect, and says when to try again.
                log("auth.github",route=path,status="rate_limited")
                return back("rate_limited",retry_after=error.retry_after)
            if path==GITHUB_START:
                if not github.configured:return back("unconfigured")
                intent=query.get("intent",["signin"])[0]
                if intent not in ("signin","link"):return back("invalid_request")
                fields={"intent":intent}
                if intent=="link":
                    # The link intent is a browser navigation: it keeps the
                    # redirect contract and is not charged a workspace budget.
                    try:principal=registry.authenticate(self.session_token())
                    except TenancyError:return back("auth_required")
                    fields.update(workspaceId=principal["workspace"]["id"],memberId=principal["member"]["id"],
                                  sessionId=principal["session"]["id"])
                try:state,record=github.states.issue(owner=self.client_ip(),**fields)
                except GitHubError as error:return back("rate_limited" if error.code=="too_many_pending" else "failed")
                log("auth.github",route=path,status="started")
                return self.redirect(github.authorize_url(state,record["challenge"]),
                                     headers={"Set-Cookie":self.oauth_cookie(GITHUB_NONCE_COOKIE(state),record["nonce"],
                                                                            int(GITHUB_STATE_TTL))})
            if path==GITHUB_CALLBACK:
                state=query.get("state",[""])[0]
                code=query.get("code",[""])[0]
                if query.get("error"):
                    github.states.discard(state)
                    log("auth.github",route=path,status="denied")
                    return back("denied",state)
                if not GITHUB_STATE.match(state) or not GITHUB_CODE.match(code):return back("invalid_request",state)
                record=github.states.consume(state,self.cookie_value(GITHUB_NONCE_COOKIE(state)))
                if record is None:
                    log("auth.github",route=path,status="state_rejected")
                    return back("state",state)
                token=None
                try:
                    token=github.exchange(code,record["verifier"])
                    profile=github.profile(token)
                except GitHubError as error:
                    log("auth.github",route=path,status=error.code)
                    return back(error.code if error.code in GITHUB_ERRORS else "failed",state)
                finally:
                    # The access token lives for one callback and is dropped here.
                    token=None
                try:
                    if record.get("intent")=="link":
                        principal=registry.link_identity(record["workspaceId"],record["memberId"],"github",
                                                        profile["subject"],profile["login"],
                                                        revoke_session=record["sessionId"])["principal"]
                        status="linked"
                    else:
                        if registry.signup_open:
                            result=registry.sign_up("github",profile["subject"],profile["login"])
                            principal=result["principal"]
                            status="created" if result["created"] else "signed_in"
                        else:
                            principal=registry.sign_in("github",profile["subject"])
                            status="signed_in"
                except TenancyError as error:
                    reason=error.details.get("code","failed")
                    log("auth.github",route=path,status=reason)
                    return back(reason if reason in GITHUB_ERRORS else "failed",state)
                log("auth.github",route=path,status=status)
                return self.redirect("/?github="+status,
                                     headers={"Set-Cookie":[self.oauth_cookie(GITHUB_NONCE_COOKIE(state),"",0),
                                                            self.cookie(principal["token"],SESSION_TTL)]})
            raise DomainError("Not found",404)
        def metrics_payload(self):
            """Counts, buckets and node facts: metadata only, never a ledger value."""
            status,body=readiness.probe()
            payload=metrics.snapshot()
            payload["generatedAt"]=dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3]+"Z"
            payload["readiness"]={"stage":body["stage"],"ready":readiness.is_ready,
                                  "uptimeSeconds":body["uptimeSeconds"],"readySeconds":body.get("readySeconds")}
            payload["node"]={"schema":SCHEMA_VERSION,"hosted":hosted,"cloud":cloud}
            counts=registry.admin_overview()["counts"]
            payload["workspaces"]={name:counts[name] for name in
                                   ("active","suspended","deleted","members","sessions","identities","pendingInvites")}
            payload["storage"]=registry.admin_storage()
            payload["backup"]=_backup_state(backup_dir)
            return payload
        def admin_row(self,label):
            """The one audit row this operator request owes, as a callable.

            ``send`` calls it with the status it is about to write, and a
            request that failed calls it with the error it caught; either way
            the row is written before the answer leaves. Nothing in it is a
            string a caller sent: the route is the node's own label, the method
            is one of the two the node serves and the code is one of its own.
            A request that already wrote a row of its own — an action, or a
            refusal the registry recorded — owes nothing more.
            """
            def record(status=None,error=None):
                if registry is None:return
                actor=audit_policy.current()["actor"]
                if error is not None:
                    outcome,code=audit_policy.outcome_for(error)
                elif status is None:
                    outcome,code="failed",self.admin_code
                else:
                    outcome="ok" if status<400 else ("denied" if status<500 else "failed")
                    code=self.admin_code
                detail={"route":label,"method":self.command if self.command in ("GET","POST") else "other"}
                if status is not None:detail["status"]=status
                if code:detail["code"]=code
                if actor and actor[0]=="operator":detail["operator"]=actor[1]
                if self.admin_recorded():return
                registry.record_outcome(None,None,"admin.request",outcome,detail,actor=actor,
                                        target=("admin",label))
            return record
        def admin_recorded(self):
            """Whether this request already wrote a row that names its operator.

            An action and a refusal the registry recorded carry this request's
            id and the operator as actor, so the row this request owes is
            already in the trail and nothing more is written.
            """
            with registry.lock:
                return registry.db.execute(
                    "SELECT 1 FROM audit WHERE request_id=? AND actor_kind='operator' LIMIT 1",
                    (self.request_id,)).fetchone() is not None
        def admin_refusal(self,status,code,error,headers=None):
            """Answer one refusal, and keep its code for the row the request owes."""
            self.admin_code=code
            return self.send(status,{"error":error,"code":code},headers=headers)
        def admin_route(self,path,query):
            """The operator's routes: metadata about tenants, never tenant data.

            They are reached with a configured operator token and nothing else.
            A session is never consulted, a cookie is never accepted, and the
            tokens are compared in constant time and never written anywhere.
            Every request log line carries the authenticated operator label, or
            ``unidentified`` when the request did not authenticate.

            Every request also owes the audit trail exactly one row naming the
            credential as actor: an action writes its own row (a suspension, a
            triage, a refusal the registry recorded), and every path that wrote
            nothing — a read, a refused credential, a path the node does not
            serve — writes ``admin.request`` here, before the answer leaves.
            """
            parts=[part for part in path.strip("/").split("/") if part]
            # The log gets a fixed vocabulary, never a caller-supplied string.
            label=parts[2] if len(parts)>2 and parts[2] in ("overview","workspaces","audit","metrics","reports","provider-cost") else "other"
            self.admin_code=None
            self.admin_record=self.admin_row(label)
            error=None
            try:
                return self.admin_dispatch(path,query,parts,label)
            except Exception as raised:
                error=raised
                raise
            finally:
                # A request that answered wrote its row in send; one that
                # raised writes it here, still before the refusal is sent.
                pending,self.admin_record=self.admin_record,None
                if pending is not None:
                    pending(getattr(error,"status",None),error)
        def admin_dispatch(self,path,query,parts,label):
            """Serve one operator route. The wrapper records what the request owes."""
            def request_log(status,operator=UNIDENTIFIED,route=label,**fields):
                log("admin.request",route=route,method=self.command,status=status,operator=operator,
                    requestId=self.request_id,**fields)
            if self.headers.get("Sec-Fetch-Site")=="cross-site":
                request_log("cross_site")
                raise DomainError("Forbidden",403)
            try:
                limits.spend("ip","operator",self.client_ip())
            except RateLimitError:
                request_log("rate_limited")
                raise
            locked=admin_auth.locked_for()
            if locked:
                # A run of failures reached the threshold the operator set, so
                # the console is closed for the cooldown: nothing is
                # authenticated and no failure is counted while it lasts.
                request_log("locked_out")
                return self.admin_refusal(429,"admin_locked_out","Too many requests",
                                          {"Retry-After":str(locked)})
            header=self.headers.get("Authorization","")
            offered=header[7:].encode("utf-8") if header.startswith("Bearer ") else b""
            try:
                credential=admin_auth.authenticate(offered)
            except AdminAuthError:
                # Fail closed: a token file that became unreadable or looser
                # stops serving instead of falling back to anything else.
                request_log("config_invalid")
                return self.admin_refusal(503,"admin_unavailable","Admin authentication unavailable")
            if credential is None:
                request_log("unauthorized")
                fired,run=admin_auth.record_failure()
                if fired:
                    log("admin.failure.threshold",route=label,method=self.command,status="threshold",
                        operator=UNIDENTIFIED,failedAttempts=run,threshold=admin_auth.failure_threshold,
                        requestId=self.request_id)
                return self.admin_refusal(401,"admin_unauthorized","Unauthorized")
            operator=credential.label
            # From here the credential's label is the actor of every audit row
            # this request writes, including the row that refuses it.
            audit_policy.set_actor("operator",operator)
            if credential.state!="ok":
                # The secret is the right one and the node refuses it anyway:
                # the record says this credential is no longer honoured.
                request_log(credential.state,operator=operator)
                return self.admin_refusal(401,"admin_%s"%credential.state,"Unauthorized")
            scope=scope_for(path,self.command)
            if not credential.allows(scope):
                # The credential is real and this route is not one of its own.
                request_log("forbidden",operator=operator)
                return self.admin_refusal(403,"admin_forbidden","Forbidden")
            if path=="/api/admin/overview" and self.command=="GET":
                request_log("ok",operator=operator,route="overview")
                overview=registry.admin_overview()
                overview["node"]["support"]={"configured":bool(support_url),"url":support_url}
                overview["node"]["statusPage"]={"configured":bool(status_url),"url":status_url}
                # A count of the reports waiting, never a traveller's words:
                # the console shows the backlog without reading the queue.
                overview["reports"]=reports.summary()
                # Token source and failed-attempt counter: never a token value,
                # and nothing leaves this node.
                overview["admin"]=admin_auth.snapshot()
                return self.send(200,overview)
            if path=="/api/admin/metrics" and self.command=="GET":
                request_log("ok",operator=operator,route="metrics")
                return self.send(200,self.metrics_payload())
            if path=="/api/admin/metrics/history" and self.command=="GET":
                # One window of what this node counted, and the verdict on the
                # two targets it can measure. Operator-only and aggregate-only:
                # counts, classes and buckets, never a route label, an id or a
                # path. The answer names the span it covers, so a window the
                # ring cannot reach back over is reported as incomplete rather
                # than answered as if it were whole.
                seconds,problem=parse_window(query.get("window",[""])[0],history.interval)
                if problem is not None:
                    raise DomainError(problem,400)
                report=history.report(history.default_window() if seconds is None else seconds)
                # Logged only once the report exists, so a window the node
                # refuses is never recorded as an answered request.
                request_log("ok",operator=operator,route="history")
                return self.send(200,report)
            if path=="/api/admin/provider-cost" and self.command=="GET":
                # Operator-only provider spend readout (#81). It never enters
                # any /api/billing/* response or a workspace session.
                request_log("ok",operator=operator,route="provider-cost")
                month=query.get("month",[""])[0] or None
                try:
                    report=provider_spend.build_report(provider_spend.node_database_paths(database),month=month)
                except ValueError as error:
                    raise DomainError(str(error),400) from error
                return self.send(200,report)
            if path=="/api/admin/metrics/acceptance" and self.command=="GET":
                # Operator-only acceptance report (#137): aggregates read from
                # this node's own databases, each opened read-only. Nothing is
                # written, no call is priced again and no workspace is named.
                report=acceptance_report.build_report(database)
                # Logged only once the report exists, so a report that cannot
                # be built is never recorded as an answered request.
                request_log("ok",operator=operator,route="acceptance")
                return self.send(200,report)
            if path=="/api/admin/workspaces" and self.command=="GET":
                request_log("ok",operator=operator,route="workspaces")
                return self.send(200,{"workspaces":registry.admin_workspaces()})
            if path=="/api/admin/audit" and self.command=="GET":
                request_log("ok",operator=operator,route="audit")
                return self.send(200,{"events":registry.admin_audit(query.get("limit",["100"])[0],
                                                                     query.get("workspace",[""])[0] or None)})
            if parts[2:3]==["reports"]:
                # The queue of data reports: the words a traveller wrote about
                # the catalogue, and the operator's decisions on them. The text
                # is the report; nothing from any archive is in this table.
                if path=="/api/admin/reports" and self.command=="GET":
                    request_log("ok",operator=operator,route="reports")
                    return self.send(200,reports.listing(query.get("status",[""])[0],query.get("limit",["100"])[0]))
                if len(parts)==4 and self.command=="GET":
                    request_log("ok",operator=operator,route="reports")
                    return self.send(200,{"report":reports.get(parts[3])})
                if len(parts)==5 and parts[4]=="resolve" and self.command=="POST":
                    body=self.read_body()
                    result=reports.resolve(parts[3],body.get("status"),body.get("note"))
                    registry.record_operator_action("report.triaged",{"report":parts[3],"status":result["status"]},operator=operator)
                    request_log("resolve",operator=operator,route="reports")
                    return self.send(200,{"report":result})
            if len(parts)>=4 and parts[2]=="workspaces":
                ident=parts[3]
                if len(parts)==4 and self.command=="GET":
                    request_log("ok",operator=operator,route="workspaces")
                    return self.send(200,registry.admin_workspace(ident))
                if len(parts)==5 and self.command=="POST" and parts[4] in ("suspend","resume","delete"):
                    body=self.read_body()
                    if parts[4]=="suspend":
                        result=registry.suspend(ident,body.get("reason"),operator=operator)
                    elif parts[4]=="resume":
                        result=registry.resume(ident,operator=operator)
                    else:
                        deleted=registry.admin_delete(ident,body.get("confirm"),export_workspace,cleanup_workspace,operator=operator)
                        # The operator learns the export's name, never a server path.
                        result={"deleted":deleted["deleted"],"export":Path(deleted["export"]).name,
                               "unexportedOrphanUploads":deleted["unexportedOrphanUploads"],
                               "exportedUploads":deleted["exportedUploads"],
                               "unexportedIntegrityFailedUploads":deleted["unexportedIntegrityFailedUploads"]}
                    request_log(parts[4],operator=operator,route="workspaces")
                    return self.send(200,result)
            raise DomainError("Not found",404)
        def identity_route(self,path,query):
            """Serve identity, workspace and member routes. Returns True when handled."""
            if path=="/api/session" and self.command=="GET":
                if self.headers.get("Sec-Fetch-Site")=="cross-site":raise DomainError("Forbidden",403)
                try:
                    principal=self.authenticate()
                except TenancyError as error:
                    if error.details.get("code")=="workspace_suspended":
                        # The session outlived its workspace's suspension (another
                        # process revoked it): say what happened, not "sign in".
                        return self.send(403,{"error":str(error),"code":"workspace_suspended",
                                              "hosted":hosted,"claim":not registry.has_owner(),
                                              "signup":registry.signup_mode,
                                              "github":github.status(),
                                              "support":support_url or None,"statusPage":status_url or None})
                    return self.send(401,{"error":"Authentication required","code":"auth_required",
                                          "hosted":hosted,"claim":not registry.has_owner(),
                                          "signup":registry.signup_mode,
                                          "github":github.status(),
                                          "support":support_url or None,"statusPage":status_url or None})
                return self.send(200,self.session_payload(principal))
            if path=="/api/session/claim":
                if self.command!="POST":raise DomainError("Not found",404)
                if not hosted:
                    if self.headers.get("X-Forwarded-For"):raise DomainError("Forbidden",403)
                    if self.client_address[0] not in ("127.0.0.1","::1","::ffff:127.0.0.1"):
                        raise DomainError("The first owner can only be claimed on loopback",403)
                body=self.read_body()
                if hosted:
                    # Behind a proxy the request says nothing about who sent it,
                    # so the first owner is claimed with the operator's token.
                    proof=body.get("bootstrapToken")
                    if not (bootstrap_token and isinstance(proof,str)
                            and secrets.compare_digest(proof.encode("utf-8"),bootstrap_token.encode("utf-8"))):
                        raise DomainError("A hosted node claims its first owner with AERION_BOOTSTRAP_TOKEN",403)
                principal=registry.claim(body.get("name"),body.get("email"),body.get("workspaceName"),bootstrap=hosted)
                payload=dict(self.session_payload(principal),claimed=True)
                return self.send(200,payload,headers={"Set-Cookie":self.cookie(principal["token"],SESSION_TTL)})
            if path=="/api/session/reenter":
                if self.command!="POST":raise DomainError("Not found",404)
                if hosted:raise DomainError("Owner re-entry by email is not available on a hosted node",403)
                if self.headers.get("X-Forwarded-For"):raise DomainError("Forbidden",403)
                if self.client_address[0] not in ("127.0.0.1","::1","::ffff:127.0.0.1"):
                    raise DomainError("Owner re-entry is only available on loopback",403)
                body=self.read_body()
                principal=registry.reenter(body.get("email"),body.get("workspaceId") or None)
                payload=dict(self.session_payload(principal),reentered=True)
                return self.send(200,payload,headers={"Set-Cookie":self.cookie(principal["token"],SESSION_TTL)})
            if path=="/api/session/identity" and self.command=="GET":
                principal=self.authenticate()
                return self.send(200,{"identities":registry.identities_of(principal["member"]["id"]),
                                      "auth":principal["auth"],"github":github.status()})
            if path=="/api/session/identity/github/unlink":
                if self.command!="POST":raise DomainError("Not found",404)
                self.read_body()
                principal=self.authenticate()
                result=registry.unlink_identity(principal,"github")
                return self.send(200,dict(result,auth="local"))
            if path=="/api/session/accept":
                if self.command!="POST":raise DomainError("Not found",404)
                body=self.read_body()
                principal=registry.accept(body.get("token"))
                payload=dict(self.session_payload(principal),accepted=True)
                return self.send(200,payload,headers={"Set-Cookie":self.cookie(principal["token"],SESSION_TTL)})
            if path=="/api/session/rotate":
                if self.command!="POST":raise DomainError("Not found",404)
                self.authenticate()
                principal=registry.rotate(self.session_token())
                return self.send(200,self.session_payload(principal),
                                 headers={"Set-Cookie":self.cookie(principal["token"],SESSION_TTL)})
            if path=="/api/session/switch":
                if self.command!="POST":raise DomainError("Not found",404)
                body=self.read_body()
                self.authenticate()
                principal=registry.switch(self.session_token(),body.get("workspaceId"))
                return self.send(200,self.session_payload(principal),
                                 headers={"Set-Cookie":self.cookie(principal["token"],SESSION_TTL)})
            if path=="/api/session/logout":
                if self.command!="POST":raise DomainError("Not found",404)
                self.read_body()
                registry.logout(self.session_token())
                return self.send(200,{"loggedOut":True},
                                 headers={"Set-Cookie":self.cookie("",0)})
            if path=="/api/session/leave":
                if self.command!="POST":raise DomainError("Not found",404)
                body=self.read_body()
                principal=self.authenticate()
                registry.leave(principal,principal["workspace"]["id"])
                return self.send(200,{"left":True},
                                 headers={"Set-Cookie":self.cookie("",0)})
            if path=="/api/audit" and self.command=="GET":
                principal=self.authenticate()
                self.require(principal,"viewer")
                # One bounded page, newest first. `nextBefore` is the id to pass
                # as `before` for the page before this one, and is null at the
                # end of the table.
                return self.send(200,registry.audit_page(principal["workspace"]["id"],
                                                        query.get("limit",["50"])[0],
                                                        query.get("before",[""])[0] or None))
            if path=="/api/audit/export" and self.command=="GET":
                principal=self.authenticate()
                self.require(principal,"viewer")
                # The same rows `/api/audit` answers, up to the export bound,
                # as one attachment. `truncated` says the table holds more.
                events,truncated=registry.audit_export(principal["workspace"]["id"])
                body=json.dumps({"format":"aerion-audit-export-v1",
                                 "workspaceId":principal["workspace"]["id"],
                                 "exportedAt":now(),"truncated":truncated,"events":events},
                                ensure_ascii=False).encode()
                return self.send(200,body,content_type="application/json; charset=utf-8",
                                 headers={"Content-Disposition":'attachment; filename="aerion-audit-%s.json"'
                                          % principal["workspace"]["id"]})
            if path=="/api/workspaces":
                principal=self.authenticate()
                if self.command=="GET":
                    return self.send(200,{"current":principal["workspace"],
                                          "workspaces":registry.workspaces_for(principal)})
                self.require(principal,"owner")
                body=self.read_body()
                created=registry.create_workspace(principal,body.get("name"))
                return self.send(200,{"workspace":created["workspace"],
                                      "role":"owner","created":True})
            if path=="/api/workspaces/import":
                if self.command!="POST":raise DomainError("Not found",404)
                principal=self.authenticate()
                self.require(principal,"owner")
                body=self.read_body()
                archive=body.get("archive")
                # An export is an object. Anything else is refused as the invalid
                # archive it is, on the path that asks for no companion package.
                if not isinstance(archive,dict):
                    return self.send(200,self.import_workspace(principal,body,None))
                if "artefacts" not in archive:
                    if "artefacts" in body:
                        raise ArtefactError("This export has no companion package",400,"invalid_import")
                    return self.send(200,self.import_workspace(principal,body,None))
                # An export that names a companion is restored with it or not at all: without its
                # bytes the archive would name attachments the workspace does not have.
                if "artefacts" not in body:
                    raise ArtefactError("This export carries attachments, so it can currently be restored only through the API, together with its companion package: send that package to POST /api/import/artefacts and pass the token it returns as the \"import\" member of the \"artefacts\" object with the import. The server refused this import and nothing was changed.",400,"artefacts_required")
                package=self.claimed_package(principal,body)
                try:
                    result=self.import_workspace(principal,body,package)
                finally:
                    # Finish cleanup before the client can observe success.
                    StagedPackages.discard(package)
                return self.send(200,result)
            if path.startswith("/api/workspaces/"):
                parts=[part for part in path.strip("/").split("/") if part]
                if len(parts)<3:raise DomainError("Not found",404)
                ident=parts[2]
                if ident=="import":raise DomainError("Not found",404)
                try:registry.describe(ident)
                except TenancyError:raise DomainError("Workspace not found",404)
                principal=self.authenticate()
                same=principal["workspace"]["id"]==ident
                if len(parts)==4 and parts[3]=="delete" and self.command=="POST":
                    body=self.read_body()
                    result=registry.delete_workspace(principal,ident,body.get("confirm"),export_workspace,cleanup_workspace)
                    return self.send(200,{"deleted":ident,"export":Path(result["export"]).name,
                                      "unexportedOrphanUploads":result["unexportedOrphanUploads"],
                                      "exportedUploads":result["exportedUploads"],
                                      "unexportedIntegrityFailedUploads":result["unexportedIntegrityFailedUploads"]})
                if not same:raise DomainError("Switch to that workspace first",403)
                self.require(principal,"viewer")
                if len(parts)==4 and parts[3]=="members" and self.command=="GET":
                    body={"workspace":principal["workspace"],"members":registry.members(ident)}
                    if principal["role"]=="owner":body["invites"]=registry.pending_invites(ident)
                    return self.send(200,body)
                if len(parts)==4 and parts[3]=="sessions" and self.command=="GET":
                    return self.send(200,{"sessions":registry.sessions(principal,ident)})
                if len(parts)==5 and parts[3]=="sessions" and self.command=="POST":
                    body=self.read_body()
                    if body.get("action")!="revoke":raise DomainError("action must be revoke")
                    return self.send(200,registry.revoke_session(principal,ident,parts[4]))
                if len(parts)==5 and parts[3]=="members" and self.command=="POST":
                    body=self.read_body()
                    action=body.get("action")
                    if action=="role":result=registry.change_role(principal,ident,parts[4],body.get("role"))
                    elif action=="remove":result=registry.remove_member(principal,ident,parts[4])
                    elif action=="transfer":return self.send(200,registry.transfer_ownership(principal,ident,parts[4]))
                    else:raise DomainError("action must be role, remove or transfer")
                    return self.send(200,{"member":result})
                if len(parts)==5 and parts[3]=="invites" and self.command=="POST":
                    body=self.read_body()
                    if body.get("action")!="revoke":raise DomainError("action must be revoke")
                    return self.send(200,registry.revoke_invite(principal,ident,parts[4]))
                if len(parts)==4 and parts[3]=="invites" and self.command=="POST":
                    body=self.read_body()
                    invite=registry.invite(principal,ident,body.get("email"),body.get("name"),
                                           body.get("role") or "viewer")
                    return self.send(200,dict(invite,
                        link="/#/join/"+invite["token"]))
                raise DomainError("Not found",404)
            return False
        def report_route(self):
            """A traveller hands the node the report the page built.

            Only the words the page previewed are stored, and the answer is a
            receipt: the id the node made, the time it took the report and the
            state the report starts in. A report changes nothing in an archive,
            so the read-only role may file one.
            """
            if self.command!="POST" or reports is None:raise DomainError("Not found",404)
            from next_session import binding_matches
            principal=self.authenticate()
            self.require(principal,"viewer")
            if not binding_matches(self.headers,principal):
                return self.send(409,{"error":"Session changed. Reload.","code":"session_binding_changed"})
            body=self.read_body()
            # The words are checked before the limiter, so a report the node
            # refuses never uses up the session's allowance.
            values=report_parts(body)
            limits.spend("ip","report",self.client_ip())
            key=report_session_key(principal)
            if not report_limiter.allow(key):
                refusal=ReportError("Too many reports from this session",429,"report_rate_limited")
                refusal.retry_after=report_limiter.retry_after(key)
                raise refusal
            receipt=reports.add(values)
            log("report.received",status="ok",requestId=self.request_id)
            return self.send(201,{"report":receipt})
        def sentinel_route(self, path, query, body, active, scope):
            svc = active.sentinel
            parts = [part for part in path.strip("/").split("/") if part]
            if len(parts) < 3 or parts[:2] != ["api", "sentinel"]:
                raise DomainError("Not found", 404)
            if parts[2] == "settings":
                if self.command == "GET":
                    return self.send(200, svc.settings())
                if len(parts) != 3:
                    raise DomainError("Not found", 404)
                return self.send(200, svc.update_settings(body))
            if parts[2] == "watches":
                if len(parts) == 3:
                    if self.command == "GET":
                        return self.send(200, {"watches": svc.list_watches()})
                    return self.send(201, svc.create_watch(body, scope=scope))
                watch_id = unquote(parts[3])
                if len(parts) == 4:
                    if self.command != "GET":
                        raise DomainError("Not found", 404)
                    return self.send(200, svc.get_watch(watch_id, include_history=True))
                if len(parts) == 5 and self.command == "POST":
                    if parts[4] == "update":
                        return self.send(200, svc.update_watch(watch_id, body))
                    if parts[4] == "delete":
                        return self.send(200, svc.delete_watch(watch_id))
                    if parts[4] == "run":
                        return self.send(200, svc.run_watch(watch_id))
                raise DomainError("Not found", 404)
            if parts[2] == "notifications":
                if len(parts) != 3 or self.command != "GET":
                    raise DomainError("Not found", 404)
                pick = lambda name, default="": query.get(name, [default])[0]
                return self.send(200, {"notifications": svc.list_notifications(
                    state=pick("state") or None, watch_id=pick("watch") or None,
                    limit=pick("limit") or 100)})
            if parts[2] == "push":
                if len(parts) == 4 and parts[3] == "key":
                    if self.command != "GET":
                        raise DomainError("Not found", 404)
                    return self.send(200, svc.vapid_key())
                if len(parts) == 4 and parts[3] == "subscriptions":
                    if self.command == "GET":
                        return self.send(200, {"subscriptions": svc.list_subscriptions()})
                    return self.send(201, svc.register_subscription(
                        body, user_agent=self.headers.get("User-Agent", "")))
                if (len(parts) == 6 and parts[3] == "subscriptions" and parts[5] == "delete"
                        and self.command == "POST"):
                    return self.send(200, svc.remove_subscription(unquote(parts[4])))
                raise DomainError("Not found", 404)
            raise DomainError("Not found", 404)
        def document_root_path(self,path):
            """Whether a path is answered from `dist/` rather than by a route.

            A HEAD is served for these paths only, so no route — and no write —
            can ever be reached by a method that carries no body.
            """
            return not (path.startswith("/api/") or path in ("/healthz","/readyz","/profile.json","/passport.json"))
        def is_current(self,digest,modified):
            """Whether the caller already holds this file (RFC 7232 conditional requests).

            If-None-Match decides when both validators are sent, and its tags are
            compared weakly, so a `W/` prefix still matches the tag the node sent.
            A header the node cannot read is not a reason to refuse the file.
            """
            offered=self.headers.get("If-None-Match")
            if offered is not None:
                return offered.strip()=="*" or digest in re.findall(r'(?:W/)?"([^"]*)"',offered)
            since=self.headers.get("If-Modified-Since")
            if since is None:return False
            try:offered_at=parsedate_to_datetime(since)
            except (TypeError,ValueError):return False
            if offered_at.tzinfo is None:offered_at=offered_at.replace(tzinfo=dt.timezone.utc)
            return modified<=offered_at
        def document_root(self,path):
            """One file of the built shell; a sub-resource is revalidatable.

            `dist/` is what a deploy ships: no session, cookie or workspace can
            change a byte in it, so a sub-resource may be reused for ten minutes
            and is then revalidated. The tag is a digest of the bytes, so a file
            that changed always has a tag that changed, whatever its size and
            timestamp say.

            An HTML document is answered exactly as it has always been: no
            validator, `no-store`, never a 304. That policy is a gate —
            `npm run check:go-live` requires the entry document to answer
            `no-store` — and it is not this method's to change.
            """
            file=(ROOT/"dist"/unquote(path).lstrip("/")).resolve()
            if path=="/":file=ROOT/"dist/index.html"
            if path=="/classic.html" and not file.exists():
                return self.redirect("/")
            if not file.is_relative_to((ROOT/"dist").resolve()) or not file.is_file():raise DomainError("Not found",404)
            mime={".html":"text/html; charset=utf-8",".mjs":"text/javascript; charset=utf-8",".js":"text/javascript; charset=utf-8",".css":"text/css; charset=utf-8",".json":"application/json",".webmanifest":"application/manifest+json; charset=utf-8",".md":"text/markdown; charset=utf-8",".svg":"image/svg+xml",".webp":"image/webp",".png":"image/png"}
            payload=file.read_bytes()
            content_type=mime.get(file.suffix,"application/octet-stream")
            # An HTML document is sent as the node has always sent it: the
            # default `no-store` of every other answer, and no validator.
            if content_type.startswith("text/html"):return self.send(200,payload,content_type)
            # Only public, immutable-for-this-response shell bytes. Never
            # compress cookies, session-dependent JSON, HTML or private files.
            variants={}
            if 1024 <= len(payload) <= 2*1024*1024 and file.suffix in (".js",".mjs",".css",".json",".svg"):
                variants["Vary"]="Accept-Encoding"
                if accepts_gzip(self.headers.get_all("Accept-Encoding")):
                    encoded=gzip.compress(payload,compresslevel=4,mtime=0)
                    if len(encoded)<len(payload):
                        payload=encoded
                        variants["Content-Encoding"]="gzip"
            digest=hashlib.sha256(payload).hexdigest()
            modified=dt.datetime.fromtimestamp(int(file.stat().st_mtime),dt.timezone.utc)
            headers={**variants,"Cache-Control":"public, max-age=600, must-revalidate",
                     "ETag":'"%s"' % digest,"Last-Modified":format_datetime(modified,usegmt=True)}
            if self.is_current(digest,modified):return self.send_not_modified(headers)
            return self.send(200,payload,content_type,headers)
        def route(self):
            if self.headers.get("Host") not in trusted_hosts:
                raise DomainError("Invalid host",403)
            path=urlparse(self.path).path
            query=parse_qs(urlparse(self.path).query, keep_blank_values=True)
            # A node without the identity layer has one user: every audit row
            # this request writes names that user, never a member the node
            # never made.
            if registry is None:
                audit_policy.set_actor("local")
            if path=="/healthz":
                # The two links the operator published, so a client that has no
                # session yet can still show them when a request fails.
                return self.send(200,{"status":"ok","author":"HugoXK","schema":SCHEMA_VERSION,
                                      "support":support_url or None,"statusPage":status_url or None})
            if path=="/readyz":
                status,body=readiness.probe()
                return self.send(status,body)
            if path.startswith("/api/") and not readiness.is_ready:
                status,body=readiness.probe()
                body["error"]="workspace is still starting"
                return self.send(503,body)
            if path.startswith("/api/"):
                # Every API path inherits the node-wide per-address budget, so
                # a new route cannot arrive without one.
                limits.spend("ip","all",self.client_ip())
            if path.startswith("/api/auth/github/"):
                if registry is None:raise DomainError("Not found",404)
                return self.github_route(path,query)
            if path=="/api/admin" or path.startswith("/api/admin/"):
                # A node without an admin token source does not have these routes at all.
                if not admin_auth.enabled:raise DomainError("Not found",404)
                return self.admin_route(path,query)
            if path.startswith("/api/sync/") and self.sync_peer_route(path,query) is not False:
                return None
            if registry is not None:
                if self.identity_route(path,query) is not False:
                    return None
                if path=="/api/reports":
                    return self.report_route()
            if path=="/api/session" and self.command=="GET":
                if self.headers.get("Sec-Fetch-Site")=="cross-site":raise DomainError("Forbidden",403)
                return self.send(200,{"token":token,"mode":"local-single-user",
                                      "deployment":"cloud" if cloud else "self-hosted",
                                      "localModel":local_model.status(),
                                      "support":support_url or None,"statusPage":status_url or None,
                                      "uploadMaxBytes":PRODUCT_MAX_BYTES})
            if path.startswith("/api/"):
                from next_session import binding_matches
                if registry is None:
                    if not secrets.compare_digest(self.headers.get("Authorization",""),"Bearer "+token):
                        raise DomainError("Unauthorized",401)
                    if not binding_matches(self.headers,None):
                        return self.send(409,{"error":"Session changed. Reload.","code":"session_binding_changed"})
                    active=workspace
                    principal=None
                else:
                    principal=self.authenticate()
                    self.require(principal,"viewer" if self.command=="GET" else "editor")
                    if not binding_matches(self.headers,principal):
                        return self.send(409,{"error":"Session changed. Reload.","code":"session_binding_changed"})
                    active=registry.open(principal["workspace"]["id"])
                # The address dimension of this request's own class. The
                # workspace dimension was charged by `authenticate`, once the
                # node knew which workspace the caller is.
                limits.spend("ip",self.budget_class(),self.client_ip())
                if path=="/api/uploads" or path.startswith("/api/uploads/") or path=="/api/import/artefacts":
                    return self.upload_route(path,query,active,principal)
                body=self.read_body()
                if path=="/api/tools" and self.command=="GET":
                    # Capability discovery: the contract, the providers that exist
                    # and what this traveller has enabled. No tool is callable here.
                    scope=("local","local") if registry is None else (principal["workspace"]["id"],principal["member"]["id"])
                    return self.send(200,tools.describe(*scope))
                if path in ("/api/tools/enable","/api/tools/revoke") and self.command=="POST":
                    # Consent is the owner's decision: it decides what may leave.
                    if registry is not None:self.require(principal,"owner")
                    provider=body.get("provider")
                    if not isinstance(provider,str) or not provider.strip():
                        raise DomainError("A provider id is required")
                    provider=provider.strip()
                    scope=("local","local") if registry is None else (principal["workspace"]["id"],principal["member"]["id"])
                    try:
                        if path.endswith("/enable"):
                            record=tools.enable(scope[0],scope[1],provider,body.get("tools"))
                            action="tools.enable"
                        else:
                            record={"revoked":tools.revoke(scope[0],scope[1],provider)}
                            action="tools.revoke"
                    except ToolError as error:
                        return self.send(400 if error.code=="invalid_input" else 409,
                                         {"error":str(error),"code":error.code})
                    if registry is not None:
                        registry.note(scope[0],scope[1],action,dict(record,provider=provider))
                    return self.send(200,dict(record,provider=provider))
                if path=="/api/sentinel" or path.startswith("/api/sentinel/"):
                    if registry is not None: require_role(principal,"owner")
                    scope=("local","local") if registry is None else (principal["workspace"]["id"],principal["member"]["id"])
                    return self.sentinel_route(path,query,body,active,scope)
                if path=="/api/sync/status" and self.command=="GET":
                    return self.send(200,active.sync_status())
                if path=="/api/sync/changes" and self.command=="GET":
                    return self.send(200,active.sync_bundle(query.get("since",["0"])[0]))
                if path=="/api/sync/merge" and self.command=="POST":
                    return self.send(200,active.merge_sync(body.get("bundle",body)))
                if path=="/api/sync/peers":
                    if self.command=="GET":
                        return self.send(200,{"peers":active.sync_peers()})
                    if registry is not None:self.require(principal,"owner")
                    return self.send(200,active.sync_create_peer(body.get("label")))
                if path.startswith("/api/sync/peers/"):
                    parts=[part for part in path.strip("/").split("/") if part]
                    if len(parts)==5 and parts[3] and parts[4]=="revoke" and self.command=="POST":
                        if registry is not None:self.require(principal,"owner")
                        return self.send(200,active.sync_revoke_peer(parts[3]))
                    raise DomainError("Not found",404)
                if path.startswith("/api/sync/conflicts/"):
                    parts=[part for part in path.strip("/").split("/") if part]
                    if len(parts)==4 and self.command=="POST":
                        return self.send(200,active.resolve_sync_conflict(parts[3],body.get("action")))
                    raise DomainError("Not found",404)
                if path=="/api/circle/status" and self.command=="GET":
                    return self.send(200,active.circle_status())
                if path=="/api/circle/identity":
                    if self.command=="GET":return self.send(200,active.circle_status()["identity"])
                    return self.send(200,active.circle_identity(body))
                if path=="/api/circle/passport" and self.command=="GET":
                    return self.send(200,active.circle_passport())
                if path=="/api/circle/passport/publish" and self.command=="POST":
                    return self.send(200,active.circle_publish(body.get("snapshot")))
                if path=="/api/circle/passport/revoke" and self.command=="POST":
                    return self.send(200,active.circle_revoke_passport())
                if path=="/api/circle/passport/rotate" and self.command=="POST":
                    return self.send(200,active.circle_rotate_key())
                if path=="/api/circle/passports":
                    if self.command=="GET":return self.send(200,active.circle_passports())
                    if self.command=="POST":
                        return self.send(200,active.circle_import_passport(body.get("document",body),body.get("confirmPin")))
                    raise DomainError("Not found",404)
                if path=="/api/circle/passports/import" and self.command=="POST":
                    return self.send(200,active.circle_import_passport(body.get("document",body),body.get("confirmPin")))
                if path=="/api/circle/passports/delist" and self.command=="POST":
                    return self.send(200,active.circle_delist_passport(body.get("peerId")))
                if path=="/api/circle/follows":
                    if self.command!="GET":raise DomainError("Not found",404)
                    return self.send(200,active.circle_follows())
                if path=="/api/circle/follows/request" and self.command=="POST":
                    return self.send(200,active.circle_follow_request(body.get("peerId")))
                if path=="/api/circle/follows/import" and self.command=="POST":
                    return self.send(200,active.circle_follow_import(body.get("document",body)))
                if path.startswith("/api/circle/follows/"):
                    parts=[part for part in path.strip("/").split("/") if part]
                    if len(parts)==5 and self.command=="POST" and parts[4]=="accept":
                        return self.send(200,active.circle_follow_accept(parts[3]))
                    if len(parts)==5 and self.command=="POST" and parts[4]=="revoke":
                        return self.send(200,active.circle_follow_revoke(parts[3],body.get("direction")))
                    raise DomainError("Not found",404)
                if path=="/api/circle/blocks":
                    if self.command=="GET":return self.send(200,active.circle_blocks())
                    return self.send(200,active.circle_block(body))
                if path.startswith("/api/circle/blocks/"):
                    parts=[part for part in path.strip("/").split("/") if part]
                    if len(parts)==5 and parts[4]=="unblock" and self.command=="POST":
                        return self.send(200,active.circle_unblock(parts[3]))
                    raise DomainError("Not found",404)
                if path=="/api/circle/reports":
                    if self.command=="GET":
                        if registry is not None:self.require(principal,"owner")
                        return self.send(200,active.circle_moderation())
                    return self.send(200,active.circle_report(body))
                if path=="/api/circle/moderation":
                    if self.command!="GET":raise DomainError("Not found",404)
                    if registry is not None:self.require(principal,"owner")
                    return self.send(200,active.circle_moderation())
                if path.startswith("/api/circle/moderation/"):
                    parts=[part for part in path.strip("/").split("/") if part]
                    if len(parts)==4 and self.command=="POST":
                        if registry is not None:self.require(principal,"owner")
                        return self.send(200,active.circle_resolve_report(parts[3],body.get("action")))
                    raise DomainError("Not found",404)
                if path=="/api/circle/trips":
                    if self.command=="GET":return self.send(200,active.circle_trips())
                    return self.send(200,active.circle_save_trip(body))
                if path.startswith("/api/circle/trips/"):
                    parts=[part for part in path.strip("/").split("/") if part]
                    if len(parts)==5 and parts[4]=="delete" and self.command=="POST":
                        return self.send(200,active.circle_delete_trip(parts[3]))
                    raise DomainError("Not found",404)
                if path=="/api/circle/shares":
                    if self.command=="GET":return self.send(200,active.circle_shares())
                    return self.send(200,active.circle_share(body.get("flightIds")))
                if path=="/api/circle/shares/import" and self.command=="POST":
                    return self.send(200,active.circle_import_share(body.get("document",body)))
                if path.startswith("/api/circle/shares/"):
                    parts=[part for part in path.strip("/").split("/") if part]
                    if len(parts)==5 and parts[4]=="revoke" and self.command=="POST":
                        return self.send(200,active.circle_revoke_share(parts[3]))
                    raise DomainError("Not found",404)
                if path=="/api/circle/twins" and self.command=="GET":
                    return self.send(200,active.circle_twins())
                if path=="/api/billing/status" and self.command=="GET":
                    payload=active.billing_status()
                    if registry is not None and principal["role"]!="owner":
                        payload["key"]={"configured":None,"fingerprint":None,"updated":None,
                                        "storage":"restricted"}
                    return self.send(200,payload)
                if path=="/api/billing/plans" and self.command=="GET":
                    snapshot=active.billing_status()
                    return self.send(200,{"plans":snapshot["plans"],
                                          "plan":snapshot["plan"],
                                          "deployment":snapshot["deployment"],
                                          "provider":snapshot["provider"],
                                          "charged":False})
                if path=="/api/billing/subscription":
                    if self.command=="GET":
                        return self.send(200,active.billing_subscription())
                    if registry is not None:self.require(principal,"owner")
                    return self.send(200,active.billing_set_plan(body.get("plan")))
                if path=="/api/billing/subscription/cancel" and self.command=="POST":
                    if registry is not None:self.require(principal,"owner")
                    return self.send(200,active.billing_cancel_subscription())
                if path=="/api/agent/history/delete" and self.command=="POST":
                    # The event history is the owner's to remove: a session with a lesser role keeps it.
                    if registry is not None:self.require(principal,"owner")
                    # A hosted node also records who asked, in the registry's own audit log.
                    note=(None if registry is None else lambda event,detail:
                          registry.note(principal["workspace"]["id"],principal["member"]["id"],event,detail,
                                        target=("history",None)))
                    return self.send(200,active.delete_agent_history(body.get("runId"),note=note))
                if path=="/api/billing/provider/events" and self.command=="POST":
                    raise BillingError("No payment provider is connected",409,
                                       "payment_provider_unavailable")
                if path=="/api/billing/budget":
                    if registry is not None and self.command=="POST":
                        self.require(principal,"owner")
                    if self.command=="GET":
                        return self.send(200,active.billing_budget())
                    return self.send(200,active.billing_set_budget(body.get("researchBriefsPerMonth")))
                if path in ("/api/billing/invoices","/api/billing/statements"):
                    if self.command=="GET":
                        return self.send(200,active.billing_statements())
                    if registry is not None:self.require(principal,"editor")
                    return self.send(200,active.billing_issue_statement(body.get("month")))
                if path.startswith("/api/billing/invoices/") or path.startswith("/api/billing/statements/"):
                    parts=[part for part in path.strip("/").split("/") if part]
                    if len(parts)==4 and self.command=="GET":
                        return self.send(200,active.billing_statement(parts[3]))
                    if len(parts)==5 and parts[4]=="reconcile" and self.command=="GET":
                        return self.send(200,active.billing_reconcile(parts[3]))
                    raise DomainError("Not found",404)
                if path=="/api/billing/key":
                    if registry is not None:self.require(principal,"owner")
                    if self.command=="GET":
                        return self.send(200,active.billing_key_status())
                    return self.send(200,active.billing_set_key(body.get("key")))
                if path=="/api/billing/key/revoke" and self.command=="POST":
                    if registry is not None:self.require(principal,"owner")
                    return self.send(200,active.billing_revoke_key())
                if path=="/api/next/session-check" and self.command=="GET":
                    return self.send(200,{"bindingVersion":1,"datedAlerts":bool(os.getenv("AERION_FLIGHT_INDEX"))})
                if path=="/api/state":
                    return self.send(200,active.state() if self.command=="GET" else active.save(body.get("state"),body.get("revision")))
                if path=="/api/restore" and self.command=="POST":
                    return self.send(200,active.restore_backup(body.get("archive",{}),body.get("revision")))
                if path=="/api/previous" and self.command=="GET":
                    with active.lock:
                        row=active.db.execute("SELECT body FROM snapshots ORDER BY id DESC LIMIT 1").fetchone()
                        if row is None:raise DomainError("No previous snapshot",404)
                        return self.send(200,{"state":json.loads(active._snapshot_body(row[0]))})
                if path=="/api/backup" and self.command=="GET":return self.send(200,active.backup())
                if path=="/api/coverage" and self.command=="GET":return self.send(200,build_coverage())
                if path=="/api/plan" and self.command=="POST":
                    if not observations_available():raise DomainError("Observation pack not built",404)
                    goal=body.get("goal")
                    archive = active.state()["state"]
                    memory = archive.get("memory", [])
                    flown = set()
                    for flight in archive.get("flights", []):
                        if not is_confirmed(flight):
                            continue
                        # Mirror experiencedCarrier in src/domain/semantics.mjs.
                        carrier = flight.get("operatingCarrier") or flight.get("marketingCarrier")
                        if carrier and re.fullmatch(r"[A-Z0-9]{2,3}", carrier.upper()):
                            flown.add(carrier.upper())
                    # ADR-0026: no HTTP route calls a tool that can egress. The
                    # local planner never invokes a provider; offers stay empty
                    # until a node-side offer gateway is configured by decision.
                    offers_status="not_configured" if not tools.providers() else "not_enabled"
                    offers={"status":offers_status,"offers":[],"items":[]}
                    try:
                        plan=plan_goal(goal,memory=memory,flown_carriers=sorted(flown),offers=offers)
                    except PlanError as error:
                        raise DomainError(error.message,400) from error
                    plan["offers"]["reason"]=("no offer provider configured on this node; local-data-only results"
                                              if offers_status=="not_configured" else
                                              "offer invocation is not exposed over HTTP; use the node-side offer gateway")
                    return self.send(200,plan)
                if path=="/api/profile" and self.command=="GET":return self.send(200,active.profile_state())
                if path=="/api/profile/snapshot" and self.command=="GET":return self.send(200,active.profile_snapshot())
                if path=="/api/profile/publish" and self.command=="POST":return self.send(200,active.publish_profile(body.get("snapshot")))
                if path=="/api/observations/months" and self.command=="GET":
                    if not observations_available():raise DomainError("Observation pack not built",404)
                    return self.send(200,build_observations_months())
                if path=="/api/observations/coverage" and self.command=="GET":
                    if not observations_available():raise DomainError("Observation pack not built",404)
                    pick=lambda name: query.get(name,[""])[0]
                    return self.send(200,build_observation_coverage(
                        carrier=pick("carrier"), origin=pick("origin"),
                        destination=pick("destination"), variant=pick("variant"),
                        service_class=pick("class"), passenger=pick("passenger")))
                if path=="/api/observations/metrics" and self.command=="GET":
                    if not observations_available():raise DomainError("Observation pack not built",404)
                    pick=lambda name: query.get(name,[""])[0]
                    return self.send(200,build_observation_metrics(
                        pick("month"), carrier=pick("carrier"), origin=pick("origin"),
                        destination=pick("destination"), variant=pick("variant"),
                        service_class=pick("class"), passenger=pick("passenger"),
                        group_by=pick("groupBy") or "carrier", limit=pick("limit") or 10))
                if path=="/api/observations" and self.command=="GET":
                    if not observations_available():raise DomainError("Observation pack not built",404)
                    pick=lambda name: query.get(name,[""])[0]
                    return self.send(200,build_observations(
                        pick("month"), carrier=pick("carrier"), origin=pick("origin"),
                        destination=pick("destination"), variant=pick("variant"),
                        service_class=pick("class"), limit=pick("limit") or 200,
                        passenger=pick("passenger")))
                if path=="/api/entities" and self.command=="GET":
                    if not (ROOT/"data/entities/index.json").is_file():raise DomainError("Entity pack not built",404)
                    return self.send(200,build_entities_summary())
                if path=="/api/identity" and self.command=="GET":
                    if not (ROOT/"data/entities/index.json").is_file():raise DomainError("Entity pack not built",404)
                    return self.send(200,build_identity_resolution(
                        query.get("kind",[""])[0], query.get("code",[""])[0]))
                if path=="/api/domain" and self.command=="GET":
                    if not observations_available():raise DomainError("Observation pack not built",404)
                    pick=lambda name: query.get(name,[""])[0]
                    return self.send(200,build_domain(
                        pick("kind"), pick("code"), month=pick("month"),
                        passenger=pick("passenger")))
                if path=="/api/intelligence/aircraft" and self.command=="GET":
                    if not observations_available():raise DomainError("Observation pack not built",404)
                    pick=lambda name: query.get(name,[""])[0]
                    return self.send(200,build_aircraft_intelligence(
                        pick("code"), month=pick("month")))
                if path=="/api/intelligence/airline" and self.command=="GET":
                    if not observations_available():raise DomainError("Observation pack not built",404)
                    pick=lambda name: query.get(name,[""])[0]
                    return self.send(200,build_airline_intelligence(
                        pick("code"), month=pick("month")))
                if path=="/api/intelligence/airport" and self.command=="GET":
                    if not observations_available():raise DomainError("Observation pack not built",404)
                    pick=lambda name: query.get(name,[""])[0]
                    return self.send(200,build_airport_intelligence(
                        pick("code"), month=pick("month")))
                if path=="/api/intelligence/atlas" and self.command=="GET":
                    if not observations_available():raise DomainError("Observation pack not built",404)
                    pick=lambda name: query.get(name,[""])[0]
                    return self.send(200,build_observed_atlas(
                        month=pick("month"), limit=pick("limit") or 40))
                if path=="/api/temporal" and self.command=="GET":
                    if not observations_available():raise DomainError("Observation pack not built",404)
                    pick=lambda name: query.get(name,[""])[0]
                    return self.send(200,build_temporal_verdicts(
                        month=pick("month"), as_of=pick("as_of")))
                if path=="/api/research":
                    return self.send(200,active.list_research() if self.command=="GET" else active.enqueue(body))
                if path in ("/api/flights/lookup","/api/flights/review","/api/flights/search") and self.command=="POST":
                    try:
                        if path=="/api/flights/search":
                            return self.send(200,flight_facts.route_search(body,AIRPORTS))
                        if path=="/api/flights/review":
                            return self.send(200,flight_facts.review_page(active.state(),body,AIRPORTS,active.flight_reviews))
                        if isinstance(body,dict) and set(body)=={"id"} and isinstance(body["id"],str):
                            saved=next((leg for leg in active.state()["state"]["flights"]
                                        if leg["id"]==body["id"]),None)
                            if not saved:return self.send(404,{"error":"Flight not found"})
                            return self.send(200,flight_facts.review(saved,AIRPORTS,interactive=True))
                        return self.send(200,flight_facts.lookup(body,AIRPORTS,alternatives=True))
                    except (KeyError,TypeError,ValueError):
                        return self.send(400,{"error":"Invalid flight lookup"})
                    except (sqlite3.Error,OSError):
                        return self.send(503,{"error":"Flight reference data unavailable"})
                if path=="/api/capture/preview" and self.command=="POST":
                    try:
                        return self.send(200, ticket_text(body))
                    except (ValueError, LookupError, TypeError, RecursionError, AssertionError):
                        return self.send(400, {"error":"Unreadable document","code":"invalid_document"})
                if path=="/api/capture/extract" and self.command=="POST":
                    try:
                        return self.send(200,extract_capture(local_model,body,airports=AIRPORTS,review=True,
                                                             key=active.billing.model_key()))
                    except LocalModelError as error:
                        return self.send(400 if error.code in ("invalid_document","pdf_pages","pdf_failed") else 503,
                                         {"error":"Recognition unavailable","code":error.code})
                if path=="/api/research/draft":
                    if self.command!="POST":raise DomainError("Not found",404)
                    return self.send(200,active.draft(body,local_model))
                if path.startswith("/api/research/"):
                    parts=path.strip("/").split("/")
                    rid=parts[2]
                    if len(parts)==4 and parts[3]=="events":
                        if self.command!="GET":raise DomainError("Not found",404)
                        limit=query.get("limit",["50"])[0]
                        return self.send(200,{"researchId":rid,"events":active.events(rid,limit)})
                    if len(parts)!=3:raise DomainError("Not found",404)
                    return self.send(200,active.get(rid) if self.command=="GET" else active.action(rid,body))
                raise DomainError("Not found",404)
            if path=="/profile.json" and self.command=="GET":
                if registry is None:
                    return self.send(200,workspace.profile_snapshot())
                rows=registry.live_workspaces()
                ident=query.get("workspace",[""])[0]
                if ident:
                    if ident not in {row["id"] for row in rows}:raise DomainError("Workspace not found",404)
                elif len(rows)==1:
                    ident=rows[0]["id"]
                else:
                    raise DomainError("Specify ?workspace=<id> for this multi-workspace node",404)
                return self.send(200,registry.open(ident).profile_snapshot())
            if path=="/passport.json" and self.command=="GET":
                if registry is None:
                    return self.send(200,workspace.circle_passport())
                rows=registry.live_workspaces()
                ident=query.get("workspace",[""])[0]
                if ident:
                    if ident not in {row["id"] for row in rows}:raise DomainError("Workspace not found",404)
                elif len(rows)==1:
                    ident=rows[0]["id"]
                else:
                    raise DomainError("Specify ?workspace=<id> for this multi-workspace node",404)
                return self.send(200,registry.open(ident).circle_passport())
            if self.command not in ("GET","HEAD"):raise DomainError("Not found",404)
            return self.document_root(path)
        def do_GET(self):
            self.begin()
            try:
                self.dispatch()
            finally:
                self.settle()
                # This thread may serve another request next: the actor of this
                # request never leaks into it.
                audit_policy.clear()
        def do_HEAD(self):
            # The shell's files answer a HEAD exactly as they answer a GET, minus
            # the body. Every other path keeps the refusal it has always had, so
            # a HEAD never reaches a route and can never write anything.
            if self.headers.get("Host") not in trusted_hosts or not self.document_root_path(
                    urlparse(getattr(self,"path","") or "").path):
                return self.not_allowed()
            self.begin()
            try:
                self.head_only=True
                self.dispatch()
            finally:
                self.settle()
                audit_policy.clear()
        def dispatch(self):
            try:self.route()
            except TenancyError as e:
                log("request.error", status=e.status, method=self.command, route=self.label, requestId=self.request_id)
                body={"error":str(e),**e.details}
                if e.status==401:body["code"]="auth_required"
                self.send(e.status,body)
            except DomainError as e:
                log("request.error", status=e.status, method=self.command, route=self.label, requestId=self.request_id)
                self.send(e.status,{"error":str(e),**e.details})
            except SentinelError as e:
                log("request.error", status=e.status, method=self.command, code=e.code, route=self.label, requestId=self.request_id)
                self.send(e.status,{"error":str(e),"code":e.code})
            except SyncError as e:
                log("request.error", status=e.status, method=self.command, route=self.label, requestId=self.request_id)
                self.send(e.status,{"error":str(e)})
            except CircleError as e:
                log("request.error", status=e.status, method=self.command, route=self.label, requestId=self.request_id)
                payload={"error":str(e),**e.details}
                if e.code:payload["code"]=e.code
                self.send(e.status,payload)
            except ArtefactError as e:
                log("request.error", status=e.status, method=self.command, route=self.label, requestId=self.request_id)
                self.send(e.status,{"error":str(e),"code":e.code})
            except BillingError as e:
                log("request.error", status=e.status, method=self.command, code=e.code, route=self.label, requestId=self.request_id)
                self.send(e.status,{"error":str(e),"code":e.code})
            except RateLimitError as e:
                # #383: a spent budget says what was limited and when to try
                # again, and nothing else — no path, no token, no address.
                log("request.error", status=e.status, method=self.command, code=e.code, route=self.label, requestId=self.request_id)
                self.send(e.status,e.body(),headers=e.headers())
            except ReportError as e:
                log("request.error", status=e.status, method=self.command, code=e.code, route=self.label, requestId=self.request_id)
                retry=getattr(e,"retry_after",None)
                self.send(e.status,{"error":str(e),"code":e.code},
                          headers={"Retry-After":str(retry)} if retry else None)
            except Exception:
                log("request.error", status=500, method=self.command, route=self.label, requestId=self.request_id)
                self.send(500,{"error":"Workspace operation failed"})
        do_POST=do_GET
        def __getattr__(self,name):
            # Every other method is refused the same way, with the same id and
            # the same log line, so "every response carries a request id" holds
            # for the node's whole HTTP surface and not only for its routes.
            if name.startswith("do_"):
                return self.not_allowed
            raise AttributeError(name)
        def not_allowed(self):
            self.begin()
            log("request.error", status=405, method=self.command, route=self.label, requestId=self.request_id)
            try:
                self.send(405,{"error":"Method not allowed"},headers={"Allow":"GET, POST"})
            finally:
                self.settle()
    server=ThreadingHTTPServer((host,port),Handler)
    if on_listening is not None:
        on_listening(server)
    threads=[]
    def harvest_loop():
        # One interval at a time into the bounded ring. A failure here is a log
        # line and nothing else: the node keeps serving and the live counters
        # keep counting. The last interval is flushed on the way out, so a
        # graceful stop loses nothing that was already answered.
        while not stop.wait(history.interval):
            try:
                history.append(metrics.harvest())
            except Exception:
                log("metrics.history",status="failed")
        try:
            history.append(metrics.harvest())
        except Exception:
            log("metrics.history",status="failed")
    harvester=threading.Thread(target=harvest_loop,daemon=True)
    threads.append(harvester)
    harvester.start()
    def boot():
        try:
            workspace.migrate()
        except Exception as error:
            failure["exit"]=1
            log("boot.failed", code=type(error).__name__)
            stop.set()
            server.shutdown()
            return
        failure["exit"]=0
        log("boot.ready", schema=SCHEMA_VERSION, migrations=workspace.migrations_applied,
            port=port, host=host)
        thread=threading.Thread(target=worker,daemon=True)
        threads.append(thread)
        thread.start()
    migration_thread=threading.Thread(target=boot,daemon=True)
    migration_thread.start()
    log("boot.listening", port=port, host=host)
    if admin_auth.enabled:
        # The line says that the operator routes are on and from which source;
        # it never says a token value.
        log("boot.admin", status="enabled", source=admin_auth.source)
    try:server.serve_forever()
    finally:
        stop.set()
        server.server_close()
        migration_thread.join(timeout=5)
        for thread in threads: thread.join(timeout=5)
        if registry is not None:registry.close_all()
        try:workspace.close()
        except Exception:pass
        log("boot.stopped", status=failure["exit"])
    return failure["exit"]

if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("--db",default=str(ROOT/".aerion/workspace.db"))
    parser.add_argument("--port",type=int,default=4174)
    parser.add_argument("--host",default="127.0.0.1")
    parser.add_argument("--allow-host",action="append",default=[],
                        help="extra Host header value accepted by the local API")
    parser.add_argument("--tenancy",action="store_true",
                        help="enable local identity, workspace sessions and roles")
    parser.add_argument("--cloud",action="store_true",
                        help="enforce cloud subscription plans and monthly research quotas")
    args=parser.parse_args()
    import sys
    enabled=args.tenancy or os.environ.get("AERION_TENANCY","").lower() in ("1","true","on")
    override=os.environ.get("AERION_CLOUD")
    cloud=(override.lower() in ("1","true","on","yes") if override is not None
           else (args.cloud or enabled))
    sys.exit(serve(args.db,args.port,args.host,args.allow_host,tenancy=enabled,cloud=cloud))
