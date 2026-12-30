"""Operator credential configuration, identity, scopes and failed attempts (#100, #381).

The Owner decision (2026-12-19 06:34Z) chose both token sources: a mode-checked
0600 token file as the rotation path, with ``AERION_ADMIN_TOKEN`` as the
fallback when no file is configured. The file is re-read on every admin request,
so adding a second token and then removing the first retires the old token
without a restart and without touching tenant sessions.

A file holds one token per non-empty, non-comment line. A line may be written
as ``<label>:<token>``; a bare token is the single identity ``operator``. Several
labelled tokens are allowed so two operators (or two tools) can be told apart in
audit entries and logs. Every token is at least 32 characters. A line may carry
one field after the token, ``scopes=<scope>[,<scope>…]``, which limits the
credential to part of ``/api/admin/*``; a line without it holds every scope,
which is what a node did before scopes existed. The token value itself is never
logged, audited or returned.

What the node keeps is a digest: the offered secret is hashed before it is
compared, so the comparison is over digests and nothing the node writes — no
file, no row, no log line — holds a secret. The control database records the
digest, its label, when it was created, when it expires and when it was revoked
(``operator_credentials``), and one audit row for creation, rotation, revocation
and expiry. A credential the record no longer honours is refused and says which
refusal it was: ``expired`` or ``revoked``. Removing a line revokes its secret
for good, so adding the same secret again does not bring it back; a secret the
source no longer holds is refused as ``revoked`` rather than as unknown,
because the record still knows it.

Failed admin attempts are counted in memory. When the operator sets
``AERION_ADMIN_FAILURE_THRESHOLD`` and a consecutive run reaches it, a single
``admin.failure.threshold`` log event is emitted and the latch is surfaced on
the admin overview. There is no built-in threshold: with the variable unset the
counter and failure log lines still work, but no threshold event fires. When the
operator also sets ``AERION_ADMIN_LOCKOUT_SECONDS``, that run closes the console
for that many seconds — every operator request is refused until the cooldown
ends — so a run of failures stops probing instead of only being logged. The
existing per-address rate limit is unchanged.

A file that is missing, unreadable, looser than 0600, not a regular file, owned
by another user, or has an invalid/duplicate/short token fails closed: at
startup it refuses to start, and during rotation the admin routes answer 503
instead of serving.
"""

import os
import re
import secrets
import stat
import threading
import time

from operator_credentials import ALL, digest, parse_scopes

TOKEN_MIN = 32
DEFAULT_LABEL = "operator"
UNIDENTIFIED = "unidentified"
LABEL_PATTERN = re.compile(r"^[A-Za-z0-9._-]{1,32}$")
MAX_FILE_BYTES = 65536


class AdminAuthError(Exception):
    """The operator token configuration is unusable; admin routes stay closed."""


class Credential:
    """One authenticated operator credential: its label, its scopes and its state."""

    __slots__ = ("label", "scopes", "state")

    def __init__(self, label, scopes, state="ok"):
        self.label = label
        self.scopes = scopes
        self.state = state

    def allows(self, scope):
        """Whether this credential may reach a route that needs ``scope``.

        A route the node does not serve needs no scope, so ``None`` is allowed:
        such a path is answered 404 whatever the credential holds.
        """
        return scope is None or scope in self.scopes


def _whole(raw, name):
    """A whole number of at least 1, or ``None`` when the variable is unset."""
    raw = (raw or "").strip()
    if not raw:
        return None
    try:
        value = int(raw)
    except ValueError:
        raise AdminAuthError("%s must be a whole number" % name)
    if value < 1:
        raise AdminAuthError("%s must be at least 1" % name)
    return value


def _threshold(raw):
    return _whole(raw, "AERION_ADMIN_FAILURE_THRESHOLD")


