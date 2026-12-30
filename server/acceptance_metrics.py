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
# Retention deletes rows and never rewrites them: when the rows that would
# decide an archive are gone, the archive is unmeasurable and says so.
AUDIT_PRUNED = "audit rows from the activation window are no longer retained"
RESTORED_ARCHIVE = ("archive restored from a backup, so it is not counted "
                     "as created empty")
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

# Metric 6.  The figures come from the provider ledger of #263, over all
# time.  The rule is a proposed default on #137 pending the Owner's sign-off.
TASK_STATUSES = ("pending", "running", "succeeded", "failed", "skipped")
TERMINAL_TASK_STATUSES = ("succeeded", "failed", "skipped")
COST_WINDOW = "all-time"
NO_RECORDED_CALL = "no terminal workflow task with a recorded provider call"
READ_ERRORS = {"source_unreadable": "a provider ledger could not be read",
               "source_missing": "a provider ledger is missing",
               "usage_table_missing": "a provider ledger has no usage table"}
# Metric 6.  The one reason for a node whose active workspace set could not be read.
ACTIVE_SET_UNREADABLE = "the node's active workspace set could not be read"
UNKNOWN_WORKSPACE_BUCKET = "callsWithUnknownWorkspaceState"
ROW_BUCKETS = ("excludedNonTerminalCalls", "unattributedCalls", "callsOutsideWorkflowTasks")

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
    ``flown`` is a leg that flew with an ``unconfirmed`` or missing
    experience, ``disputed`` is a leg somebody disputed, and ``unconfirmed``
    is every other record.  A missing ``experience`` is never read as
    confirmed.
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

    ``confirmedOrEvidenced`` and ``flownUnconfirmed`` are the two counted groups and
    add up to the count.  ``confirmedNotFlown`` is the part of the first
    group whose status is not ``flown`` and ``excludedDisputed`` the legs the
    rule leaves out; both are reported so an open point stays visible.
    """
    legs = {"confirmedOrEvidenced": 0, "flownUnconfirmed": 0, "excludedDisputed": 0, "confirmedNotFlown": 0}
    for flight in flights:
        kind = leg_class(flight)
        if kind == "experience":
            legs["confirmedOrEvidenced"] += 1
            if flight.get("status") != FLYING_STATUS:
                legs["confirmedNotFlown"] += 1
        elif kind == "flown":
            legs["flownUnconfirmed"] += 1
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

    ``archive`` holds ``created_at`` (the creation stamp, or None), ``restored_at``
    (the time of the last successful restore, or None), ``audit``
    (its audit rows, each with ``event`` and ``created``), ``state`` (its
    current state body), ``snapshots`` (its retained snapshots, each with
    ``id``, ``created`` and ``body``) and ``audit_oldest_retained`` (the stamp
    of the oldest audit row a retention prune kept, or None when nothing was
    pruned).  The answer is ``("excluded", None)``, ``("activated", None)``,
    ``("not_activated", None)`` or ``("unknown", reason)``.
    """
    if archive.get("restored_at"):
        return "unknown", RESTORED_ARCHIVE
    created = moment(archive.get("created_at"))
    if created is None:
        return "unknown", CREATION_NOT_RECORDED
    end = created + ACTIVATION_WINDOW
    if end > now:
        return "excluded", None
    # A prune keeps the newest rows, so rows from the start of the window are
    # gone exactly when the oldest retained row is newer than the creation
    # stamp.  Counting what is left would turn an unmeasurable archive into a
    # decision, so the archive answers unknown instead.
    oldest = moment(archive.get("audit_oldest_retained"))
    if oldest is not None and oldest > created:
        return "unknown", AUDIT_PRUNED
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
    made no attempt are in neither number; one whose creation time is unknown
    makes the metric unmeasured.  A measured result also carries
    ``legs``, the breakdown of the legs counted at the end of the window.
    """
    now = now or dt.datetime.now(dt.timezone.utc)
    activated = decided = 0
    reasons = []
    legs = {"confirmedOrEvidenced": 0, "flownUnconfirmed": 0, "excludedDisputed": 0, "confirmedNotFlown": 0}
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


def _tally(rows):
    """Count provider calls by what the ledger says about their cost."""
    return {"calls": len(rows),
            "pricedCalls": sum(1 for row in rows
                               if row.get("outcome") == "called" and row.get("cost_status") == "known"),
            "unpricedCalls": sum(1 for row in rows if row.get("cost_status") != "known"),
            "refusedCalls": sum(1 for row in rows if row.get("outcome") != "called")}


def _task_cost(rows):
    """The cost of one terminal task: ``(minor units, currency, reason)``.

    A refused call whose cost status is known never left the node and costs
    nothing.  A task is unknown when one of its calls is unpriced, when its
    only rows are refused calls with an unknown cost status, or when its
    priced calls name more than one currency; the reason is then set and the
    cost is None.
    """
    called = [row for row in rows if row.get("outcome") == "called"]
    unpriced = [row for row in called if row.get("cost_status") != "known"]
    if not called:
        unpriced += [row for row in rows if row.get("outcome") != "called"
                     and row.get("cost_status") != "known"]
    if unpriced:
        reasons = sorted({str(row.get("reason") or "cost not recorded") for row in unpriced})
        return None, None, "; ".join(reasons)
    currencies = sorted({row["currency"] for row in called if row.get("currency")})
    if len(currencies) > 1:
        return None, None, "mixed_currencies"
    return (sum(int(row.get("cost_minor") or 0) for row in called),
            currencies[0] if currencies else None, None)


def _cost_figure(status, value, reason, currency, tally, tasks):
    return dict({"status": status, "value": value, "reason": reason, "currency": currency,
                 "tasks": tasks}, **tally)


def _sum_tallies(tallies):
    return {name: sum(tally[name] for tally in tallies) for name in ("calls", "pricedCalls",
                                                                      "unpricedCalls", "refusedCalls")}


def provider_cost(sources, carried_rows=(), active_set_unreadable=False):
    """Metric 6: what the external providers charged, per workspace and for the node.

    ``sources`` has one entry per workspace database read: ``rows`` (its
    provider usage rows) and ``tasks`` (a mapping of ``(run_id, task_key)``
    to the task status), or ``error`` (a key of ``READ_ERRORS``) when the
    database could not be read.  ``carried_rows`` are the usage rows set
    aside, each with ``source_workspace``: ``deleted`` for a row of a
    workspace the node no longer lists as active, ``unknown`` for a row of a
    workspace whose state the node could not read.  The latter are counted
    under ``callsWithUnknownWorkspaceState`` and never called deleted.

    ``active_set_unreadable`` is set when the node's control database is one
    of its paths and its records could not be read; the node value is then
    ``unknown`` with one static reason, as it is when any row was set aside
    as unknown, and never a number.

    A figure is numeric only when every included task has a known cost in
    one currency; otherwise it is ``unknown`` or, with no included task,
    ``unmeasured``.  Nothing is emitted that names a workspace, a traveller,
    a run or a task: the per-workspace figures are a list in the order of
    ``sources``.
    """
    workspaces = []
    buckets = {name: _tally([]) for name in ROW_BUCKETS}
    buckets["tasksWithoutRecordedCalls"] = {"tasks": 0}
    buckets[UNKNOWN_WORKSPACE_BUCKET] = _tally([])
    carried = {}
    for row in carried_rows or []:
        if row.get("source_workspace") == "unknown":
            for name, value in _tally([row]).items():
                buckets[UNKNOWN_WORKSPACE_BUCKET][name] += value
            continue
        carried.setdefault(str(row.get("source_workspace")), []).append(row)
    read_errors, blocked, numeric = [], [], []
    idle = False
    tallies, included_total = [], 0
    for source in sources:
        if source.get("error"):
            reason = READ_ERRORS.get(source["error"], READ_ERRORS["source_unreadable"])
            read_errors.append(source["error"])
            workspaces.append(_cost_figure(UNKNOWN, None, reason, None, _tally([]), 0))
            tallies.append(_tally([]))
            continue
        tasks = source.get("tasks") or {}
        attributed = {}
        for row in source.get("rows") or []:
            status = tasks.get((row.get("run_id"), row.get("task_key"))) if row.get("task_key") else None
            if not row.get("task_key"):
                bucket = "callsOutsideWorkflowTasks"
            elif status not in TASK_STATUSES:
                bucket = "unattributedCalls"
            elif status not in TERMINAL_TASK_STATUSES:
                bucket = "excludedNonTerminalCalls"
            else:
                attributed.setdefault((row.get("run_id"), row.get("task_key")), []).append(row)
                continue
            for name, value in _tally([row]).items():
                buckets[bucket][name] += value
        tasks_cost = [_task_cost(rows) + (rows,) for rows in attributed.values()]
        buckets["tasksWithoutRecordedCalls"]["tasks"] += sum(
            1 for key, status in tasks.items()
            if status in TERMINAL_TASK_STATUSES and key not in attributed)
        tally = _tally([row for part in tasks_cost for row in part[3]])
        tallies.append(tally)
        included_total += len(tasks_cost)
        if not tasks_cost:
            idle = True
            workspaces.append(_cost_figure(UNMEASURED, None, NO_RECORDED_CALL, None, tally, 0))
            continue
        reasons = sorted({part[2] for part in tasks_cost if part[2]})
        currencies = sorted({part[1] for part in tasks_cost if part[1] is not None})
        if reasons or len(currencies) > 1:
            reason = "; ".join(reasons) if reasons else "mixed_currencies"
            blocked.append(reason)
            workspaces.append(_cost_figure(UNKNOWN, None, reason, None, tally, len(tasks_cost)))
            continue
        cost = sum(part[0] for part in tasks_cost)
        currency = currencies[0] if currencies else None
        numeric.append((cost, currency))
        workspaces.append(_cost_figure(MEASURED, cost, None, currency, tally, len(tasks_cost)))
    buckets["carriedFromDeletedWorkspaces"] = [
        dict({"workspaceState": "deleted"}, **_tally(rows)) for key, rows in sorted(carried.items())]
    total = _sum_tallies(tallies)
    if active_set_unreadable or buckets[UNKNOWN_WORKSPACE_BUCKET]["calls"]:
        node = _cost_figure(UNKNOWN, None, ACTIVE_SET_UNREADABLE, None, total, included_total)
    elif read_errors:
        node = _cost_figure(UNKNOWN, None, READ_ERRORS.get(read_errors[0], READ_ERRORS["source_unreadable"]),
                            None, total, included_total)
    elif blocked:
        node = _cost_figure(UNKNOWN, None, "; ".join(sorted(set(blocked))), None, total, included_total)
    elif not numeric:
        node = _cost_figure(UNMEASURED, None, NO_RECORDED_CALL, None, total, included_total)
    elif len({currency for cost, currency in numeric if currency is not None}) > 1:
        node = _cost_figure(UNKNOWN, None, "mixed_currencies", None, total, included_total)
    else:
        currencies = {currency for cost, currency in numeric if currency is not None}
        node = _cost_figure(MEASURED, sum(cost for cost, currency in numeric),
                            None, sorted(currencies)[0] if currencies else None, total, included_total)
    return {"window": COST_WINDOW, "externalProviderCost": node, "workspaces": workspaces, "buckets": buckets}
