"""Assemble the acceptance report of one node from what the node itself holds.

The report is for the operator only and carries aggregates alone: no workspace
id, no traveller, no path and no price reaches it.  Every database is opened
read-only, and nothing here writes, prices a call again or leaves the node.
A fact the node does not hold is reported as `unmeasured` or `unknown` with
its reason; it is never turned into a zero.

Author: HugoXK. Python standard library only.
"""
import datetime as dt
import hashlib
import json
import sqlite3
from pathlib import Path

import acceptance_metrics as metrics
from acceptance_metrics import MEASURED
from provider_spend import USAGE_COLUMNS, node_database_paths

ROOT = Path(__file__).resolve().parent.parent
FIXTURE = ROOT / "bench" / "verify-cases.json"
METRIC_NAMES = (("onboardingActivation", "onboarding_activation"),
                ("manualCorrections", "manual_corrections"),
                ("verificationPrecision", "verification_precision"),
                ("offerRevalidation", "offer_revalidation"),
                ("notificationPrecision", "notification_precision"),
                ("externalProviderCost", "provider_cost"),
                ("firstVisitAndMobile", "first_visit_and_mobile"))


def _connect(path):
    connection = sqlite3.connect("file:%s?mode=ro" % path, uri=True)
    connection.row_factory = sqlite3.Row
    return connection


