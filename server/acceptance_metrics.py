"""Acceptance metrics: the seven metrics defined in docs/METRICS.md.

Author: HugoXK. Python standard library only.

A metric is a measurement object whose ``status`` is ``measured`` or
``unmeasured``.  An ``unmeasured`` metric carries a null ``value``,
``numerator`` and ``denominator`` and a non-empty ``reason``; a zero is never
written in their place.  This module computes only from the records it is
given and the reports it is handed: it opens no connection, reads no path and
sends nothing anywhere.  The caller collects the records and hands them in.
"""
import datetime as dt
import json

MEASURED = "measured"
UNMEASURED = "unmeasured"
UNKNOWN = "unknown"

# Metric 1.  The Owner decided the session boundary (2026-12-19) and what a
# flight leg is (2026-12-24): ten legs the traveller confirmed or that flew.
ACTIVATION_WINDOW = dt.timedelta(hours=24)
ACTIVATION_LEGS = 10
# A ledger flight record counts when the traveller confirmed it or evidence
# supports it, whatever its status, or when it flew and nobody disputed it.
# ADR-0013 recognises ``confirmed_by_traveller`` and ``evidenced`` as the two
# experience-bearing values.  The rule is a proposed default on #137 pending
# the Owner's sign-off.
FLYING_STATUS = "flown"
DISPUTED_EXPERIENCE = "disputed"
CONFIRMED_EXPERIENCES = ("confirmed_by_traveller", "evidenced")
COUNTED_LEG_CLASSES = ("experience", "flown")
CREATION_NOT_RECORDED = "archive creation time not recorded"
# Every write that replaces the state body stores the body it replaced as a
# snapshot stamped with the time of the write, and keeps the last twenty.
SNAPSHOTED_EVENTS = ("state.saved", "sync.merged")
SNAPSHOTS_RETAINED = 20

# Metrics 2 and 7 read the reports of docs/METRICS.md section 4.  A report
# that is missing, invalid or measured from another fixture leaves its metric
# unmeasured, and the reason names the command that produces the report.
VERIFY_COMMAND = "python3 bench/verify_eval.py --out .aerion/metrics/verify-report.json"
PERF_COMMAND = "npm run test:perf -- --mobile --out .aerion/metrics/perf-report.json"
PERF_FORMAT = "aerion-perf-report-v1"
MOBILE_FIELDS = ("runs", "profile", "viewport", "cpuThrottlingRate", "network", "rawRuns", "p75", "target")

# Metric 3.  Only a change set that was applied or rejected has been decided.
DECIDED_CHANGE_SETS = ("applied", "rejected")


def unmeasured(reason):
    """A metric that could not be computed, with the reason why."""
    reason = str(reason).strip()
    if not reason:
        raise ValueError("an unmeasured metric needs a reason")
    return {"status": UNMEASURED, "value": None, "numerator": None, "denominator": None,
            "reason": reason}


def measured(numerator, denominator):
    """A share computed from a real denominator; a zero numerator is a measured zero."""
    numerator, denominator = int(numerator), int(denominator)
    if denominator <= 0:
        raise ValueError("a measured share needs a denominator")
    if not 0 <= numerator <= denominator:
        raise ValueError("the numerator is outside the denominator")
    return {"status": MEASURED, "value": round(numerator / denominator, 4), "numerator": numerator,
            "denominator": denominator, "reason": None}


def unknown(reason):
    """A typed unknown: a value that cannot be known is never written as a number."""
    reason = str(reason).strip()
    if not reason:
        raise ValueError("an unknown value needs a reason")
    return {"status": UNKNOWN, "value": None, "reason": reason}


def moment(stamp):
    """An ISO-8601 stamp as an aware datetime, or None when it is not a stamp."""
    if not isinstance(stamp, str) or not stamp:
        return None
    try:
        value = dt.datetime.fromisoformat(stamp.replace("Z", "+00:00"))
    except ValueError:
        return None
    return value if value.tzinfo is not None else value.replace(tzinfo=dt.timezone.utc)


def leg_class(flight):
    """Classify one ledger flight record for the activation count.

    ``experience`` is a leg the traveller confirmed or that is evidenced,
    ``flown`` is a leg that flew without either, ``disputed`` is a leg
    somebody disputed, and ``unconfirmed`` is every other record.
    """
    if not isinstance(flight, dict):
        return "unconfirmed"
    if flight.get("experience") == DISPUTED_EXPERIENCE:
        return "disputed"
    if flight.get("experience") in CONFIRMED_EXPERIENCES:
        return "experience"
    return "flown" if flight.get("status") == FLYING_STATUS else "unconfirmed"


def counts_toward_activation(flight):
    """Whether one ledger flight record is a confirmed or flown leg."""
    return leg_class(flight) in COUNTED_LEG_CLASSES