def _parse_credentials(text):
    """The credentials a token file holds: a label, a digest and a scope set.

    The secret itself never leaves this function: what the node keeps — in
    memory and in the control database — is its digest.
    """
    entries = []
    labels = set()
    values = set()
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if ":" in line:
            label, rest = line.split(":", 1)
            label, rest = label.strip(), rest.strip()
        else:
            label, rest = DEFAULT_LABEL, line
        # A token never contains whitespace, so everything after it is a field.
        fields = rest.split()
        if not fields:
            raise AdminAuthError("operator token line has no token")
        token, options = fields[0], fields[1:]
        scopes = ALL
        for option in options:
            key, separator, value = option.partition("=")
            if key != "scopes" or not separator:
                raise AdminAuthError("operator token line has an unknown field")
            if scopes is not ALL:
                raise AdminAuthError("operator token line repeats the scopes field")
            try:
                scopes = parse_scopes(value)
            except ValueError as error:
                raise AdminAuthError(str(error)) from error
        if not LABEL_PATTERN.match(label) or label == UNIDENTIFIED:
            raise AdminAuthError("operator token label is invalid")
        if len(token) < TOKEN_MIN:
            raise AdminAuthError("operator token must be at least %d characters" % TOKEN_MIN)
        if any(character.isspace() for character in token):
            raise AdminAuthError("operator token must not contain whitespace")
        if label in labels:
            raise AdminAuthError("operator token label is duplicated")
        value = digest(token)
        if value in values:
            raise AdminAuthError("operator token is duplicated")
        labels.add(label)
        values.add(value)
        entries.append((label, value, scopes))
    if not entries:
        raise AdminAuthError("operator token file has no tokens")
    return tuple(entries)


def _read_token_file(path):
    try:
        info = os.stat(path)
    except OSError as error:
        raise AdminAuthError("operator token file is unreadable") from error
    if not stat.S_ISREG(info.st_mode):
        raise AdminAuthError("operator token file is not a regular file")
    if info.st_mode & 0o077:
        raise AdminAuthError("operator token file mode must not be looser than 0600")
    geteuid = getattr(os, "geteuid", None)
    if geteuid is not None and info.st_uid != geteuid():
        raise AdminAuthError("operator token file must be owned by the node's user")
    try:
        with open(path, "r", encoding="utf-8") as handle:
            text = handle.read(MAX_FILE_BYTES + 1)
    except (OSError, UnicodeDecodeError) as error:
        raise AdminAuthError("operator token file is unreadable") from error
    if len(text) > MAX_FILE_BYTES:
        raise AdminAuthError("operator token file is too large")
    return _parse_credentials(text)