def _tables(connection):
    return {row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")}


def workspaces(control):
    """The control database's workspace records: ``{path: {"id", "created", "deleted"}}``.

    ``None`` means the records could not be read: the file is not there, is
    not a database, raises, or has no ``workspaces`` table.  An empty mapping
    means they were read and list no workspace; the two are never confused.
    """
    if not Path(control).is_file():
        return None
    try:
        connection = _connect(control)
        try:
            if "workspaces" not in _tables(connection):
                return None
            return {row["path"]: {"id": row["id"], "created": row["created"], "deleted": row["deleted_at"] is not None}
                    for row in connection.execute("SELECT id,path,created,deleted_at FROM workspaces")}
        finally:
            connection.close()
    except sqlite3.Error:
        return None


def _happened(connection, tables):
    """The audit rows metric 1 counts: what happened, and what predates the column.

    A row whose outcome is ``denied`` or ``failed`` records an attempt that did
    not happen, so it is neither a save nor a merge. A database written before
    the outcome column existed carries no outcome at all, and every row of it
    counts as it did before.
    """
    if "audit" not in tables:
        return []
    columns = {row["name"] for row in connection.execute("PRAGMA table_info(audit)")}
    if "outcome" in columns:
        return connection.execute(
            "SELECT event,created FROM audit WHERE outcome IS NULL OR outcome='ok' ORDER BY id").fetchall()
    return connection.execute("SELECT event,created FROM audit ORDER BY id").fetchall()


def read_archive(path, created=None):
    """One workspace database as the archive facts metric 1 reads, or ``None``.

    ``None`` means the file holds no workspace (no ``state`` table), so it is
    the control database or something else; an unreadable file raises
    ``sqlite3.Error`` and the caller reports it instead of skipping it.
    """
    connection = _connect(path)
    try:
        tables = _tables(connection)
        if "state" not in tables:
            return None
        meta = {}
        if "workspace_meta" in tables:
            meta = {row["key"]: row["value"] for row in connection.execute("SELECT key,value FROM workspace_meta")}
        row = connection.execute("SELECT revision,body FROM state").fetchone()
        snapshots = connection.execute("SELECT id,body,created FROM snapshots ORDER BY id").fetchall() \
            if "snapshots" in tables else []
        audit = _happened(connection, tables)
        return {"created_at": meta.get("createdAt") or created, "restored_at": meta.get("restoredAt"),
                # What a retention prune still keeps, so a metric that reads
                # audit rows can tell a window it can see from one it cannot.
                "audit_oldest_retained": meta.get("auditOldestRetained"),
                "audit": [{"event": item["event"], "created": item["created"]} for item in audit],
                "state": {"revision": row["revision"], "state": json.loads(row["body"])},
                "snapshots": [{"id": item["id"], "created": item["created"], "body": json.loads(item["body"])}
                              for item in snapshots]}
    finally:
        connection.close()


def read_usage(path, workspace_ids):
    """One database's provider ledger rows for metric 6.

    The rows are all-time. ``workspace_ids`` are the ids of the workspaces the
    node lists as active, and the row's own ``workspace`` column decides on
    every path: a row booked for an active workspace is that workspace's own
    row in whichever database holds it; a row booked for any other workspace is
    carried and attributed to a deleted workspace by its id alone. A row with
    no workspace stays with the database that holds it.

    ``workspace_ids`` is ``None`` when the active workspace set could not be
    read: the node then has no ground to call any workspace deleted, so every
    row booked for a workspace is set aside as ``source_workspace="unknown"``
    and none is carried.  A row with no workspace or ``local`` stays with the
    database that holds it in either state.
    """
    try:
        connection = _connect(path)
    except sqlite3.Error:
        return None, []
    try:
        tables = _tables(connection)
        table = "billing_provider_usage" if "billing_provider_usage" in tables else \
            "provider_spend_ledger" if "provider_spend_ledger" in tables else None
        if table is None:
            return {"error": "usage_table_missing"}, []
        rows = [dict(row) for row in connection.execute(
            "SELECT %s FROM %s ORDER BY id" % (", ".join(USAGE_COLUMNS), table))]
        tasks = {}
        if "workflow_tasks" in tables:
            tasks = {(row["run_id"], row["task_key"]): row["status"] for row in
                     connection.execute("SELECT run_id,task_key,status FROM workflow_tasks")}
        known = set(workspace_ids or ()) | {"local"}
        own = [row for row in rows if not row.get("workspace") or row["workspace"] in known]
        state = "unknown" if workspace_ids is None else "deleted"
        carried = [dict(row, source_workspace=state) for row in rows
                   if row.get("workspace") and row["workspace"] not in known]
        return {"rows": own, "tasks": tasks}, carried
    except sqlite3.Error:
        return {"error": "source_unreadable"}, []
    finally:
        connection.close()


def _text(reports, name):
    try:
        return (reports / name).read_text(encoding="utf-8")
    except OSError:
        return None


def fixture_sha256():
    """The SHA-256 of the verification fixture this node ships, or None."""
    try:
        return hashlib.sha256(FIXTURE.read_bytes()).hexdigest()
    except OSError:
        return None


def build_report(database, now=None, reports=None):
    """The acceptance report of the node whose ``--db`` path is ``database``."""
    now = now or dt.datetime.now(dt.timezone.utc)
    # The report paths resolve to <db directory>/metrics/ (docs/METRICS.md).
    reports = Path(reports) if reports else Path(database).parent / "metrics"
    paths = node_database_paths(database)
    control = next((path for path in paths if path.endswith(".control.db")), None)
    records = workspaces(control) if control else {}
    # `active` is None when the active workspace set is unknown: the control
    # database is one of the node's paths and its records could not be read,
    # or the node has no control database.  No row is then booked as carried
    # from a deleted workspace.  A node without a control database has a
    # record of no workspace but `local`, so only a row booked for another
    # workspace is set aside; its rows are otherwise its own as before.
    active = None if records is None or control is None else \
        {record["id"] for record in records.values() if not record["deleted"]}
    records = records or {}

    archives, unreadable, states = [], 0, []
    for path in paths:
        try:
            archive = read_archive(path, created=records.get(path, {}).get("created"))
        except (sqlite3.Error, ValueError):
            unreadable += 1
            continue
        if archive is None:
            continue
        archives.append(archive)
        states.append(archive["state"]["state"])

    sources, carried = [], []
    for path in paths:
        # The same active ids on every path: a ledger row's own `workspace`
        # column names the workspace it was booked for, so an active
        # workspace's row is its own row in its database as much as in the
        # control database, and only a row of a workspace the node no longer
        # lists as active is carried from a deleted workspace.  With an
        # unknown active set (`active` is None) nothing is carried.
        source, rows = read_usage(path, active)
        if source is None:
            source = {"error": "source_unreadable"}
        # Carried rows are kept from every database before the control
        # database is judged: it is a source only for rows of its own, but it
        # is where a deletion leaves a deleted workspace's rows.  A database
        # whose every row was set aside is likewise no source of its own.
        carried += rows
        if not source.get("error") and not source["rows"] and (path == control or rows):
            continue
        sources.append(source)

    if unreadable:
        activation = metrics.unmeasured("a workspace database could not be read")
    else:
        activation = metrics.onboarding_activation(archives, now)
    verify, perf = _text(reports, "verify-report.json"), _text(reports, "perf-report.json")
    values = (activation, metrics.manual_corrections(states),
              metrics.verification_precision(verify, fixture_sha256()), metrics.offer_revalidation(),
              metrics.notification_precision(),
              metrics.provider_cost(sources, carried, active_set_unreadable=active is None and control is not None),
              metrics.first_visit_and_mobile(perf))
    return {"generatedAt": now.replace(microsecond=0).isoformat().replace("+00:00", "Z"),
            "workspaces": {"read": len(archives), "unreadable": unreadable},
            "metrics": {name: value for (name, _), value in zip(METRIC_NAMES, values)}}


def _line(figure):
    if figure["status"] != MEASURED:
        return "%s — %s" % (figure["status"], figure["reason"])
    if figure.get("numerator") is not None and figure.get("denominator"):
        return "measured %d of %d (%d%%)" % (figure["numerator"], figure["denominator"],
                                             round(100 * figure["numerator"] / figure["denominator"]))
    return "measured %s" % figure["value"]


def main(argv=None):
    """The command-line form of the report: the same JSON, or one line per metric."""
    import argparse
    import sys
    parser = argparse.ArgumentParser(description="The acceptance report of one node, read from its databases.")
    parser.add_argument("--db", required=True, help="the node database path (same as server --db)")
    parser.add_argument("--json", action="store_true", help="emit JSON instead of one line per metric")
    args = parser.parse_args(argv)
    body = build_report(args.db)
    if args.json:
        sys.stdout.write(json.dumps(body, ensure_ascii=False, sort_keys=True, indent=2) + "\n")
        return 0
    print("acceptance report · %s · workspaces read %d, unreadable %d" % (
        body["generatedAt"], body["workspaces"]["read"], body["workspaces"]["unreadable"]))
    for name, _ in METRIC_NAMES:
        figure = body["metrics"][name]
        if name == "externalProviderCost":
            figure = figure["externalProviderCost"]
        line = "%s: %s" % (name, _line(figure))
        mobile = body["metrics"][name].get("mobile")
        if mobile:
            line += " · mobile: %s" % _line(mobile)
        print(line)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
