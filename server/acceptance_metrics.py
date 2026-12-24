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

MEASURED = "measured"
UNMEASURED = "unmeasured"
UNKNOWN = "unknown"

# Metric 1.  The Owner decided the session boundary (2026-12-19) and what a
# flight leg is (2026-12-24): ten legs the traveller confirmed or that flew.
ACTIVATION_WINDOW = dt.timedelta(hours=24)
ACTIVATION_LEGS = 10
# schema/archive.json derives the same rule in ``derived.statusFacts``: a
# flown or diverted leg is confirmed by the traveller, every other status is
# unconfirmed until an experience says otherwise.  ADR-0013 counts an
# experience when it is confirmed by the traveller or evidenced.
CONFIRMED_STATUSES = ("flown", "diverted")
CONFIRMED_EXPERIENCES = ("confirmed_by_traveller", "evidenced")
CREATION_NOT_RECORDED = "archive creation time not recorded"
# Every write that replaces the state body stores the body it replaced as a
# snapshot stamped with the time of the write, and keeps the last twenty.
SNAPSHOTED_EVENTS = ("state.saved", "sync.merged")
SNAPSHOTS_RETAINED = 20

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


def counts_toward_activation(flight):
    """Whether one ledger flight record is a confirmed or flown leg."""
    if not isinstance(flight, dict):
        return False
    return (flight.get("status") in CONFIRMED_STATUSES
            or flight.get("experience") in CONFIRMED_EXPERIENCES)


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
    made no attempt are in neither number.
    """
    now = now or dt.datetime.now(dt.timezone.utc)
    activated = decided = 0
    reasons = []
    for archive in archives:
        outcome, reason = activation_outcome(archive, now)
        if outcome == "activated":
            activated += 1
            decided += 1
        elif outcome == "not_activated":
            decided += 1
        elif reason and reason not in reasons:
            reasons.append(reason)
    if reasons:
        return unmeasured("; ".join(reasons))
    if not decided:
        return unmeasured("no new empty archive made a save or import attempt inside a closed "
                          "24-hour window")
    return measured(activated, decided)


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
