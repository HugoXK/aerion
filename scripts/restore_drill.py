#!/usr/bin/env python3
"""Backup/restore drill for the local workspace.

Creates a workspace with a ledger row and a research job, writes a backup,
restores it into a clean database and verifies the invariants. Operational
logs are captured and scanned so a restore cannot quietly start printing
ledger data. Run with `python3 scripts/restore_drill.py --self-test`.
"""

import argparse
import io
import json
import os
import sqlite3
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "server"))

import oplog  # noqa: E402
from service import Workspace  # noqa: E402

PRIVATE_MARKER = "RESTORE-DRILL-PRIVATE-MARKER"


def _seed(workspace):
    state = {
        "version": 2,
        "missions": [],
        "flights": [{
            "id": "drill-flight",
            "date": "2026-01-02",
            "from": "PVG",
            "to": "SFO",
            "status": "flown",
            "marketingCarrier": "MU",
            "aircraftActual": "B789",
            "flightNumber": "MU1",
            "notes": PRIVATE_MARKER,
        }],
    }
    saved = workspace.save(state, 0)
    workspace.enqueue({"title": "Restore drill " + PRIVATE_MARKER, "origins": ["PVG"], "maxKm": 6000})
    return saved


def _invariants(path, expected_revision, expected_flights, expected_research):
    connection = sqlite3.connect(path)
    try:
        integrity = connection.execute("PRAGMA integrity_check").fetchone()[0]
        revision = connection.execute("SELECT revision FROM state WHERE id=1").fetchone()[0]
        body = json.loads(connection.execute("SELECT body FROM state WHERE id=1").fetchone()[0])
        research = connection.execute("SELECT COUNT(*) FROM research").fetchone()[0]
        audited = connection.execute("SELECT COUNT(*) FROM audit").fetchone()[0]
    finally:
        connection.close()
    return {
        "integrity": integrity,
        "revision": revision,
        "flights": len(body.get("flights", [])),
        "research": research,
        "audit": audited,
        "ok": integrity == "ok" and revision == expected_revision
              and len(body.get("flights", [])) == expected_flights
              and research == expected_research,
    }


def run():
    log_buffer = io.StringIO()
    with tempfile.TemporaryDirectory(prefix="aerion-restore-drill-") as directory:
        source = Path(directory) / "source.db"
        target = Path(directory) / "restored.db"
        source_workspace = Workspace(source)
        try:
            saved = _seed(source_workspace)
            archive = source_workspace.backup()
        finally:
            source_workspace.close()

        target_workspace = Workspace(target)
        try:
            restored = target_workspace.restore_backup(archive, target_workspace.state()["revision"])
            mode = os.stat(target).st_mode & 0o777
            pre_restore = sorted(p.name for p in Path(directory).glob("before-restore-*.private.json"))
            restored_state = restored["state"]
        finally:
            target_workspace.close()

        invariants = _invariants(target, saved["revision"], 1, 1)
        logs = log_buffer.getvalue()
        oplog.emit("restore.drill", stream=log_buffer, status="ok" if invariants["ok"] else "failed")
        logs = log_buffer.getvalue()
        result = {
            "format": "aerion-restore-drill-v1",
            "ok": bool(invariants["ok"]
                       and mode == 0o600
                       and pre_restore
                       and restored_state["flights"][0]["id"] == "drill-flight"
                       and PRIVATE_MARKER not in logs
                       and "token" not in logs.lower()),
            "mode": oct(mode),
            "recoveryFiles": len(pre_restore),
            "invariants": invariants,
            "logs": logs.strip().splitlines(),
        }
        return result


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args()
    result = run()
    print(json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True))
    if args.self_test and not result["ok"]:
        return 1
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