def leg_breakdown(flights):
    """The counted legs of one state body, split by the rule that counts them.

    ``confirmedOrEvidenced`` and ``flownOnly`` are the two counted groups and
    add up to the count.  ``confirmedNotFlown`` is the part of the first
    group whose status is not ``flown`` and ``excludedDisputed`` the legs the
    rule leaves out; both are reported so an open point stays visible.
    """
    legs = {"confirmedOrEvidenced": 0, "flownOnly": 0, "excludedDisputed": 0, "confirmedNotFlown": 0}
    for flight in flights:
        kind = leg_class(flight)
        if kind == "experience":
            legs["confirmedOrEvidenced"] += 1
            if flight.get("status") != FLYING_STATUS:
                legs["confirmedNotFlown"] += 1
        elif kind == "flown":
            legs["flownOnly"] += 1
        elif kind == "disputed":
            legs["excludedDisputed"] += 1
    return legs


def _stamps(archive, events):
    return sorted(stamp for stamp in (
        moment(row.get("created")) for row in archive.get("audit") or []
        if isinstance(row, dict) and row.get("event") in events) if stamp is not None)


def _state_at_window_end(archive, end):
    """The state body as it stood at the end of the window, or None when it is gone.

    The body at the end of the window is the one the first later write
    replaced, which that write stored as a snapshot.  When more writes
    followed than snapshots are kept, that body is no longer retained.
    """
    writes = _stamps(archive, SNAPSHOTED_EVENTS)
    after = sum(1 for stamp in writes if stamp >= end)
    if not after:
        return archive.get("state") or {}
    snapshots = sorted(((row.get("id") or 0, row) for row in archive.get("snapshots") or []),
                       key=lambda item: item[0])
    if after > SNAPSHOTS_RETAINED or len(snapshots) < after:
        return None
    stored = snapshots[-after][1]
    if moment(stored.get("created")) is None or moment(stored.get("created")) < end:
        return None
    return stored.get("body") or {}


def _evaluate(archive, now):
    outcome, reason = activation_outcome(archive, now)
    if outcome not in ("activated", "not_activated"):
        return outcome, reason, None
    body = _state_at_window_end(archive, moment(archive["created_at"]) + ACTIVATION_WINDOW)
    return outcome, reason, body


def activation_outcome(archive, now):
    """Classify one archive for metric 1.

    ``archive`` holds ``created_at`` (the creation stamp, or None), ``audit``
    (its audit rows, each with ``event`` and ``created``), ``state`` (its
    current state body) and ``snapshots`` (its retained snapshots, each with
    ``id``, ``created`` and ``body``).  The answer is ``("excluded", None)``,
    ``("activated", None)``, ``("not_activated", None)`` or
    ``("unknown", reason)``.
    """
    if any(isinstance(row, dict) and row.get("event") == "workspace.restored"
           for row in archive.get("audit") or []):
        return "excluded", None
    created = moment(archive.get("created_at"))
    if created is None:
        return "unknown", CREATION_NOT_RECORDED
    end = created + ACTIVATION_WINDOW
    if end > now:
        return "excluded", None
    if not any(created <= stamp < end for stamp in _stamps(archive, ("state.saved",))):
        return "excluded", None
    body = _state_at_window_end(archive, end)
    if body is None:
        return "unknown", "the state at the end of the window is no longer retained"
    legs = [flight for flight in body.get("flights") or [] if counts_toward_activation(flight)]
    return ("activated" if len(legs) >= ACTIVATION_LEGS else "not_activated"), None


def onboarding_activation(archives, now=None):
    """Metric 1: new empty archives that recorded ten confirmed or flown legs in the window.

    An archive counts in the denominator when it was created empty, made at
    least one save or import attempt inside the window and its window has
    closed.  A restored archive, one whose window is still open and one that
    made no attempt are in neither number.  A measured result also carries
    ``legs``, the breakdown of the legs counted at the end of the window.
    """
    now = now or dt.datetime.now(dt.timezone.utc)
    activated = decided = 0
    reasons = []
    legs = {"confirmedOrEvidenced": 0, "flownOnly": 0, "excludedDisputed": 0, "confirmedNotFlown": 0}
    for archive in archives:
        outcome, reason, body = _evaluate(archive, now)
        if outcome == "activated":
            activated += 1
        elif outcome != "not_activated":
            if reason and reason not in reasons:
                reasons.append(reason)
            continue
        decided += 1
        for name, count in leg_breakdown(body.get("flights") or []).items():
            legs[name] += count
    if reasons:
        return unmeasured("; ".join(reasons))
    if not decided:
        return unmeasured("no new empty archive made a save or import attempt inside a closed "
                          "24-hour window")
    return dict(measured(activated, decided), legs=legs)


def manual_corrections(states):
    """Metric 3: proposed field changes the traveller corrected before or instead of accepting."""
    proposed = corrected = 0
    for state in states:
        for change_set in (state or {}).get("changeSets") or []:
            if not isinstance(change_set, dict) or change_set.get("status") not in DECIDED_CHANGE_SETS:
                continue
            whole = change_set.get("status") == "rejected"
            for item in change_set.get("items") or []:
                changes = item.get("changes") or [] if isinstance(item, dict) else []
                rejected = whole or (isinstance(item, dict) and item.get("status") == "rejected")
                for change in changes:
                    proposed += 1
                    if rejected or (isinstance(change, dict) and change.get("edited") is True):
                        corrected += 1
    if not proposed:
        return unmeasured("no field change has been applied or rejected yet")
    return measured(corrected, proposed)


