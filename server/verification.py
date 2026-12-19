"""Flight verification: which flight, who operated it, which aircraft, and what
the sources disagree about.

Author: HugoXK. Python standard library only.

The engine turns what a traveller stated about a leg into questions for the
aviation tool registry (#67) and the registry's answers into a report. It
never writes a leg, never states that the traveller was on a flight and never
guesses: a dimension is `verified` only when a source states it and nothing
contradicts it, `conflict` when two statements disagree, and `unknown`
otherwise.

Five rules shape the module:

1. Nothing leaves the machine here. The engine only calls `registry.call`, so
   consent, budgets, the allow-list, the cache and the evidence record stay the
   registry's. With no provider configured the engine makes no call at all.
2. Every conclusion cites the artefact the registry kept for the answer. A
   conclusion without evidence is not a conclusion: `validate_report` refuses
   such a report and the engine answers `rejected` instead.
3. The engine proposes only what the ledger's own change-set rules write for
   an agent author (`src/changes.mjs`, `decides`): a field the leg leaves
   blank. A field the traveller stated is never overwritten — it becomes a
   conflict for the traveller to decide.
4. The traveller's own facts are not the engine's. It never concludes
   `traveller_flew`, and it never proposes `status`, `experience`,
   `occurrence`, `date`, `from` or `to`.
5. Identity comes before facts. While the engine does not know which flight a
   leg is about, every dimension stays unknown: a fact about another flight is
   not a fact about this leg.

The six dimensions are separate on purpose (issue #69): a flight can exist
without having operated, a flight can have operated without the traveller
having been on it, and an operating carrier, a registration and an actual type
are three different questions with three different sources.
"""

import datetime as dt
import hashlib
import json

import schema_runtime
from aviation_tools import NOT_CONFIGURED, ToolError

REPORT_VERSION = 1

DIMENSIONS = ("flight_exists", "flight_operated", "traveller_flew", "operating_carrier", "registration", "actual_type")

VERIFIED = "verified"
CONFLICT = "conflict"
UNKNOWN = "unknown"
STATES = (VERIFIED, CONFLICT, UNKNOWN)

COMPLETE = "complete"
PARTIAL = "partial"
UNRESOLVED = "unresolved"
ABSTAINED = "abstained"
REJECTED = "rejected"
OUTCOMES = (COMPLETE, PARTIAL, UNRESOLVED, ABSTAINED, REJECTED)

# The ledger field a dimension can fill, and the identity fields a resolved
# candidate can fill.
LEDGER_FIELD = {"operating_carrier": "operatingCarrier", "registration": "registration", "actual_type": "aircraftActual"}
IDENTITY_FIELDS = ("flightNumber", "marketingCarrier")

# What the engine may propose. Everything else is the traveller's own fact or
# the ledger's own bookkeeping.
PROPOSABLE = ("flightNumber", "marketingCarrier", "operatingCarrier", "aircraftActual", "registration")
NEVER_PROPOSED = ("id", "date", "from", "to", "status", "occurrence", "experience", "cabin", "seat", "note",
                  "revision", "createdAt", "updatedAt", "mergeLog", "source")

SEARCH_LIMIT = 50        # the contract's cap on candidates; a full page may hide more
MAX_CALLS = 6            # one verification never makes more calls than this
SEARCH_WINDOW_DAYS = 1   # how far around a stated date a search looks
MAX_WINDOW_DAYS = 366    # a vaguer hint than this is not searched at all

# How much each stated hint is worth when a candidate is ranked. A candidate
# that matches every stated hint scores exactly the stated weight.
HINT_WEIGHTS = {"flightNumber": 4.0, "date": 3.0, "origin": 3.0, "destination": 3.0,
                "marketingCarrier": 2.0, "operatingCarrier": 1.0}

# The measured operating point of the candidate resolver. `bench/verify_eval.py
# --sweep` reports precision and coverage for a grid of both constants and
# `--check` fails when the shipped pair is not the one the sweep selects.
#
# Weight 11 is a stated date, origin, destination and marketing carrier (or the
# same hints with an operator instead of the carrier and one more point). Below
# it, a flight the provider lists for the same day and route is not evidence
# that it is the traveller's; at margin 1 a tie between two frequencies of one
# carrier is not an identity. The sweep's grid, the per-point errors and the
# coverage each point costs are in `bench/verify_eval.py`.
AUTO_ACCEPT_WEIGHT = 11.0
AUTO_ACCEPT_MARGIN = 1.0

# Keys only a draft has. A draft is promoted by the traveller, never by the
# engine, so the engine files no change set for one.
DRAFT_KEYS = ("dateHint", "fromCandidates", "toCandidates", "carrierHints", "typeHints", "flightNumberHint",
              "operatingCarrierHints", "proposedStatus")

LIMITS = (
    "The engine never concludes that the traveller was on a flight; only the traveller or an artefact that names them can.",
    "A proposal writes only a field the leg leaves blank; a field the traveller stated becomes a conflict, never an overwrite.",
    "A marketing carrier is proposed only when the report also states who operated the flight; alone it would be an assumed experienced carrier.",
    "The contract carries no diverted-to airport, so a diversion is reported without saying where the flight landed.",
    "A registration is stated only when a source states it, and it is a private field in the archive.",
    "Who operated a flight, which aircraft and which airframe are asked only of a flight a source states as operated; a cancelled, scheduled or unknown flight answers none of them.",
    "Only the occurrence tool and a search candidate echo the flight they answer for; the codeshare, aircraft and registration tools are asked about the confirmed flight and their answers are read on that basis.",
    "A search sees only what a provider lists: when the provider lists another flight of the traveller's own airline on the same route and day and not the traveller's, the stated hints cannot tell the two apart and the engine names the flight it can see.",
    "The engine is in-process: no HTTP route calls it, because no route calls a tool (ADR-0026).",
)

_TRAVELLER_FLEW_BASIS = ("only the traveller or an artefact that names them can state this; the engine never does")


class VerificationError(Exception):
    """A refusal with a code. The engine turns it into a `rejected` report."""

    def __init__(self, code, message, details=None):
        super().__init__(message)
        self.code = code
        self.details = details or {}


# ---- small helpers ---------------------------------------------------------

def _canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _digest(value):
    return hashlib.sha256(_canonical(value).encode("utf-8")).hexdigest()


def _text(value, limit=200):
    if value is None or isinstance(value, (dict, list, tuple, set, bool)):
        return None
    text = str(value).strip()
    return text[:limit] if text else None


def _code(value, low, high):
    """A code the way the archive and the tool contract hold one, or nothing."""
    text = _text(value, 40)
    if text is None:
        return None
    text = text.upper()
    if len(text) < low or len(text) > high:
        return None
    return text if all(char.isascii() and (char.isalnum()) for char in text) else None


def _first(record, *names):
    for name in names:
        value = record.get(name)
        if isinstance(value, str) and value.strip():
            return value.strip()
        if isinstance(value, (list, tuple)) and value:
            for item in value:
                if isinstance(item, str) and item.strip():
                    return item.strip()
    return None


def _iso_date(value):
    text = _text(value, 20)
    if text is None:
        return None
    try:
        return dt.date.fromisoformat(text).isoformat()
    except ValueError:
        return None


def _date_window(hint):
    """A month or a year as an inclusive window, or nothing."""
    text = _text(hint, 20)
    if text is None:
        return None
    try:
        if len(text) == 7:
            first = dt.date.fromisoformat(text + "-01")
            last = dt.date(first.year, first.month, 1)
            last = dt.date(first.year + (first.month == 12), (first.month % 12) + 1, 1) - dt.timedelta(days=1)
            return first.isoformat(), last.isoformat()
        if len(text) == 4 and text.isdigit():
            return "%s-01-01" % text, "%s-12-31" % text
    except ValueError:
        return None
    return None


