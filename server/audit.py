"""What an audit row may say, who it may name, and how long it may stay.

Two tables record what happened on a node: the control database's ``audit``
(identity, sessions, invites, operator actions) and each workspace database's
``audit`` (saves, merges, publishes, billing). This module is the one place
that decides what the additive columns of a row may carry, so the two tables
cannot drift apart:

* a vocabulary — an actor is one of a few kinds with an opaque id, a target is
  a kind with an opaque id, and an outcome is ``ok``, ``denied`` or ``failed``;
* a detail cleaner for the workspace table — allow-listed keys, scalars only,
  never a value shaped like a token, so a row cannot become a copy of a ledger
  row, a note or a secret;
* a retention policy read from the environment, and a prune that keeps the
  newest rows;
* the context of the request being served, so a row can name the request id
  and the actor without every call site having to pass them.

A row written before this module existed carries no outcome: a reader gets
``None`` (unknown), never ``ok``. Nothing here is a traveller's data and
nothing leaves the node.

Author: HugoXK. Python standard library only.
"""

import datetime as dt
import json
import os
import re
import threading

FORMAT = 1

# Who acted. A member is a workspace member id, an operator is the label of an
# operator credential, a session is a session id, `local` is the single user of
# a node without the identity layer and `system` is the node itself.
ACTOR_KINDS = ("member", "operator", "session", "system", "local")

# What was acted on. A target kind is a vocabulary, never a caller-supplied
# string, and the id is an opaque identifier of that kind.
TARGET_KINDS = ("admin", "artefact", "audit", "block", "budget", "follow", "history", "identity", "invite",
                "invoice", "key", "member", "passport", "plan", "profile", "report", "route",
                "schema", "session", "share", "state", "sync", "tool", "workspace")

OUTCOMES = ("ok", "denied", "failed")

# The only keys a workspace row's detail may carry. A value is a scalar,
# truncated, and refused when it is shaped like a token.
DETAIL_KEYS = frozenset({
    "applied", "auth", "bytes", "changed", "code", "conflicts", "count", "export", "kind",
    "login", "operator", "plan", "provider", "reason", "required", "role", "route",
    "session", "skipped", "status", "via", "workspace",
})

MAX_ID = 80
MAX_VALUE = 80
MAX_DETAIL_KEYS = 12

# A refused caller can repeat a refusal without bound; the rows that say so are
# capped so a refusal cannot become the growth of the table. Rows that record
# what happened are never touched by this cap.
MAX_DENIED_ROWS = 1000

# How often a retention prune runs, counted in rows written.
PRUNE_EVERY = 256

# The most rows one export answers with.
EXPORT_MAX_ROWS = 5000

_ID = re.compile(r"^[A-Za-z0-9_.:@+-]{1,%d}$" % MAX_ID)
_KIND = re.compile(r"^[a-z][a-z0-9_]{0,23}$")

# The node's own secret shapes: a session, invite, peer or bootstrap token. A
# value that contains one of these is refused outright rather than truncated,
# because a truncated token is still a token.
_TOKEN_MARKERS = ("aer1", "bootstrap-")


def token_shaped(value):
    """Whether a value carries something shaped like one of the node's secrets."""
    return any(marker in value for marker in _TOKEN_MARKERS)


def clean_id(value):
    """An opaque identifier, or ``None`` when the value is not one."""
    if not isinstance(value, str) or token_shaped(value) or not _ID.match(value):
        return None
    return value


def clean_kind(value, allowed):
    """One of a fixed vocabulary, or ``None``."""
    if not isinstance(value, str) or value not in allowed or not _KIND.match(value):
        return None
    return value


def clean_actor(kind, ident=None):
    """``(kind, id)`` for a valid actor, or ``None``."""
    kind = clean_kind(kind, ACTOR_KINDS)
    if kind is None:
        return None
    if kind in ("system", "local"):
        return (kind, None)
    ident = clean_id(ident)
    if ident is None:
        return None
    return (kind, ident)


def clean_target(kind, ident=None):
    """``(kind, id)`` for a valid target, or ``None``. An id is optional."""
    kind = clean_kind(kind, TARGET_KINDS)
    if kind is None:
        return None
    if ident is None:
        return (kind, None)
    return (kind, clean_id(ident))


def clean_outcome(value):
    """One of the three outcomes, or ``None`` — which a reader shows as unknown."""
    return value if isinstance(value, str) and value in OUTCOMES else None


def clean_detail(detail):
    """An allow-listed, scalar-only, token-free copy of a detail object.

    A key that is not allow-listed, a value that is not a scalar and a value
    shaped like a token are all dropped; what is left is what the row stores.
    """
    if not isinstance(detail, dict):
        return {}
    clean = {}
    for key in sorted(detail):
        if len(clean) >= MAX_DETAIL_KEYS:
            break
        if key not in DETAIL_KEYS:
            continue
        value = detail[key]
        if isinstance(value, bool):
            clean[key] = value
        elif isinstance(value, (int, float)):
            clean[key] = value
        elif isinstance(value, str):
            if token_shaped(value):
                continue
            clean[key] = value[:MAX_VALUE]
    return clean