def offer_revalidation():
    """Metric 4: unmeasured while no offer provider is configured."""
    return unmeasured("no offer provider is configured, so no revalidation outcome is recorded; "
                      "#77 shipped provider-neutral plumbing only")


def notification_precision():
    """Metric 5: unmeasured while the node records no delivery or feedback."""
    return unmeasured("the node records no notification delivery or feedback; #78 is open")


def _count(value):
    """A non-negative integer, or None when the value is not one."""
    return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else None


def _load(text, name, command):
    """A report body, or the unmeasured metric that stands in for it."""
    if text is None:
        return None, unmeasured("the %s report is missing; run: %s" % (name, command))
    try:
        body = json.loads(text)
    except (TypeError, ValueError):
        body = None
    if not isinstance(body, dict):
        return None, unmeasured("the %s report is not a valid report; run: %s" % (name, command))
    return body, None


def verification_precision(text, fixture_sha256):
    """Metric 2: how often an accepted verification answer named the truth."""
    body, failure = _load(text, "verification", VERIFY_COMMAND)
    if failure:
        return failure
    fixture = body.get("fixture")
    if not isinstance(fixture, dict) or not fixture.get("sha256"):
        return unmeasured("the verification report does not name its fixture; run: " + VERIFY_COMMAND)
    if not fixture_sha256 or fixture.get("sha256") != fixture_sha256:
        return unmeasured("the verification report was measured from a different fixture than this "
                          "checkout holds; run: " + VERIFY_COMMAND)
    identity = (body.get("shipped") or {}).get("identity")
    identity = identity if isinstance(identity, dict) else {}
    named, correct = _count(identity.get("named")), _count(identity.get("correct"))
    bound = identity.get("lowerBound")
    if (named is None or correct is None or not named or correct > named
            or not isinstance(bound, (int, float)) or isinstance(bound, bool)):
        return unmeasured("the verification report carries no identity precision; run: " + VERIFY_COMMAND)
    matched, resolvable = _count(identity.get("matched")), _count(identity.get("resolvable"))
    if matched is None or resolvable is None or matched > resolvable:
        return unmeasured("the verification report carries no coverage; run: " + VERIFY_COMMAND)
    coverage = (measured(matched, resolvable) if resolvable
                else unmeasured("no case in the fixture was resolvable"))
    return dict(measured(correct, named), lowerBound=bound, coverage=coverage)


def first_visit_and_mobile(text):
    """Metric 7: the first-visit bundle, and the cold mobile visit when it was collected.

    The bundle has no denominator: ``value`` is its gzip size in bytes.  The
    mobile profile is a measurement of its own; without a ``--mobile`` run it
    is unmeasured and its reason names the command.
    """
    body, failure = _load(text, "performance", PERF_COMMAND)
    if failure:
        return failure
    if body.get("format") != PERF_FORMAT:
        return unmeasured("the performance report is not an %s report; run: %s" % (PERF_FORMAT, PERF_COMMAND))
    first = body.get("firstVisit")
    first = first if isinstance(first, dict) else {}
    sizes = {name: _count(first.get(name)) for name in ("gzipBytes", "rawBytes", "files", "budgetBytes")}
    if any(value is None for value in sizes.values()):
        return unmeasured("the performance report carries no first-visit bundle; run: " + PERF_COMMAND)
    result = {"status": MEASURED, "value": sizes["gzipBytes"], "numerator": None, "denominator": None,
              "reason": None, "firstVisit": sizes}
    mobile = body.get("mobile")
    if mobile is None:
        result["mobile"] = unmeasured("the mobile profile was not collected; run: " + PERF_COMMAND)
        return result
    runs = mobile.get("rawRuns") if isinstance(mobile, dict) else None
    p75 = mobile.get("p75") if isinstance(mobile, dict) else None
    valid = (isinstance(mobile, dict) and _count(mobile.get("runs")) == len(runs or [])
             and isinstance(runs, list) and runs
             and all(isinstance(run, dict) and all(_number(run.get(key)) is not None or run.get(key) is None
                                                    for key in ("fcpMs", "atlasBuildMs")) for run in runs)
             and isinstance(p75, dict) and all(key in p75 for key in ("fcpMs", "atlasBuildMs")))
    if not valid:
        return unmeasured("the performance report carries no valid mobile profile; run: " + PERF_COMMAND)
    result["mobile"] = dict({"status": MEASURED, "reason": None, "value": p75.get("fcpMs")},
                            **{name: mobile.get(name) for name in MOBILE_FIELDS})
    return result


def _number(value):
    return value if isinstance(value, (int, float)) and not isinstance(value, bool) else None