def _substantive(occurrence):
    """Does a record say anything about the flight beyond echoing the request?"""
    if not isinstance(occurrence, dict):
        return False
    if (_text(occurrence.get("status"), 20) or "unknown") != "unknown":
        return True
    return any(occurrence.get(name) for name in ("origin", "destination", "marketingCarrier", "operatingCarrier",
                                                 "scheduledDeparture", "scheduledArrival"))


def _same_code(left, right):
    return bool(left) and bool(right) and str(left).strip().upper() == str(right).strip().upper()


def _group_sources(sources):
    """Group source rows by the value they state, preserving first-seen order."""
    groups = []
    for source in sources:
        value = source.get("value")
        for group in groups:
            if _same_code(value, group[0].get("value")):
                group.append(source)
                break
        else:
            groups.append([source])
    return groups


def rank_source_groups(groups):
    """The adopted #140 rule for a source-versus-source conflict.

    Prefer the answer that states a basis; when both or neither answer states
    one, no ranking is proposed. A source states a basis only when its own
    answer carried one (recorded as ``basisStated``); the engine's provenance
    labels are not a stated basis. Returns ``(preferred_group, reason)``.
    """
    stated = [group for group in groups if any(source.get("basisStated") for source in group)]
    if len(stated) == 1:
        return stated[0], "only one answer states a basis"
    if len(stated) == len(groups):
        return None, "both answers state a basis, so no ranking is proposed"
    return None, "neither answer states a basis, so no ranking is proposed"


def _only_date_differs(stated, candidate):
    """Is this the flight the leg names, on another date?

    A candidate that states no fact, or that names another route, carrier or
    flight number, is not evidence that the flight exists on some other day.
    """
    if not _substantive(candidate):
        return False
    for field, low, high in (("flightNumber", 2, 10), ("origin", 3, 4), ("destination", 3, 4),
                             ("marketingCarrier", 2, 3), ("operatingCarrier", 2, 3)):
        if stated[field] and not _same_code(_code(candidate.get(field), low, high), stated[field]):
            return False
    return True


# ---- what the traveller stated --------------------------------------------

def stated_facts(record):
    """The leg or draft in the engine's own words. Raises for anything else."""
    if not isinstance(record, dict):
        raise VerificationError("invalid_input", "a leg or a draft is required")
    unusable = []

    def code(names, low, high, label):
        raw = _first(record, *names)
        if raw is None:
            return None
        value = _code(raw, low, high)
        if value is None:
            unusable.append({"field": label, "value": raw[:40], "reason": "not a %d-%d character code" % (low, high)})
        return value

    date = _iso_date(_first(record, "date"))
    window = None
    if date is None:
        # A draft states its date as a hint. A full date is a date; a month or
        # a year is a window the engine may search but never choose from.
        hint = _first(record, "dateHint")
        date = _iso_date(hint)
        if date is None:
            window = _date_window(hint)
            if hint is not None and window is None:
                unusable.append({"field": "dateHint", "value": hint[:40], "reason": "not a date, a month or a year"})
    status = _text(_first(record, "status", "proposedStatus"), 20)
    occurrence = _text(record.get("occurrence"), 20)
    if occurrence is None and status:
        occurrence = schema_runtime.facts_for(status).get("occurrence")
    return {
        "kind": "draft" if any(key in record for key in DRAFT_KEYS) else "leg",
        "id": _text(record.get("id"), 100),
        "date": date,
        "dateFrom": window[0] if window else None,
        "dateTo": window[1] if window else None,
        "dateExact": date is not None,
        "origin": code(("from", "fromCandidates"), 3, 4, "from"),
        "destination": code(("to", "toCandidates"), 3, 4, "to"),
        "marketingCarrier": code(("marketingCarrier", "carrierHints"), 2, 3, "marketingCarrier"),
        "operatingCarrier": code(("operatingCarrier", "operatingCarrierHints"), 2, 3, "operatingCarrier"),
        "flightNumber": code(("flightNumber", "flightNumberHint"), 2, 10, "flightNumber"),
        "aircraftPlanned": code(("aircraftPlanned", "typeHints"), 2, 4, "aircraftPlanned"),
        "aircraftActual": code(("aircraftActual",), 2, 4, "aircraftActual"),
        "registration": _text(record.get("registration"), 20),
        "status": status,
        "occurrence": occurrence,
        "unusable": unusable,
    }


def _stated_weight(stated):
    weight = 0.0
    if stated["flightNumber"]:
        weight += HINT_WEIGHTS["flightNumber"]
    if stated["date"] or stated["dateFrom"]:
        weight += HINT_WEIGHTS["date"]
    if stated["origin"]:
        weight += HINT_WEIGHTS["origin"]
    if stated["destination"]:
        weight += HINT_WEIGHTS["destination"]
    if stated["marketingCarrier"]:
        weight += HINT_WEIGHTS["marketingCarrier"]
    if stated["operatingCarrier"]:
        weight += HINT_WEIGHTS["operatingCarrier"]
    return weight


def _score_candidate(stated, candidate):
    """A candidate's score against the stated hints, and why."""
    score = 0.0
    eligible = True
    reasons = []

    def agree(weight, text):
        nonlocal score
        score += weight
        reasons.append(text)

    def disagree(text):
        nonlocal eligible
        eligible = False
        reasons.append(text)

    number = _code(candidate.get("flightNumber"), 2, 10)
    date = _iso_date(candidate.get("date"))
    origin = _code(candidate.get("origin"), 3, 4)
    destination = _code(candidate.get("destination"), 3, 4)
    marketing = _code(candidate.get("marketingCarrier"), 2, 3)
    operating = _code(candidate.get("operatingCarrier"), 2, 3)

    if not _substantive(candidate):
        disagree("the candidate states no fact about the flight beyond the request")
    if stated["flightNumber"]:
        if _same_code(number, stated["flightNumber"]):
            agree(HINT_WEIGHTS["flightNumber"], "flight number %s matches" % number)
        else:
            disagree("flight number %s is not the stated %s" % (number or "unknown", stated["flightNumber"]))
    if stated["date"]:
        if date == stated["date"]:
            agree(HINT_WEIGHTS["date"], "date %s matches" % date)
        else:
            disagree("date %s is not the stated %s" % (date or "unknown", stated["date"]))
    elif stated["dateFrom"]:
        if date and stated["dateFrom"] <= date <= stated["dateTo"]:
            agree(HINT_WEIGHTS["date"], "date %s falls inside the stated window" % date)
        else:
            disagree("date %s falls outside the stated window" % (date or "unknown"))
    if stated["origin"]:
        if _same_code(origin, stated["origin"]):
            agree(HINT_WEIGHTS["origin"], "origin %s matches" % origin)
        else:
            disagree("origin %s is not the stated %s" % (origin or "unknown", stated["origin"]))
    if stated["destination"]:
        if _same_code(destination, stated["destination"]):
            agree(HINT_WEIGHTS["destination"], "destination %s matches" % destination)
        else:
            disagree("destination %s is not the stated %s" % (destination or "unknown", stated["destination"]))
    if stated["marketingCarrier"]:
        if _same_code(marketing, stated["marketingCarrier"]):
            agree(HINT_WEIGHTS["marketingCarrier"], "marketing carrier %s matches" % marketing)
        else:
            disagree("marketing carrier %s is not the stated %s" % (marketing or "unknown", stated["marketingCarrier"]))
    if stated["operatingCarrier"]:
        # The traveller said who operated the flight. A candidate that carries
        # that carrier as its marketing carrier and another as its operator
        # contradicts the statement; it does not half-match it.
        if _same_code(operating, stated["operatingCarrier"]):
            agree(HINT_WEIGHTS["operatingCarrier"], "operating carrier %s matches" % operating)
        else:
            disagree("the candidate states operating carrier %s, not the stated %s" % (
                operating or "unknown", stated["operatingCarrier"]))
    return score, eligible, reasons


