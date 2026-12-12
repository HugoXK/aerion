"""Boot readiness for the local workspace service.

The service binds its socket before migrations finish so an orchestrator can
distinguish "process alive" from "safe to send traffic". `/healthz` answers as
soon as the process is up; `/readyz` stays 503 until the schema is current and
the database is writable.
"""

import time


class Readiness:
    STAGES = ("starting", "migrating", "ready", "failed")

    def __init__(self, clock=time.time):
        self.clock = clock
        self.stage = "starting"
        self.started_at = clock()
        self.ready_at = None
        self.schema_version = None
        self.migrations_applied = 0
        self.error = None

    def migrate(self, schema_version=None):
        self.stage = "migrating"
        self.schema_version = schema_version

    def mark_ready(self, schema_version, migrations_applied=0):
        self.stage = "ready"
        self.schema_version = schema_version
        self.migrations_applied = migrations_applied
        self.ready_at = self.clock()
        self.error = None

    def fail(self, code):
        self.stage = "failed"
        self.error = code or "migration_failed"

    @property
    def is_ready(self):
        return self.stage == "ready"

    def probe(self):
        body = {
            "status": "ready" if self.is_ready else "not_ready",
            "stage": self.stage,
            "schema": self.schema_version,
            "migrationsApplied": self.migrations_applied,
            "uptimeSeconds": round(self.clock() - self.started_at, 3),
        }
        if self.ready_at is not None:
            body["readySeconds"] = round(self.ready_at - self.started_at, 3)
        if self.error:
            body["error"] = self.error
        return (200 if self.is_ready else 503), body