class AdminAuth:
    """One node's operator credentials, identity labels and failed-attempt counter."""

    def __init__(self, environment=None, clock=time.monotonic):
        env = os.environ if environment is None else environment
        self.failure_threshold = _threshold(env.get("AERION_ADMIN_FAILURE_THRESHOLD", ""))
        self.lockout_seconds = _whole(env.get("AERION_ADMIN_LOCKOUT_SECONDS", ""),
                                      "AERION_ADMIN_LOCKOUT_SECONDS")
        self.credential_ttl_days = _whole(env.get("AERION_ADMIN_CREDENTIAL_TTL_DAYS", ""),
                                          "AERION_ADMIN_CREDENTIAL_TTL_DAYS")
        path = (env.get("AERION_ADMIN_TOKEN_FILE") or "").strip()
        token = (env.get("AERION_ADMIN_TOKEN") or "").strip()
        self.source = None
        self._path = None
        if path:
            self.source = "file"
            self._path = path
            self._startup_entries = _read_token_file(path)
        elif token:
            if len(token) < TOKEN_MIN:
                raise AdminAuthError("AERION_ADMIN_TOKEN must be at least 32 characters")
            if any(character.isspace() for character in token):
                raise AdminAuthError("AERION_ADMIN_TOKEN must not contain whitespace")
            self.source = "env"
            # The environment is read once and only its digest is kept.
            self._startup_entries = ((DEFAULT_LABEL, digest(token), ALL),)
        else:
            self._startup_entries = ()
        self._clock = clock
        self._store = None
        self._lock = threading.Lock()
        self.failed_attempts = 0
        self.failure_run = 0
        self._run_alerted = False
        self.threshold_reached = False
        self._locked_until = None

    def bind(self, store):
        """Give the node's control database to the credential record.

        The source is recorded as soon as the node has a database, so a
        credential the node was started with is in the record before the first
        request. A source that became unusable in between is left to the
        request path, which refuses to serve it.
        """
        self._store = store
        try:
            self._current_entries()
        except AdminAuthError:
            pass

    @property
    def enabled(self):
        return self.source is not None

    @property
    def operators(self):
        """Configured labels, for the startup log; never a token value."""
        return tuple(label for label, _, _ in self._startup_entries)

    def _current_entries(self):
        """The credentials the source holds now, as ``(label, digest, scopes)``."""
        if self.source == "file":
            # Re-read on every request: rotation is an atomic file replace and
            # takes effect on the very next call without a restart.
            entries = _read_token_file(self._path)
        elif self.source == "env":
            entries = self._startup_entries
        else:
            return ()
        if self._store is not None:
            # Only digests reach the record; the source keeps the secret.
            self._store.sync(self.source, entries)
        return entries

    def authenticate(self, offered):
        """The credential that matches the offered secret, or ``None``.

        The offered secret is hashed before it is compared, so the comparison
        is over digests and no secret is stored. A credential the record no
        longer honours is returned with its state — ``expired`` or ``revoked`` —
        so the route can refuse it and say which refusal it was; that is true
        of a secret the source no longer holds as well, because the record
        still knows it. Only a secret nothing knows is ``None``.
        """
        offered_digest = digest(offered)
        matched = None
        for label, value, scopes in self._current_entries():
            if secrets.compare_digest(offered_digest, value):
                matched = (label, scopes)
        known = self._store.lookup(offered_digest) if self._store is not None else None
        if matched is None:
            if known is None or known["state"] == "ok":
                return None
            # The source no longer holds this secret and the record says why
            # the node refuses it. Its scopes no longer matter.
            return Credential(known["label"], ALL, known["state"])
        label, scopes = matched
        state = known["state"] if known is not None else "ok"
        if state == "ok":
            with self._lock:
                self.failure_run = 0
                self._run_alerted = False
        return Credential(label, scopes, state)

    def record_failure(self):
        """Count one failed attempt; return (fired, run length) for the threshold event."""
        with self._lock:
            self.failed_attempts += 1
            self.failure_run += 1
            if self.failure_threshold is None:
                return False, self.failure_run
            fired = self.failure_run == self.failure_threshold and not self._run_alerted
            if self.failure_run >= self.failure_threshold:
                self._run_alerted = True
                self.threshold_reached = True
                if self.lockout_seconds:
                    # The operator asked for a lockout: the run that reached the
                    # threshold closes the console for the cooldown.
                    self._locked_until = self._clock() + self.lockout_seconds
            return fired, self.failure_run

    def locked_for(self):
        """Seconds the console stays locked, or 0. The cooldown ends the run."""
        with self._lock:
            if self._locked_until is None:
                return 0
            remaining = self._locked_until - self._clock()
            if remaining <= 0:
                self._locked_until = None
                self.failure_run = 0
                self._run_alerted = False
                return 0
            return max(1, int(remaining))

    def snapshot(self):
        locked = self.locked_for()
        with self._lock:
            return {
                "source": self.source,
                "failedAttempts": self.failed_attempts,
                "consecutiveFailures": self.failure_run,
                "threshold": self.failure_threshold,
                "thresholdReached": self.threshold_reached,
                "lockoutSeconds": self.lockout_seconds,
                "lockedSeconds": locked,
            }