def rank_candidates(stated, candidates):
    """Rank what a search returned. Every row carries the reason for its rank."""
    stated_weight = _stated_weight(stated)
    rows = []
    seen = set()
    duplicates = 0
    for candidate in candidates or []:
        if not isinstance(candidate, dict):
            continue
        key = (_code(candidate.get("flightNumber"), 2, 10), _iso_date(candidate.get("date")),
               _code(candidate.get("origin"), 3, 4), _code(candidate.get("destination"), 3, 4))
        if key in seen:
            duplicates += 1
            continue
        seen.add(key)
        score, eligible, reasons = _score_candidate(stated, candidate)
        rows.append({"occurrence": candidate, "score": round(score, 3), "statedWeight": round(stated_weight, 3),
                     "eligible": eligible, "reasons": reasons, "rank": 0, "autoAccepted": False})
    rows.sort(key=lambda row: (-row["score"], str(row["occurrence"].get("flightNumber") or ""),
                               str(row["occurrence"].get("date") or "")))
    for index, row in enumerate(rows, 1):
        row["rank"] = index
    return rows, duplicates


def choose_candidate(rows, stated, returned):
    """The candidate the engine may treat as the leg's identity, and why not.

    Auto-accept needs all of: an exact stated date, a candidate that matches
    every stated hint, at least `AUTO_ACCEPT_WEIGHT` of stated hints, a margin
    of `AUTO_ACCEPT_MARGIN` over the runner-up, and a search that did not fill
    the contract's page.
    """
    if not rows:
        return None, "none", None
    best = rows[0]
    runner_up = rows[1]["score"] if len(rows) > 1 else None
    margin = None if runner_up is None else round(best["score"] - runner_up, 3)
    if not stated["dateExact"]:
        return None, "needs_date", margin
    if returned >= SEARCH_LIMIT:
        return None, "truncated", margin
    if not best["eligible"] or best["score"] + 1e-9 < best["statedWeight"]:
        return None, "no_match", margin
    if best["statedWeight"] + 1e-9 < AUTO_ACCEPT_WEIGHT:
        return None, "weak", margin
    if margin is not None and margin + 1e-9 < AUTO_ACCEPT_MARGIN:
        return None, "ambiguous", margin
    return best, "resolved", margin


_RESOLUTION_REASONS = {
    "none": "the search returned no flight for the stated date and route",
    "needs_date": "the stated date is a window, and the engine never chooses a date",
    "truncated": "the search filled the contract's page of %d candidates, so there may be more" % SEARCH_LIMIT,
    "no_match": "no candidate matches every stated hint",
    "weak": "the stated hints weigh less than the measured threshold of %.1f" % AUTO_ACCEPT_WEIGHT,
    "ambiguous": "another candidate scores within the measured margin of %.1f" % AUTO_ACCEPT_MARGIN,
}


# ---- the engine ------------------------------------------------------------

