"""The pending sign-in state of the GitHub flow, kept in the control database.

``github_auth.StateStore`` holds the pending authorization requests of one
process, so a node that uses it must be one process and a restart strands every
sign-in that is in flight. This module keeps the same records in the control
database, so any process that opens that database can complete a sign-in
another process started, and a restart does not strand one.

What a row holds: the SHA-256 digest of the ``state``, the SHA-256 digest of
the browser nonce, the PKCE verifier, the issuing client, the issue and expiry
times and the flow's own fields (``intent``, and the workspace, member and
session a link was started from). The state and the nonce are never stored as
they are: the state travels through the provider and back in a URL and the
nonce is a cookie value, so the database holds no value that appears in
either. The verifier has to be recoverable — it is what the code exchange
needs — and it lives here for at most the TTL. No access token, client secret,
authorization code or traveller data is ever written.

``consume`` deletes the row before it checks anything, exactly as the
in-memory store pops its record first: a state is single-use, and a replay or a
wrong nonce destroys it. The read and the delete are one ``BEGIN IMMEDIATE``
transaction, so two processes racing for one state cannot both win it.

Author: HugoXK. Python standard library only.
"""
import contextlib
import hashlib
import json
import secrets
import threading
import time

from github_auth import MAX_PENDING, MAX_PENDING_PER_CLIENT, STATE_TTL, GitHubError, challenge_for

TABLE = "oauth_states"

# Additive: the table is created on the control database a node already has,
# an older build never reads it, and no archive version changes.
SCHEMA = (
    "CREATE TABLE IF NOT EXISTS oauth_states("
    "state_hash TEXT PRIMARY KEY, owner TEXT, nonce_hash TEXT NOT NULL,"
    "verifier TEXT NOT NULL, issued REAL NOT NULL, expires REAL NOT NULL,"
    "fields TEXT NOT NULL DEFAULT '{}')",
    "CREATE INDEX IF NOT EXISTS oauth_states_expiry ON oauth_states(expires)",
    "CREATE INDEX IF NOT EXISTS oauth_states_owner ON oauth_states(owner)",
)


def _digest(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


class DurableStateStore:
    """Pending authorization requests in the control database.

    The bounds are the ones the in-memory store enforces: a client may hold
    only ``owner_capacity`` requests at a time, and when the total reaches
    ``capacity`` the oldest request loses its place instead of the newest being
    refused. Both are counted inside one write transaction, so the bounds hold
    across every process that shares the database.

    A row carries its own expiry, so a process with a different ``ttl``
    configuration still honours the deadline the issuing process wrote. Expired
    rows are deleted by ``issue`` every ``sweep_every`` issues (1 = every
    issue, which is what the in-memory store does); a node that issues nothing
    keeps at most ``capacity`` expired rows until its next issue, and
    ``consume`` refuses them meanwhile.
    """

    def __init__(self, db, lock=None, clock=None, ttl=STATE_TTL, capacity=MAX_PENDING,
                 owner_capacity=MAX_PENDING_PER_CLIENT, sweep_every=1):
        self.db = db
        self.lock = lock if lock is not None else threading.RLock()
        # A wall clock: another process reads these rows, and a monotonic
        # reading of this process means nothing there.
        self.clock = clock or time.time
        self.ttl = float(ttl)
        self.capacity = int(capacity)
        self.owner_capacity = int(owner_capacity)
        self.sweep_every = max(1, int(sweep_every))
        self._issues = 0
        with self.lock:
            for statement in SCHEMA:
                self.db.execute(statement)

    @contextlib.contextmanager
    def _write(self):
        """One write transaction, serialised with the other writers of this database."""
        self.lock.acquire()
        try:
            self.db.execute("BEGIN IMMEDIATE")
            try:
                yield
            except BaseException:
                self.db.execute("ROLLBACK")
                raise
            else:
                self.db.execute("COMMIT")
        finally:
            self.lock.release()

    def sweep(self, now=None):
        """Delete every row that has expired; return how many went."""
        moment = self.clock() if now is None else now
        with self.lock:
            return self.db.execute("DELETE FROM oauth_states WHERE expires<?", (moment,)).rowcount

    def issue(self, owner=None, **fields):
        now = self.clock()
        record = dict(fields, owner=owner, nonce=secrets.token_urlsafe(24),
                      verifier=secrets.token_urlsafe(48), issued=now)
        record["challenge"] = challenge_for(record["verifier"])
        state = secrets.token_urlsafe(24)
        with self.lock:
            if self._issues % self.sweep_every == 0:
                self.sweep(now)
            self._issues += 1
            with self._write():
                if owner is not None:
                    mine = self.db.execute("SELECT COUNT(*) FROM oauth_states WHERE owner=?",
                                           (owner,)).fetchone()[0]
                    if mine >= self.owner_capacity:
                        raise GitHubError("too_many_pending",
                                          "Too many sign-in attempts are pending; try again shortly", 429)
                total = self.db.execute("SELECT COUNT(*) FROM oauth_states").fetchone()[0]
                if total >= self.capacity:
                    self.db.execute(
                        "DELETE FROM oauth_states WHERE state_hash IN (SELECT state_hash FROM oauth_states "
                        "ORDER BY issued,rowid LIMIT ?)", (total - self.capacity + 1,))
                self.db.execute(
                    "INSERT INTO oauth_states(state_hash,owner,nonce_hash,verifier,issued,expires,fields) "
                    "VALUES(?,?,?,?,?,?,?)",
                    (_digest(state), owner, _digest(record["nonce"]), record["verifier"], now, now + self.ttl,
                     json.dumps(fields, ensure_ascii=False, sort_keys=True)))
        return state, record

    def consume(self, state, nonce):
        """Return the record once; None when unknown, expired or not this browser's.

        The record carries the flow's own fields, the verifier, the owner and
        the issue time. It carries neither the nonce nor the challenge: the row
        never held the first, and nothing needs the second once the
        authorization request has been made.
        """
        key = _digest(state) if isinstance(state, str) else None
        row = None
        with self._write():
            if key is not None:
                row = self.db.execute(
                    "SELECT owner,nonce_hash,verifier,issued,expires,fields FROM oauth_states "
                    "WHERE state_hash=?", (key,)).fetchone()
                if row is not None:
                    self.db.execute("DELETE FROM oauth_states WHERE state_hash=?", (key,))
        if row is None or self.clock() > row[4]:
            return None
        if not isinstance(nonce, str) or not secrets.compare_digest(row[1], _digest(nonce)):
            return None
        record = json.loads(row[5]) if row[5] else {}
        record.update(owner=row[0], verifier=row[2], issued=row[3])
        return record

    def discard(self, state):
        """Drop a pending request the provider aborted, without checking the nonce."""
        key = _digest(state) if isinstance(state, str) else None
        if key is None:
            return False
        with self._write():
            return self.db.execute("DELETE FROM oauth_states WHERE state_hash=?", (key,)).rowcount == 1

    def pending(self):
        with self.lock:
            return int(self.db.execute("SELECT COUNT(*) FROM oauth_states").fetchone()[0])
