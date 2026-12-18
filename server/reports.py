"""The node's queue of data reports: what a traveller said is stale or wrong.

A report is exactly the five words the page built — the subject, the reason
code, the note, the cutoff of the data and the dataset it was read from — and
nothing else. No flight field, no identifier, no address, no session token and
no session id is stored: the queue says what was reported, never who reported
it. A report is never forwarded anywhere; it is read in the operator console
and nowhere else.

The queue lives in the node's control database, so it survives a tenant's
deletion and the operator reads one place. Triage appends to a report's
history and never deletes a row. The queue is bounded by refusing a new report
when the operator's backlog is full, or when the table reaches its size, and
never by dropping one.

Python standard library only.
"""

import contextlib
import datetime as dt
import hashlib
import re
import secrets
import threading

# The same four reasons the page offers, in the same order
# (src/domain/report.mjs, REPORT_REASONS). A reason the page cannot produce is
# refused, so a stored report is always one a traveller could have written.
REASONS = ("stale", "wrong", "missing", "artwork")
# What an operator may decide. A report arrives "open"; there is no way back
# to "open", because a decision is a record and not a state that can be erased.
DECISIONS = ("accepted", "rejected", "duplicate")
STATES = ("open",) + DECISIONS
# Exactly the five words the page builds, and nothing else. A body with any
# other key is refused rather than filtered: the queue stores what it was
# given, or it stores nothing.
PARTS = ("subject", "reason", "note", "asOf", "tier")
MAX_SUBJECT = 160
MAX_NOTE = 500
MAX_TIER = 40
MAX_DECISION_NOTE = 200
# The operator's backlog: reports waiting for a decision. Triaging one makes
# room for another, because the backlog is the operator's own work.
MAX_OPEN = 500
# The table's size, decided or not. A refusal, never a deletion.
MAX_REPORTS = 5000
MAX_LIMIT = 500