class VerificationEngine:
    """One verification at a time. Nothing is kept between calls."""

    def __init__(self, registry, workspace, traveller, task=None, budget=None, now=None, window_days=SEARCH_WINDOW_DAYS):
        self.registry = registry
        self.workspace = workspace
        self.traveller = traveller
        self.task = task
        self.budget = budget
        self.now = now if isinstance(now, dt.datetime) else dt.datetime.now(dt.timezone.utc)
        self.window_days = max(0, min(int(window_days), 7))
        self._reset()

    def _reset(self):
        self.calls = []
        self.abstentions = []
        self.artifacts = []
        self.evidence = []
        self.assertions = []
        self.conflicts = []
        self.results = {}
        self.candidate = None
        self._artifact_ids = set()
        self._evidence_keys = set()

    # -- the public entry point ---------------------------------------------
    def verify(self, leg, legs=None):
        """Verify one leg or draft. Always answers with a report; nothing raises."""
        self._reset()
        try:
            report = self._verify(leg, legs or [])
            validate_report(report)
            return report
        except VerificationError as error:
            return self._rejected(leg, error.code, str(error), error.details)
        except Exception as error:  # a bug in the engine is an answer, never a stack trace
            return self._rejected(leg, "engine_error", "the engine failed: %s" % type(error).__name__, {})

    # -- the work ------------------------------------------------------------
    def _verify(self, leg, legs):
        stated = stated_facts(leg)
        if not stated["date"] and not stated["dateFrom"]:
            raise VerificationError("insufficient_input", "the leg states no date the engine can read")
        if not stated["flightNumber"] and not stated["origin"] and not stated["destination"]:
            raise VerificationError("insufficient_input", "the leg states neither a flight number nor an airport")
        if stated["dateFrom"] and not stated["dateExact"]:
            span = (dt.date.fromisoformat(stated["dateTo"]) - dt.date.fromisoformat(stated["dateFrom"])).days
            if span > MAX_WINDOW_DAYS:
                raise VerificationError("insufficient_input", "the stated date window is longer than %d days" % MAX_WINDOW_DAYS)

        report = self._skeleton(stated)
        described = self._describe()
        if not described.get("configured"):
            report["outcome"] = ABSTAINED
            report["resolution"]["state"] = "unchecked"
            report["resolution"]["reasons"] = ["no provider is configured, so the engine asked nothing"]
            for name in DIMENSIONS:
                report["dimensions"][name]["basis"] = "no provider is configured (%s)" % NOT_CONFIGURED
                report["unknowns"].append({"dimension": name, "reason": NOT_CONFIGURED})
            return self._finish(report)

        identity, resolution = self._resolve(stated)
        report["resolution"].update(resolution)
        if identity is None:
            report["outcome"] = UNRESOLVED
            reason = "the engine does not know which flight this leg is about (%s)" % resolution["state"]
            for name in DIMENSIONS:
                report["dimensions"][name]["basis"] = reason
                report["unknowns"].append({"dimension": name, "reason": "identity_" + resolution["state"]})
            return self._finish(report)

        occurrence, occurrence_result, how = self._occurrence(identity)
        if how in ("empty", "abstained") and stated["flightNumber"]:
            # Nothing confirmed the flight the leg names. A search by number
            # may: the same flight on the stated date is the same flight.
            found = self._search_same_date(stated, report)
            if found is not None:
                occurrence, occurrence_result, how = found[0], found[1], "ok"
        if how != "ok":
            state = "other_date" if report["resolution"]["state"] == "other_date" else "unconfirmed"
            report["resolution"]["state"] = state
            if not report["resolution"]["reasons"]:
                report["resolution"]["reasons"] = [
                    "no source confirms %s on %s" % (identity["flightNumber"], identity["date"])]
            report["outcome"] = UNRESOLVED
            for name in DIMENSIONS:
                report["dimensions"][name]["basis"] = "no source confirms which flight this leg is about"
                report["unknowns"].append({"dimension": name, "reason": "identity_" + state})
            return self._finish(report)
        identity_conflicts = self._identity_conflicts(stated, occurrence, occurrence_result)
        if identity_conflicts:
            report["resolution"]["state"] = "conflict"
            report["resolution"]["reasons"] = ["the source describes a different flight from the one the leg states"]
            self.conflicts.extend(identity_conflicts)
            report["outcome"] = UNRESOLVED
            for name in DIMENSIONS:
                report["dimensions"][name]["basis"] = "the source describes a different flight from the one the leg states"
                report["unknowns"].append({"dimension": name, "reason": "identity_conflict"})
            return self._finish(report)

        self._conclude_existence(stated, occurrence, occurrence_result, report)
        operated = report["dimensions"]["flight_operated"]
        if operated["state"] != VERIFIED or operated["value"] != "yes":
            # Who operated a flight, which aircraft it was and which airframe
            # carried it are questions about a flight that operated. When the
            # source says the flight was cancelled, has not flown yet or does
            # not say, the engine asks nothing and answers nothing: a scheduled
            # operator is not an operator.
            basis = ("the source states the flight as cancelled, so nothing operated it"
                     if operated["value"] == "no" else
                     "no source states that the flight operated, so nothing about an operator, an aircraft or an airframe is asked")
            for name in ("operating_carrier", "registration", "actual_type"):
                self._set(report, name, UNKNOWN, basis=basis)
                report["unknowns"].append({"dimension": name, "reason": "not_operated"})
        else:
            marketing = stated["marketingCarrier"] or _code((occurrence or {}).get("marketingCarrier"), 2, 3)
            codeshare_result = self._codeshare(identity, marketing)
            self._conclude_operating_carrier(stated, occurrence, occurrence_result, codeshare_result, marketing, report)
            aircraft_result = self._actual_aircraft(identity)
            registration_result = self._registration(identity)
            self._conclude_aircraft(stated, aircraft_result, registration_result, report)

        self._propose(leg, stated, identity, occurrence, occurrence_result, report, legs)
        report["outcome"] = self._outcome(report)
        return self._finish(report)

    # -- discovery and calls -------------------------------------------------
    def _describe(self):
        try:
            return self.registry.describe(self.workspace, self.traveller) or {}
        except Exception:
            return {"configured": False}

    def _tool_state(self, described, tool):
        for row in described.get("tools") or []:
            if row.get("id") == tool:
                return row.get("state")
        return None

    def _call(self, tool, payload):
        """One registry call, recorded. A refusal is an abstention, never a raise."""
        if len(self.calls) >= MAX_CALLS:
            self._abstain(tool, "call_limit", "the engine's limit of %d calls for one verification is reached" % MAX_CALLS)
            return None
        try:
            result = self.registry.call(tool, payload, self.workspace, self.traveller, task=self.task, budget=self.budget)
        except Exception as error:  # the registry promises not to raise; a bug is still an answer
            self._abstain(tool, "registry_error", "the registry failed: %s" % type(error).__name__)
            return None
        status = result.get("status")
        if status != "ok":
            error = result.get("error") or {}
            self._abstain(tool, error.get("code") or status or "unknown", error.get("message") or "the tool refused",
                          retryable=bool(error.get("retryable")))
            return None
        trace = result.get("trace") or {}
        self.calls.append({"tool": tool, "provider": result.get("provider"), "status": "ok",
                           "cached": bool(result.get("cached")), "sentFields": list(result.get("sentFields") or []),
                           "requestHash": trace.get("requestHash"), "contentSha256": trace.get("contentSha256"),
                           "retrievedAt": trace.get("retrievedAt"), "cost": trace.get("cost")})
        self._keep(result)
        self.results[id(result)] = result
        return result

    def _abstain(self, tool, code, reason, retryable=False):
        self.abstentions.append({"tool": tool, "code": code, "reason": reason, "retryable": bool(retryable)})

    def _keep(self, result):
        artifact = result.get("artifact")
        if isinstance(artifact, dict) and artifact.get("id") and artifact["id"] not in self._artifact_ids:
            self._artifact_ids.add(artifact["id"])
            self.artifacts.append(artifact)
        evidence = result.get("evidence")
        if isinstance(evidence, dict) and evidence.get("url"):
            try:  # the report carries the evidence exactly as the archive would hold it
                evidence = schema_runtime.normalize_evidence(evidence)
            except Exception:
                pass
            key = (evidence.get("url"), evidence.get("at"), evidence.get("claim"))
            if key not in self._evidence_keys:
                self._evidence_keys.add(key)
                self.evidence.append(evidence)

    def _source(self, result, value, basis=None, basis_stated=False):
        """One source row for a dimension: the tool, the provider, the artefact."""
        artifact = (result or {}).get("artifact") or {}
        trace = (result or {}).get("trace") or {}
        return {"tool": (result or {}).get("tool"), "provider": (result or {}).get("provider"),
                "value": value, "evidenceId": artifact.get("id"), "basis": basis,
                "basisStated": bool(basis_stated), "retrievedAt": trace.get("retrievedAt")}

    # -- identity ------------------------------------------------------------
    def _search_payload(self, stated, by_number=False):
        if stated["dateExact"]:
            centre = dt.date.fromisoformat(stated["date"])
            date_from = (centre - dt.timedelta(days=self.window_days)).isoformat()
            date_to = (centre + dt.timedelta(days=self.window_days)).isoformat()
        else:
            date_from, date_to = stated["dateFrom"], stated["dateTo"]
        payload = {"dateFrom": date_from, "dateTo": date_to}
        if stated["origin"]:
            payload["origin"] = stated["origin"]
        if stated["destination"]:
            payload["destination"] = stated["destination"]
        if stated["marketingCarrier"]:
            payload["carrier"] = stated["marketingCarrier"]
        if by_number and stated["flightNumber"]:
            payload["flightNumber"] = stated["flightNumber"]
        return payload

    def _search(self, stated, by_number=False):
        payload = self._search_payload(stated, by_number)
        result = self._call("search_flight_candidates", payload)
        candidates = ((result or {}).get("data") or {}).get("candidates") or []
        rows, duplicates = rank_candidates(stated, candidates)
        return result, rows, duplicates, len(candidates), payload

    def _resolve(self, stated):
        """The identity the engine verifies against, or nothing."""
        resolution = {"state": "unchecked", "method": "none", "chosen": None, "score": None, "margin": None,
                      "threshold": {"weight": AUTO_ACCEPT_WEIGHT, "margin": AUTO_ACCEPT_MARGIN},
                      "candidates": [], "reasons": [], "search": None}
        if stated["flightNumber"]:
            identity = {"flightNumber": stated["flightNumber"], "date": stated["date"],
                        "origin": stated["origin"], "destination": stated["destination"],
                        "marketingCarrier": stated["marketingCarrier"]}
            resolution.update({"state": "stated", "method": "leg", "chosen": dict(identity)})
            return identity, resolution
        result, rows, duplicates, returned, payload = self._search(stated)
        resolution["method"] = "search"
        resolution["search"] = {"request": payload, "returned": returned, "duplicates": duplicates,
                                "sentFields": sorted(payload)}
        chosen, reason, margin = choose_candidate(rows, stated, returned)
        resolution["candidates"] = rows
        resolution["margin"] = margin
        if chosen is None:
            resolution["state"] = "ambiguous" if reason in ("ambiguous", "truncated", "weak") else (
                "none" if reason == "none" else "unresolved")
            resolution["reasons"] = [_RESOLUTION_REASONS.get(reason, reason)]
            return None, resolution
        chosen["autoAccepted"] = True
        occurrence = chosen["occurrence"]
        identity = {"flightNumber": _code(occurrence.get("flightNumber"), 2, 10), "date": _iso_date(occurrence.get("date")),
                    "origin": _code(occurrence.get("origin"), 3, 4) or stated["origin"],
                    "destination": _code(occurrence.get("destination"), 3, 4) or stated["destination"],
                    "marketingCarrier": _code(occurrence.get("marketingCarrier"), 2, 3) or stated["marketingCarrier"]}
        resolution.update({"state": "resolved", "chosen": dict(identity), "score": chosen["score"],
                           "reasons": ["the candidate matches every stated hint and leads the field by %.1f" % (
                               margin if margin is not None else chosen["score"])]})
        self.candidate = {"occurrence": occurrence, "result": result}
        return identity, resolution

    def _occurrence(self, identity):
        """The occurrence record for the identity, the result carrying it, and how
        it was found: `ok`, `mismatch`, `empty` or `abstained`."""
        payload = {"flightNumber": identity["flightNumber"], "date": identity["date"]}
        if identity.get("origin"):
            payload["origin"] = identity["origin"]
        result = self._call("get_flight_occurrence", payload)
        if result is not None:
            occurrence = (result.get("data") or {}).get("occurrence") or {}
            if not self._about_identity(occurrence, identity):
                return None, None, "mismatch"
            if not _substantive(occurrence):
                self._abstain("get_flight_occurrence", "empty_answer",
                              "the source returned a record without a single fact about the flight")
                return None, None, "empty"
            return occurrence, result, "ok"
        # The occurrence tool abstained. A search result for the same flight and
        # date is an occurrence record too, and says so.
        if self.candidate is not None:
            occurrence = self.candidate.get("occurrence") or {}
            if self._about_identity(occurrence, identity) and _substantive(occurrence):
                return occurrence, self.candidate.get("result"), "ok"
        return None, None, "abstained"

    def _about_identity(self, occurrence, identity):
        """An answer about another flight or another date is not an answer."""
        number = _code(occurrence.get("flightNumber"), 2, 10)
        date = _iso_date(occurrence.get("date"))
        if not _same_code(number, identity["flightNumber"]) or date != identity["date"]:
            self._abstain("get_flight_occurrence", "answer_mismatch",
                          "the answer names %s on %s, not %s on %s" % (
                              number or "no flight", date or "no date", identity["flightNumber"], identity["date"]))
            return False
        return True

    def _search_same_date(self, stated, report):
        """Ask the search whether the flight the leg names exists on its date.

        Returns the occurrence and the result that carry it, or nothing. A
        candidate on another date is reported and never used: the engine does
        not move a leg's date.
        """
        result, rows, duplicates, returned, payload = self._search(stated, by_number=True)
        report["resolution"]["search"] = {"request": payload, "returned": returned, "duplicates": duplicates,
                                          "sentFields": sorted(payload)}
        report["resolution"]["candidates"] = rows
        for row in rows:
            if row["eligible"]:
                self.candidate = {"occurrence": row["occurrence"], "result": result}
                return row["occurrence"], result
        other_dates = sorted({_iso_date(row["occurrence"].get("date")) for row in rows
                              if _only_date_differs(stated, row["occurrence"])} - {None, stated["date"]})
        if other_dates:
            report["resolution"]["state"] = "other_date"
            report["resolution"]["reasons"] = [
                "%s exists on %s, not on the stated %s" % (
                    stated["flightNumber"], ", ".join(other_dates), stated["date"])]
        return None

    def _identity_conflicts(self, stated, occurrence, result):
        if not occurrence:
            return []
        conflicts = []
        for field, stated_value, source_value in (
                ("from", stated["origin"], _code(occurrence.get("origin"), 3, 4)),
                ("to", stated["destination"], _code(occurrence.get("destination"), 3, 4)),
                ("marketingCarrier", stated["marketingCarrier"], _code(occurrence.get("marketingCarrier"), 2, 3))):
            if stated_value and source_value and not _same_code(stated_value, source_value):
                conflicts.append(self._conflict("identity", field, stated_value,
                                                [self._source(result, source_value)], None,
                                                "the leg states %s %s; the source states %s" % (
                                                    field, stated_value, source_value)))
        return conflicts

    # -- the dimensions ------------------------------------------------------
    def _set(self, report, name, state, value=None, sources=(), basis=""):
        row = report["dimensions"][name]
        row.update({"state": state, "value": value, "basis": basis,
                    "sources": list(sources), "evidenceIds": sorted({item["evidenceId"] for item in sources if item.get("evidenceId")})})
        return row

    def _conclude_existence(self, stated, occurrence, result, report):
        report["dimensions"]["traveller_flew"].update({"state": UNKNOWN, "value": None, "basis": _TRAVELLER_FLEW_BASIS})
        report["unknowns"].append({"dimension": "traveller_flew", "reason": "never_concluded"})
        if not occurrence:
            for name in ("flight_exists", "flight_operated"):
                self._set(report, name, UNKNOWN, basis="no source states what happened to the flight")
                report["unknowns"].append({"dimension": name, "reason": "no_occurrence"})
            return
        status = _text(occurrence.get("status"), 20) or "unknown"
        substantive = status != "unknown" or any(
            occurrence.get(name) for name in ("origin", "destination", "marketingCarrier", "operatingCarrier",
                                              "scheduledDeparture", "scheduledArrival"))
        source = self._source(result, status, "the occurrence's status")
        if not substantive:
            for name in ("flight_exists", "flight_operated"):
                self._set(report, name, UNKNOWN, basis="the source returned a record without a single fact")
                report["unknowns"].append({"dimension": name, "reason": "empty_occurrence"})
            return
        self._set(report, "flight_exists", VERIFIED, "yes", [source],
                  "the source states this flight on this date (%s)" % status)
        if status in ("departed", "arrived", "diverted"):
            self._set(report, "flight_operated", VERIFIED, "yes", [source], "the source states the flight as %s" % status)
        elif status == "cancelled":
            self._set(report, "flight_operated", VERIFIED, "no", [source], "the source states the flight as cancelled")
        else:
            self._set(report, "flight_operated", UNKNOWN, basis="the source states the schedule only (%s)" % status)
            report["unknowns"].append({"dimension": "flight_operated", "reason": "schedule_only"})
        value = {"diverted": "diverted", "cancelled": "cancelled"}.get(status)
        if value is None:
            value = "operated" if status in ("departed", "arrived") else "exists"
        report["occurrence"] = {"value": value, "evidenceIds": report["dimensions"]["flight_exists"]["evidenceIds"],
                                "basis": "the source states the flight as %s" % status}
        if status == "diverted":
            report["diversion"] = {"diverted": True, "evidenceIds": report["dimensions"]["flight_exists"]["evidenceIds"],
                                   "note": "the contract carries no diverted-to airport"}
        stated_occurrence = stated.get("occurrence")
        # Only a definite statement can disagree with the traveller. A source
        # that says "scheduled" or "unknown" does not say the flight did not
        # operate, so it is not a conflict with a leg that records it as flown.
        if (status in ("departed", "arrived", "diverted", "cancelled") and stated_occurrence
                and stated_occurrence != "unknown" and stated_occurrence != value):
            self.conflicts.append(self._conflict(
                "leg_vs_source", "occurrence", stated_occurrence, [self._source(result, value)],
                {"to": value, "reason": "the source states the flight as %s" % status},
                "the leg records the flight as %s; the source states %s" % (stated_occurrence, value)))

    def _codeshare(self, identity, marketing):
        if not marketing:
            self._abstain("resolve_codeshare", "no_marketing_carrier", "no marketing carrier is stated or sourced")
            return None
        return self._call("resolve_codeshare", {"flightNumber": identity["flightNumber"], "date": identity["date"],
                                                "marketingCarrier": marketing})

    def _conclude_operating_carrier(self, stated, occurrence, occurrence_result, codeshare_result, marketing, report):
        sources = []
        if occurrence and _code(occurrence.get("operatingCarrier"), 2, 3):
            sources.append(self._source(occurrence_result, _code(occurrence.get("operatingCarrier"), 2, 3),
                                        "the occurrence's operating carrier"))
        if codeshare_result is not None:
            data = codeshare_result.get("data") or {}
            carrier = _code(data.get("operatingCarrier"), 2, 3)
            if carrier:
                basis = _text(data.get("basis"), 300)
                sources.append(self._source(codeshare_result, carrier, basis, basis_stated=bool(basis)))
        self._adjudicate(report, "operating_carrier", "operatingCarrier", stated["operatingCarrier"], sources,
                         "no source states which carrier operated the flight")
        if report["dimensions"]["operating_carrier"]["state"] == VERIFIED:
            operated = report["dimensions"]["operating_carrier"]["value"]
            if marketing and not _same_code(marketing, operated):
                number = None
                if codeshare_result is not None:
                    number = _code((codeshare_result.get("data") or {}).get("operatingFlightNumber"), 2, 10)
                report["codeshare"] = {
                    "ticketedOn": marketing, "operatedBy": operated, "operatingFlightNumber": number,
                    "label": {"zh": "客票承运人 %s，实际承运 %s" % (marketing, operated),
                              "en": "Ticketed on %s, operated by %s" % (marketing, operated)},
                    "evidenceIds": report["dimensions"]["operating_carrier"]["evidenceIds"]}

    def _actual_aircraft(self, identity):
        payload = {"flightNumber": identity["flightNumber"], "date": identity["date"]}
        if identity.get("origin"):
            payload["origin"] = identity["origin"]
        return self._call("get_actual_aircraft", payload)

    def _registration(self, identity):
        return self._call("get_aircraft_registration", {"flightNumber": identity["flightNumber"], "date": identity["date"]})

    def _conclude_aircraft(self, stated, aircraft_result, registration_result, report):
        type_sources = []
        registration_sources = []
        if aircraft_result is not None:
            data = aircraft_result.get("data") or {}
            basis = _text(data.get("basis"), 300)
            if _code(data.get("aircraftType"), 2, 4):
                type_sources.append(self._source(aircraft_result, _code(data.get("aircraftType"), 2, 4), basis,
                                                 basis_stated=bool(basis)))
            if _text(data.get("registration"), 20):
                registration_sources.append(self._source(aircraft_result, _text(data.get("registration"), 20), basis,
                                                          basis_stated=bool(basis)))
        if registration_result is not None:
            data = registration_result.get("data") or {}
            observed = _text(data.get("observedAt"), 40)
            if _text(data.get("registration"), 20):
                registration_sources.append(self._source(registration_result, _text(data.get("registration"), 20),
                                                         "observed at %s" % observed if observed else None))
            if _code(data.get("aircraftType"), 2, 4):
                type_sources.append(self._source(registration_result, _code(data.get("aircraftType"), 2, 4),
                                                 "the type observed with the registration"))
        self._adjudicate(report, "actual_type", "aircraftActual", stated["aircraftActual"], type_sources,
                         "no source states which aircraft type operated the flight")
        self._adjudicate(report, "registration", "registration", stated["registration"], registration_sources,
                         "no source states a registration for this flight")
        actual = report["dimensions"]["actual_type"]
        if actual["state"] == VERIFIED and stated["aircraftPlanned"] and not _same_code(stated["aircraftPlanned"], actual["value"]):
            report["equipmentChange"] = {"planned": stated["aircraftPlanned"], "actual": actual["value"],
                                         "evidenceIds": actual["evidenceIds"]}

    def _adjudicate(self, report, dimension, field, leg_value, sources, unknown_basis):
        """One dimension from its sources: verified, conflict or unknown."""
        groups = _group_sources(sources)
        distinct = [group[0] for group in groups]
        if len(groups) > 1:
            preferred, why = rank_source_groups(groups)
            proposed = None
            if preferred is not None:
                value = preferred[0]["value"]
                proposed = {"to": value,
                            "reason": "the answer that states a basis says %s; %s" % (value, why)}
                basis = "two sources disagree; the engine suggests the answer that states a basis"
            else:
                basis = "two sources disagree; %s" % why
            self.conflicts.append(self._conflict(
                "source_vs_source", field, leg_value, distinct, proposed,
                "two answers from the provider state different %s values: %s; %s" % (
                    field, " and ".join(str(item["value"]) for item in distinct), why)))
            self._set(report, dimension, CONFLICT, None, distinct, basis)
            return
        if not distinct:
            self._set(report, dimension, UNKNOWN, basis=unknown_basis)
            report["unknowns"].append({"dimension": dimension, "reason": "no_source"})
            return
        source = distinct[0]
        if leg_value and not _same_code(leg_value, source["value"]):
            self.conflicts.append(self._conflict(
                "leg_vs_source", field, leg_value, distinct,
                {"to": source["value"], "reason": "the source states %s; the leg states %s" % (source["value"], leg_value)},
                "the leg states %s %s; the source states %s" % (field, leg_value, source["value"])))
            self._set(report, dimension, CONFLICT, None, distinct, "the leg and the source state different values")
            return
        self._set(report, dimension, VERIFIED, source["value"], distinct,
                  source.get("basis") or "the source states this value")

    def _conflict(self, kind, field, leg_value, sources, proposed, reason):
        return {"id": "cnf_%s" % _digest([kind, field, leg_value, [item.get("value") for item in sources]])[:24],
                "kind": kind, "field": field, "dimension": next((name for name, ledger in LEDGER_FIELD.items() if ledger == field), None),
                "legValue": leg_value, "sources": list(sources),
                "evidenceIds": sorted({item["evidenceId"] for item in sources if item.get("evidenceId")}),
                "proposed": proposed, "resolution": "traveller", "reason": reason}

    # -- the proposal --------------------------------------------------------
    def _propose(self, leg, stated, identity, occurrence, occurrence_result, report, legs):
        """What the ledger could become. Only a blank field is ever proposed."""
        if stated["kind"] == "draft":
            report["proposals"] = []
            report["changeSet"] = None
            report["limits"] = list(LIMITS) + ["A draft becomes a leg only when the traveller promotes it, so the engine files no change set for one."]
            return
        # A marketing carrier becomes the experienced carrier of a leg that
        # records no operator, and an assumed carrier must never light a
        # collection (ADR-0013). So the engine proposes one only when the same
        # report states who operated the flight: the traveller's own operator or
        # a verified one.
        operator_known = bool(stated["operatingCarrier"]) or report["dimensions"]["operating_carrier"]["state"] == VERIFIED
        wanted = []
        if report["resolution"]["state"] == "resolved" and self.candidate:
            search_result = self.candidate.get("result")
            wanted.append(("flightNumber", identity["flightNumber"], [self._source(search_result, identity["flightNumber"])]))
            marketing = _code((self.candidate.get("occurrence") or {}).get("marketingCarrier"), 2, 3)
            if marketing and operator_known:
                wanted.append(("marketingCarrier", marketing, [self._source(search_result, marketing)]))
        elif occurrence and occurrence_result is not None:
            marketing = _code(occurrence.get("marketingCarrier"), 2, 3)
            if marketing and operator_known:
                wanted.append(("marketingCarrier", marketing, [self._source(occurrence_result, marketing)]))
        for dimension, field in LEDGER_FIELD.items():
            row = report["dimensions"][dimension]
            if row["state"] == VERIFIED:
                wanted.append((field, row["value"], row["sources"]))

        keys = set()
        for other in legs or []:
            if isinstance(other, dict) and other is not leg and other.get("id") != stated["id"]:
                try:
                    keys.add(schema_runtime.flight_key(other))
                except Exception:
                    continue
        proposals = []
        for field, value, sources in wanted:
            if field in NEVER_PROPOSED or field not in PROPOSABLE or not value:
                continue
            if _text(leg.get(field), 40):
                continue  # the traveller stated it: agreement needs no proposal, disagreement is a conflict
            evidence_ids = sorted({item["evidenceId"] for item in sources if item.get("evidenceId")})
            proposal = {"field": field, "to": value, "evidenceIds": evidence_ids, "writable": True, "reason": ""}
            if field in IDENTITY_FIELDS:
                incoming = {item["field"]: item["to"] for item in proposals if item["writable"]}
                incoming[field] = value
                try:
                    after = schema_runtime.flight_key(dict(leg, **incoming))
                except Exception:
                    after = None
                if after is None or after in keys:
                    proposal["writable"] = False
                    proposal["reason"] = "another leg already records this flight, so the engine does not propose it"
            proposals.append(proposal)
        report["proposals"] = proposals
        writable = [item for item in proposals if item["writable"]]
        if not writable:
            report["changeSet"] = None
            return
        # One item for the one leg: the ledger compares and swaps a leg as a
        # whole, so every field of one verification lands together or not at all.
        items = [{"legId": stated["id"], "base": int(leg.get("revision") or 1),
                  "changes": [{"field": item["field"], "to": item["to"]} for item in writable],
                  "evidenceIds": sorted({ident for item in writable for ident in item["evidenceIds"]})}]
        key = _digest({"author": "agent", "ref": "verification:%s" % stated["id"], "items": items})
        report["changeSet"] = schema_runtime.normalize_change_set({
            "id": "chs_%s" % key[:24], "author": "agent", "status": "proposed", "idempotencyKey": key,
            "source": {"kind": "agent", "ref": "verification:%s" % stated["id"]},
            "createdAt": self.now.isoformat(), "items": items}, now=self.now)

    # -- assembling ----------------------------------------------------------
    def _skeleton(self, stated):
        return {
            "version": REPORT_VERSION,
            "outcome": UNRESOLVED,
            "subject": {"kind": stated["kind"], "id": stated["id"], "key": None},
            "stated": stated,
            "resolution": {"state": "unchecked", "method": "none", "chosen": None, "score": None, "margin": None,
                           "threshold": {"weight": AUTO_ACCEPT_WEIGHT, "margin": AUTO_ACCEPT_MARGIN},
                           "candidates": [], "reasons": [], "search": None},
            "dimensions": {name: {"state": UNKNOWN, "value": None, "field": LEDGER_FIELD.get(name),
                                  "evidenceIds": [], "sources": [], "basis": ""} for name in DIMENSIONS},
            "occurrence": None,
            "codeshare": None,
            "equipmentChange": None,
            "diversion": None,
            "conflicts": [],
            "proposals": [],
            "changeSet": None,
            "assertions": [],
            "artifacts": [],
            "evidence": [],
            "calls": [],
            "abstentions": [],
            "budget": {},
            "unknowns": [],
            "limits": list(LIMITS),
            "generatedAt": self.now.isoformat(),
            "error": None,
        }

    def _outcome(self, report):
        states = [report["dimensions"][name]["state"] for name in DIMENSIONS if name != "traveller_flew"]
        if all(state == VERIFIED for state in states):
            return COMPLETE
        return PARTIAL if any(state == VERIFIED for state in states) else UNRESOLVED

    def _finish(self, report):
        report["conflicts"] = self.conflicts
        report["artifacts"] = self.artifacts
        report["evidence"] = self.evidence
        report["calls"] = self.calls
        report["abstentions"] = self.abstentions
        report["assertions"] = self._assertions(report)
        try:
            report["budget"] = dict(self.registry.budget_used(self.workspace, self.traveller, self.task),
                                    calls=len(self.calls), limit=MAX_CALLS)
        except Exception:
            report["budget"] = {"calls": len(self.calls), "limit": MAX_CALLS}
        report["subject"]["key"] = self._subject_key(report["stated"])
        return report

    @staticmethod
    def _subject_key(stated):
        if stated["kind"] != "leg":
            return None
        try:
            return schema_runtime.flight_key({"date": stated["date"], "from": stated["origin"], "to": stated["destination"],
                                              "marketingCarrier": stated["marketingCarrier"],
                                              "flightNumber": stated["flightNumber"]})
        except Exception:
            return None

    def _assertions(self, report):
        """One archive assertion per conclusion and per conflict, each with evidence."""
        subject = report["subject"]["id"] or report["subject"]["key"] or "unknown"
        rows = []
        for name in DIMENSIONS:
            row = report["dimensions"][name]
            if row["state"] == VERIFIED:
                built = self._assertion(subject, name, row["value"], "source_verified", row["sources"])
            elif row["state"] == CONFLICT:
                # Two source values have no single value to record; the conflict
                # record carries both. One source value against the leg does.
                distinct = []
                for source in row["sources"]:
                    if not any(_same_code(source["value"], item) for item in distinct):
                        distinct.append(source["value"])
                built = self._assertion(subject, name, distinct[0], "conflicted", row["sources"]) if len(distinct) == 1 else None
            else:
                continue
            if built:
                rows.append(built)
        return rows

    def _assertion(self, subject, field, value, verdict, sources):
        primary = None
        for source in sources:
            result = self._result_for(source.get("evidenceId"))
            if result is not None:
                primary = result
                break
        if primary is None:
            return None
        try:
            trio = self.registry.to_assertion(primary, subject, field, str(value), verdict=verdict)
        except Exception:
            return None
        assertion = trio["assertion"]
        assertion["evidenceIds"] = sorted({item["evidenceId"] for item in sources if item.get("evidenceId")})
        if verdict == "source_verified" and not assertion.get("contentSha256"):
            return None
        return assertion

    def _result_for(self, evidence_id):
        for result in self.results.values():
            artifact = result.get("artifact") or {}
            if artifact.get("id") == evidence_id:
                return result
        return None

    def _rejected(self, leg, code, message, details):
        """A report that concludes nothing. The engine failed closed."""
        try:
            stated = stated_facts(leg) if isinstance(leg, dict) else None
        except VerificationError:
            stated = None
        report = self._skeleton(stated or {"kind": "leg", "id": None, "date": None, "dateFrom": None, "dateTo": None,
                                           "dateExact": False, "origin": None, "destination": None,
                                           "marketingCarrier": None, "operatingCarrier": None, "flightNumber": None,
                                           "aircraftPlanned": None, "aircraftActual": None, "registration": None,
                                           "status": None, "occurrence": None, "unusable": []})
        report["outcome"] = REJECTED
        report["error"] = {"code": code, "message": message, "details": details or {}}
        report["resolution"]["state"] = "unchecked"
        report["resolution"]["reasons"] = [message]
        for name in DIMENSIONS:
            report["dimensions"][name]["basis"] = "the engine refused the request: %s" % code
            report["unknowns"].append({"dimension": name, "reason": code})
        report["conflicts"] = []
        report["artifacts"] = []
        report["evidence"] = []
        report["calls"] = self.calls
        report["abstentions"] = self.abstentions
        report["assertions"] = []
        report["budget"] = {"calls": len(self.calls), "limit": MAX_CALLS}
        return report


