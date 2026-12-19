"""Operator token configuration, identity and failed-attempt accounting (#100).

The Owner decision (2026-12-19 06:34Z) chose both token sources: a mode-checked
0600 token file as the rotation path, with ``AERION_ADMIN_TOKEN`` as the
fallback when no file is configured. The file is re-read on every admin request,
so adding a second token and then removing the first retires the old token
without a restart and without touching tenant sessions.

A file holds one token per non-empty, non-comment line. A line may be written
as ``<label>:<token>``; a bare token is the single identity ``operator``. Several
labelled tokens are allowed so two operators (or two tools) can be told apart in
audit entries and logs. Every token is at least 32 characters and compared in
constant time. The token value itself is never logged, audited or returned.

Failed admin attempts are counted in memory. When the operator sets
``AERION_ADMIN_FAILURE_THRESHOLD`` and a consecutive run reaches it, a single
``admin.failure.threshold`` log event is emitted and the latch is surfaced on
the admin overview. There is no built-in threshold: with the variable unset the
counter and failure log lines still work, but no threshold event fires. The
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

TOKEN_MIN = 32
DEFAULT_LABEL = "operator"
UNIDENTIFIED = "unidentified"
LABEL_PATTERN = re.compile(r"^[A-Za-z0-9._-]{1,32}$")
MAX_FILE_BYTES = 65536


class AdminAuthError(Exception):
    """The operator token configuration is unusable; admin routes stay closed."""


def _threshold(raw):
    raw = (raw or "").strip()
    if not raw:
        return None
    try:
        value = int(raw)
    except ValueError:
        raise AdminAuthError("AERION_ADMIN_FAILURE_THRESHOLD must be a whole number")
    if value < 1:
        raise AdminAuthError("AERION_ADMIN_FAILURE_THRESHOLD must be at least 1")
    return value


def _parse_tokens(text):
    tokens = []
    labels = set()
    values = set()
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if ":" in line:
            label, token = line.split(":", 1)
            label, token = label.strip(), token.strip()
        else:
            label, token = DEFAULT_LABEL, line
        if not LABEL_PATTERN.match(label) or label == UNIDENTIFIED:
            raise AdminAuthError("operator token label is invalid")
        if len(token) < TOKEN_MIN:
            raise AdminAuthError("operator token must be at least %d characters" % TOKEN_MIN)
        if any(character.isspace() for character in token):
            raise AdminAuthError("operator token must not contain whitespace")
        if label in labels:
            raise AdminAuthError("operator token label is duplicated")
        if token in values:
            raise AdminAuthError("operator token is duplicated")
        labels.add(label)
        values.add(token)
        tokens.append((label, token))
    if not tokens:
        raise AdminAuthError("operator token file has no tokens")
    return tuple(tokens)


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
    return _parse_tokens(text)


class AdminAuth:
    """One node's operator tokens, identity labels and failed-attempt counter."""

    def __init__(self, environment=None):
        env = os.environ if environment is None else environment
        self.failure_threshold = _threshold(env.get("AERION_ADMIN_FAILURE_THRESHOLD", ""))
        path = (env.get("AERION_ADMIN_TOKEN_FILE") or "").strip()
        token = (env.get("AERION_ADMIN_TOKEN") or "").strip()
        self.source = None
        self._path = None
        self._env_token = None
        if path:
            self.source = "file"
            self._path = path
            self._startup_tokens = _read_token_file(path)
        elif token:
            if len(token) < TOKEN_MIN:
                raise AdminAuthError("AERION_ADMIN_TOKEN must be at least 32 characters")
            if any(character.isspace() for character in token):
                raise AdminAuthError("AERION_ADMIN_TOKEN must not contain whitespace")
            self.source = "env"
            self._env_token = token
            self._startup_tokens = ((DEFAULT_LABEL, token),)
        else:
            self._startup_tokens = ()
        self._lock = threading.Lock()
        self.failed_attempts = 0
        self.failure_run = 0
        self._run_alerted = False
        self.threshold_reached = False

    @property
    def enabled(self):
        return self.source is not None

    @property
    def operators(self):
        """Configured labels, for the startup log; never a token value."""
        return tuple(label for label, _ in self._startup_tokens)

    def _current_tokens(self):
        if self.source == "file":
            # Re-read on every request: rotation is an atomic file replace and
            # takes effect on the very next call without a restart.
            return _read_token_file(self._path)
        if self.source == "env":
            return self._startup_tokens
        return ()

    def authenticate(self, offered):
        """Return the matching operator label, or None. Compares in constant time."""
        matched = None
        for label, token in self._current_tokens():
            if secrets.compare_digest(offered, token.encode("utf-8")):
                matched = label
        if matched is not None:
            with self._lock:
                self.failure_run = 0
                self._run_alerted = False
        return matched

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
            return fired, self.failure_run

    def snapshot(self):
        with self._lock:
            return {
                "source": self.source,
                "failedAttempts": self.failed_attempts,
                "consecutiveFailures": self.failure_run,
                "threshold": self.failure_threshold,
                "thresholdReached": self.threshold_reached,
            }