# Tab and newline may appear in a note; nothing else below the space
# character, and no DEL or C1 control, may appear anywhere.
CONTROL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f]")
LINE_BREAK = re.compile(r"[\n\t]")
AS_OF = re.compile(r"^\d{4}-\d{2}(-\d{2})?$")

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS reports(
  id TEXT PRIMARY KEY,
  subject TEXT NOT NULL,
  reason TEXT NOT NULL,
  note TEXT NOT NULL,
  as_of TEXT NOT NULL,
  tier TEXT NOT NULL,
  received TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  updated TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS reports_status ON reports(status, received);
CREATE TABLE IF NOT EXISTS report_events(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  report_id TEXT NOT NULL REFERENCES reports(id),
  status TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS report_events_report ON report_events(report_id, id);
"""


class ReportError(Exception):
    """A refusal the traveller or the operator can act on."""

    def __init__(self, message, status=400, code="report_invalid"):
        super().__init__(message)
        self.status = status
        self.code = code


def _text(value, name, maximum, minimum=0, single_line=False):
    if not isinstance(value, str):
        raise ReportError("Report %s must be text" % name)
    if len(value) < minimum or len(value) > maximum:
        raise ReportError("Report %s must be between %d and %d characters" % (name, minimum, maximum))
    if CONTROL.search(value) or (single_line and LINE_BREAK.search(value)):
        raise ReportError("Report %s contains control characters" % name)
    return value


def parts(body):
    """The five stored words of a report: checked, and returned unchanged.

    Nothing is trimmed or rewritten. What the page previewed is what the node
    keeps, so a receipt means the words were stored as they were shown.
    """
    if not isinstance(body, dict):
        raise ReportError("A report must be a JSON object")
    if set(body) != set(PARTS):
        raise ReportError("A report carries exactly subject, reason, note, asOf and tier")
    subject = _text(body["subject"], "subject", MAX_SUBJECT, minimum=1, single_line=True)
    if not subject.strip():
        raise ReportError("Report subject is required")
    reason = body["reason"]
    if reason not in REASONS:
        raise ReportError("Report reason must be one of %s" % ", ".join(REASONS))
    note = _text(body["note"], "note", MAX_NOTE)
    as_of = _text(body["asOf"], "asOf", 10, single_line=True)
    if as_of and not AS_OF.match(as_of):
        raise ReportError("Report asOf must be a date, or a year and month")
    tier = _text(body["tier"], "tier", MAX_TIER, single_line=True)
    return {"subject": subject, "reason": reason, "note": note, "asOf": as_of, "tier": tier}


def report_session_key(principal):
    """What the rate limiter counts against: a digest of the session id.

    The limiter keeps a key in memory for one window only. A digest means even
    that memory holds no session identifier, and the queue itself never learns
    which session filed a report.
    """
    session = (principal or {}).get("session") or {}
    return hashlib.sha256(("report:" + str(session.get("id", ""))).encode("utf-8")).hexdigest()


class ReportStore:
    """The queue: one table of reports, one table of the operator's decisions."""

    def __init__(self, db, lock=None, clock=None):
        self.db = db
        self.lock = lock or threading.RLock()
        self.clock = clock or (lambda: dt.datetime.now(dt.timezone.utc).isoformat())
        with self.lock:
            self.db.executescript(SCHEMA_SQL)

    @contextlib.contextmanager
    def _transaction(self):
        # The connection is shared with the control database's own writer, so
        # the caller's lock is held for the whole transaction.
        self.db.execute("BEGIN IMMEDIATE")
        try:
            yield
        except BaseException:
            self.db.execute("ROLLBACK")
            raise
        self.db.execute("COMMIT")

    def _row(self, row, history):
        return {"id": row["id"], "subject": row["subject"], "reason": row["reason"], "note": row["note"],
                "asOf": row["as_of"], "tier": row["tier"], "receivedAt": row["received"],
                "status": row["status"], "updatedAt": row["updated"], "history": history}

    def _history(self, idents):
        events = {ident: [] for ident in idents}
        if not idents:
            return events
        marks = ",".join("?" * len(idents))
        rows = self.db.execute(
            "SELECT report_id,status,note,at FROM report_events WHERE report_id IN (%s) ORDER BY id" % marks,
            tuple(idents)).fetchall()
        for row in rows:
            events[row["report_id"]].append({"at": row["at"], "status": row["status"], "note": row["note"]})
        return events

    def add(self, body):
        """Store one report and return its receipt: the id, the time, the state.

        `body` is the report as the page sent it, or the mapping `parts`
        returned for it: the check is the same and runs again either way, so a
        caller that never validated cannot store what the node would refuse.
        """
        values = parts(body)
        with self.lock, self._transaction():
            open_count = self.db.execute("SELECT COUNT(*) FROM reports WHERE status='open'").fetchone()[0]
            if open_count >= MAX_OPEN:
                raise ReportError("The queue of open reports is full", 409, "report_queue_full")
            stored = self.db.execute("SELECT COUNT(*) FROM reports").fetchone()[0]
            if stored >= MAX_REPORTS:
                raise ReportError("The report queue is full", 409, "report_queue_full")
            ident = "rp_" + secrets.token_hex(8)
            stamp = self.clock()
            self.db.execute(
                "INSERT INTO reports(id,subject,reason,note,as_of,tier,received,status,updated) "
                "VALUES(?,?,?,?,?,?,?,'open',?)",
                (ident, values["subject"], values["reason"], values["note"], values["asOf"],
                 values["tier"], stamp, stamp))
        return {"id": ident, "receivedAt": stamp, "status": "open"}

    def _counts(self):
        counts = dict.fromkeys(STATES, 0)
        for row in self.db.execute("SELECT status, COUNT(*) AS total FROM reports GROUP BY status"):
            if row["status"] in counts:
                counts[row["status"]] = int(row["total"])
        return counts

    def summary(self):
        """How many reports wait and how full the queue is: counts, never text.

        The console's overview carries this, so an operator sees the backlog
        without the node sending a traveller's words that nobody asked to read.
        """
        with self.lock:
            counts = self._counts()
        return {"open": counts["open"], "stored": sum(counts.values()),
                "maxOpen": MAX_OPEN, "max": MAX_REPORTS}

    def listing(self, status="", limit=100):
        """The operator's view: newest first, with counts and the queue's size."""
        if status not in ("",) + STATES:
            raise ReportError("Report status filter must be open, accepted, rejected or duplicate")
        try:
            limit = int(limit)
        except (TypeError, ValueError):
            raise ReportError("limit must be a whole number") from None
        limit = max(1, min(MAX_LIMIT, limit))
        with self.lock:
            counts = self._counts()
            rows = self.db.execute(
                "SELECT * FROM reports WHERE (?='' OR status=?) ORDER BY received DESC, id DESC LIMIT ?",
                (status, status, limit)).fetchall()
            history = self._history([row["id"] for row in rows])
        return {"reports": [self._row(row, history.get(row["id"], [])) for row in rows],
                "counts": counts,
                "capacity": {"open": counts["open"], "maxOpen": MAX_OPEN,
                             "stored": sum(counts.values()), "max": MAX_REPORTS}}

    def get(self, ident):
        with self.lock:
            row = self.db.execute("SELECT * FROM reports WHERE id=?", (ident,)).fetchone()
            if row is None:
                raise ReportError("Report not found", 404, "report_not_found")
            history = self._history([ident])
        return self._row(row, history.get(ident, []))

    def resolve(self, ident, status, note=""):
        """Record one decision on a report. Nothing is deleted, ever."""
        if status not in DECISIONS:
            raise ReportError("A report is resolved as accepted, rejected or duplicate")
        decision_note = _text("" if note is None else note, "decision note", MAX_DECISION_NOTE)
        with self.lock, self._transaction():
            row = self.db.execute("SELECT id FROM reports WHERE id=?", (ident,)).fetchone()
            if row is None:
                raise ReportError("Report not found", 404, "report_not_found")
            stamp = self.clock()
            self.db.execute("INSERT INTO report_events(report_id,status,note,at) VALUES(?,?,?,?)",
                            (ident, status, decision_note, stamp))
            self.db.execute("UPDATE reports SET status=?, updated=? WHERE id=?", (status, stamp, ident))
        return self.get(ident)