def verify(registry, leg, workspace, traveller, legs=None, task=None, budget=None, now=None,
           window_days=SEARCH_WINDOW_DAYS):
    """Verify one leg or draft against a registry. Always answers; nothing raises."""
    return VerificationEngine(registry, workspace, traveller, task=task, budget=budget, now=now,
                              window_days=window_days).verify(leg, legs)


# ---- the report's own contract --------------------------------------------

def validate_report(report):
    """The contract every report has to meet. Raises `VerificationError`."""
    if not isinstance(report, dict) or report.get("version") != REPORT_VERSION:
        raise VerificationError("report_invalid", "the report is not version %d" % REPORT_VERSION)
    if report.get("outcome") not in OUTCOMES:
        raise VerificationError("report_invalid", "the outcome is not one the engine defines")
    artifact_ids = [artifact.get("id") for artifact in report.get("artifacts") or []]
    if len(set(artifact_ids)) != len(artifact_ids) or not all(artifact_ids):
        raise VerificationError("report_invalid", "the report's artefacts are not unique")
    dimensions = report.get("dimensions") or {}
    if set(dimensions) != set(DIMENSIONS):
        raise VerificationError("report_invalid", "the report does not carry exactly the six dimensions")
    conflicts = report.get("conflicts") or []
    for name in DIMENSIONS:
        row = dimensions[name]
        if row.get("state") not in STATES:
            raise VerificationError("report_invalid", "%s has no state" % name)
        evidence_ids = row.get("evidenceIds") or []
        if any(ident not in artifact_ids for ident in evidence_ids):
            raise VerificationError("report_invalid", "%s cites an artefact the report does not carry" % name)
        if row["state"] == VERIFIED:
            if not row.get("value") or not evidence_ids:
                raise VerificationError("report_invalid", "%s is verified without a value or without evidence" % name)
        elif row["state"] == CONFLICT:
            if row.get("value") is not None or not evidence_ids:
                raise VerificationError("report_invalid", "%s is a conflict without evidence or with a value" % name)
            if not any(item.get("dimension") == name or item.get("field") == row.get("field") for item in conflicts):
                raise VerificationError("report_invalid", "%s is a conflict without a conflict record" % name)
        elif row.get("value") is not None:
            raise VerificationError("report_invalid", "%s is unknown but carries a value" % name)
    if dimensions["traveller_flew"]["state"] != UNKNOWN or dimensions["traveller_flew"].get("value") is not None:
        raise VerificationError("report_invalid", "the engine concluded that the traveller flew")
    for conflict in conflicts:
        if conflict.get("resolution") != "traveller":
            raise VerificationError("report_invalid", "a conflict is not left to the traveller")
        ids = conflict.get("evidenceIds") or []
        if not ids or any(ident not in artifact_ids for ident in ids):
            raise VerificationError("report_invalid", "a conflict carries no evidence the report holds")
        kind, proposed = conflict.get("kind"), conflict.get("proposed")
        if kind == "identity" and proposed is not None:
            raise VerificationError("report_invalid", "an identity conflict proposes a resolution")
        if kind == "source_vs_source":
            groups = _group_sources(conflict.get("sources") or [])
            if len(groups) < 2:
                raise VerificationError("report_invalid", "a source-versus-source conflict does not state two answers")
            preferred, _ = rank_source_groups(groups)
            if proposed is None:
                if preferred is not None:
                    raise VerificationError("report_invalid",
                                            "a source-versus-source conflict with a stated basis carries no suggestion")
            elif not isinstance(proposed, dict) or not proposed.get("to") or not proposed.get("reason"):
                raise VerificationError("report_invalid", "a suggested resolution carries no value or reason")
            elif preferred is None:
                raise VerificationError("report_invalid",
                                        "a suggested resolution ranks answers the rule does not rank")
            elif not any(_same_code(proposed.get("to"), item.get("value")) for item in preferred):
                raise VerificationError("report_invalid",
                                        "a suggested resolution names an answer the rule does not prefer")
    for assertion in report.get("assertions") or []:
        ids = assertion.get("evidenceIds") or []
        if not ids or any(ident not in artifact_ids for ident in ids):
            raise VerificationError("report_invalid", "an assertion cites evidence the report does not carry")
        if assertion.get("verdict") == "source_verified" and not assertion.get("contentSha256"):
            raise VerificationError("report_invalid", "a source_verified assertion carries no content digest")
    writable = set()
    for proposal in report.get("proposals") or []:
        field = proposal.get("field")
        if field not in PROPOSABLE or field in NEVER_PROPOSED:
            raise VerificationError("report_invalid", "the report proposes %s, which the engine never proposes" % field)
        if not proposal.get("to"):
            raise VerificationError("report_invalid", "a proposal states no value")
        if proposal.get("writable"):
            writable.add(field)
    change_set = report.get("changeSet")
    if change_set is not None:
        for item in change_set.get("items") or []:
            for change in item.get("changes") or []:
                if change.get("field") not in writable:
                    raise VerificationError("report_invalid", "the change set writes a field no writable proposal names")
            ids = item.get("evidenceIds") or []
            if any(ident not in artifact_ids for ident in ids):
                raise VerificationError("report_invalid", "a change item cites evidence the report does not carry")
    if len(report.get("calls") or []) > MAX_CALLS:
        raise VerificationError("report_invalid", "the report records more calls than the engine's limit")
    return True