def detail_json(detail):
    """The detail a workspace row stores, as the text the column holds."""
    return json.dumps(clean_detail(detail), ensure_ascii=False, sort_keys=True)


def outcome_for(error):
    """The outcome an attempt that did not happen is recorded with, and a code.

    A refusal the node decided (a 4xx status) is ``denied``; anything else that
    stopped the attempt is ``failed``. The code is the error's own code when it
    has one, and otherwise the name of its class — never its message, which may
    quote what a caller sent.
    """
    status = getattr(error, "status", None)
    outcome = "denied" if isinstance(status, int) and not isinstance(status, bool) and 400 <= status < 500 \
        else "failed"
    code = getattr(error, "code", None)
    if not isinstance(code, str) or not code:
        details = getattr(error, "details", None)
        code = details.get("code") if isinstance(details, dict) else None
    if not isinstance(code, str) or not code or token_shaped(code):
        code = type(error).__name__
    return outcome, code[:MAX_VALUE]


class Policy:
    """How many rows a table keeps, and for how long.

    ``0`` means the node keeps everything, which is what a node does today: a
    retention period is a decision the maintainer has not taken, so the default
    deletes nothing.
    """

    def __init__(self, max_rows=0, max_age_days=0):
        for name, value in (("max_rows", max_rows), ("max_age_days", max_age_days)):
            if isinstance(value, bool) or not isinstance(value, int) or value < 0:
                raise ValueError("%s must be a whole number of at least 0" % name)
        self.max_rows = max_rows
        self.max_age_days = max_age_days

    @property
    def bounded(self):
        """Whether this policy deletes anything at all."""
        return bool(self.max_rows or self.max_age_days)

    def prune(self, connection, table="audit", *, now=None):
        """Delete what the policy no longer keeps; return how many rows went.

        The newest rows are the ones kept: a prune never removes a row while an
        older one survives.
        """
        if table != "audit":
            raise ValueError("only the audit table is pruned")
        if not self.bounded:
            return 0
        deleted = 0
        if self.max_age_days:
            moment = now or dt.datetime.now(dt.timezone.utc)
            cutoff = (moment - dt.timedelta(days=self.max_age_days)).isoformat()
            deleted += max(0, connection.execute("DELETE FROM audit WHERE created < ?", (cutoff,)).rowcount)
        if self.max_rows:
            total = connection.execute("SELECT COUNT(*) FROM audit").fetchone()[0]
            if total > self.max_rows:
                deleted += max(0, connection.execute(
                    "DELETE FROM audit WHERE id IN (SELECT id FROM audit ORDER BY id LIMIT ?)",
                    (total - self.max_rows,)).rowcount)
        return deleted

    def __eq__(self, other):
        return (isinstance(other, Policy) and other.max_rows == self.max_rows
                and other.max_age_days == self.max_age_days)

    def __repr__(self):
        return "Policy(max_rows=%d, max_age_days=%d)" % (self.max_rows, self.max_age_days)


def _whole(raw, name):
    raw = (raw or "").strip()
    if not raw:
        return 0
    try:
        value = int(raw)
    except ValueError:
        raise SystemExit("%s must be a whole number" % name)
    if value < 0:
        raise SystemExit("%s must not be negative" % name)
    return value


def from_env(environment=None):
    """The policy the environment asks for; a value the node cannot use is a refusal."""
    env = os.environ if environment is None else environment
    return Policy(_whole(env.get("AERION_AUDIT_MAX_ROWS", ""), "AERION_AUDIT_MAX_ROWS"),
                  _whole(env.get("AERION_AUDIT_MAX_AGE_DAYS", ""), "AERION_AUDIT_MAX_AGE_DAYS"))


_local = threading.local()


def begin_request(request_id=None):
    """Start a request's context: its id, and no actor until one authenticates."""
    _local.request_id = clean_id(request_id)
    _local.actor = None


def set_actor(kind, ident=None):
    """Remember who is acting for the rest of this request."""
    actor = clean_actor(kind, ident)
    if actor is not None:
        _local.actor = actor


def current():
    """The request id and the actor of the request being served, or ``None``s."""
    return {"requestId": getattr(_local, "request_id", None), "actor": getattr(_local, "actor", None)}


def clear():
    """Forget the context, so a thread that outlives a request names nobody."""
    _local.request_id = None
    _local.actor = None


def columns(actor=None, target=None, outcome="ok", request_id=None):
    """The additive columns one row carries, cleaned.

    An actor that is not given is the actor of the request being served; a
    request id that is not given is that request's own. What cannot be cleaned
    is stored as ``None``, which a reader shows as unknown.
    """
    context = current()
    if actor is None:
        actor = context["actor"]
    if request_id is None:
        request_id = context["requestId"]
    actor = clean_actor(*actor) if actor else None
    target = clean_target(*target) if target else None
    return {
        "actor_kind": actor[0] if actor else None,
        "actor_id": actor[1] if actor else None,
        "target_kind": target[0] if target else None,
        "target_id": target[1] if target else None,
        "outcome": clean_outcome(outcome),
        "request_id": clean_id(request_id) if request_id else None,
    }