# ---- writing a report into an archive -------------------------------------

def file_report(archive, report, airports=None, now=None):
    """Add a report's artefacts, assertions, evidence and proposal to an archive.

    `now` is a `datetime` (or nothing), as everywhere else in `schema_runtime`.

    Nothing here decides anything: the assertions record what a source stated,
    and the change set is a proposal the traveller approves, rejects or edits.
    The archive's own normaliser is the gate, so a report that cites an artefact
    the archive does not hold, a duplicate id or a second proposal with the same
    key is refused here exactly as it would be on save.
    """
    try:
        validate_report(report)
    except VerificationError as error:
        return {"filed": False, "reason": error.code, "detail": str(error)}
    if report["outcome"] == REJECTED:
        return {"filed": False, "reason": "report_rejected", "detail": (report.get("error") or {}).get("message")}
    candidate = dict(archive or {})
    for key in ("artifacts", "assertions", "missions", "changeSets"):
        candidate[key] = list(candidate.get(key) or [])

    stored = {artifact.get("id"): artifact for artifact in candidate["artifacts"]}
    for artifact in report["artifacts"]:
        held = stored.get(artifact.get("id"))
        if held is None:
            continue
        # An id the archive already holds must be the same artefact. Citing an
        # artefact whose content differs would make the evidence a label.
        if ((held.get("contentSha256") and artifact.get("contentSha256")
             and held["contentSha256"] != artifact["contentSha256"])
                or held.get("origin") != artifact.get("origin")):
            return {"filed": False, "reason": "artifact_conflict", "archive": archive,
                    "detail": "the archive already holds %s with other content" % artifact.get("id")}
    added_artifacts = [artifact for artifact in report["artifacts"] if artifact.get("id") not in stored]
    candidate["artifacts"] = candidate["artifacts"] + added_artifacts

    known = {assertion.get("id") for assertion in candidate["assertions"]}
    added_assertions = [assertion for assertion in report["assertions"] if assertion.get("id") not in known]
    candidate["assertions"] = candidate["assertions"] + added_assertions

    mission = None
    added_evidence = []
    if report["evidence"]:
        # The archive keeps evidence inside the mission that made the claim.
        mission_id = "msn_%s" % _digest([report["subject"]["id"], [item.get("url") for item in report["evidence"]]])[:24]
        index = next((position for position, row in enumerate(candidate["missions"])
                      if row.get("id") == mission_id), None)
        if index is None:
            mission = {"id": mission_id, "title": "Flight verification", "category": "flights", "target": 1,
                       "status": "completed", "evidence": []}
            candidate["missions"].append(mission)
        else:  # a copy, so the caller's archive is untouched until the gate has passed
            mission = dict(candidate["missions"][index])
            candidate["missions"][index] = mission
        seen = {(item.get("url"), item.get("at"), item.get("claim")) for item in mission.get("evidence") or []}
        added_evidence = [item for item in report["evidence"]
                          if (item.get("url"), item.get("at"), item.get("claim")) not in seen]
        mission["evidence"] = list(mission.get("evidence") or []) + added_evidence

    duplicate = False
    change_set = report.get("changeSet")
    if change_set is not None:
        duplicate = any(row.get("idempotencyKey") == change_set["idempotencyKey"] for row in candidate["changeSets"])
        if not duplicate:
            candidate["changeSets"] = candidate["changeSets"] + [change_set]
    if not (added_artifacts or added_assertions or added_evidence or (change_set is not None and not duplicate)):
        return {"filed": False, "reason": "duplicate" if duplicate else "nothing_to_file", "archive": archive}
    try:
        normalized = schema_runtime.normalize_archive(candidate, airports=airports, now=now)
    except schema_runtime.SchemaError as error:
        return {"filed": False, "reason": error.code, "detail": str(error)}
    return {"filed": True, "archive": normalized, "duplicate": duplicate, "changeSet": change_set, "mission": mission,
            "assertions": added_assertions, "artifacts": added_artifacts, "evidence": added_evidence}
