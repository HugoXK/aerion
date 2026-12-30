"""Tests for the audit trail: what a row may say, who it names and how long it stays.

The promise of this change is narrow and testable. A row names an actor, a
target, an outcome and a request only from a closed vocabulary; a row can never
become a copy of a leg, a note or a token; an attempt that did not happen is
recorded after the transaction it failed in has rolled back, and a lost row
never replaces the error the caller is about to receive; a refusal cannot grow
a table without bound; and retention never turns an archive the node can no
longer measure into a decision.

Author: HugoXK. Python standard library only.
"""
import datetime as dt
import json
import sqlite3
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

import acceptance_metrics
import acceptance_report
import audit
import metrics
from circle import CircleError
from service import DomainError, Workspace
from tenancy import Registry, TenancyError
from test_circle import archive, leg, public_snapshot
from test_hosted_ops import OperatorNode
from test_tenancy import FakeWorkspace

UNKNOWN = "ws_" + "0" * 32
STAMP = "2026-01-01T00:00:00+00:00"
HISTORY_ROUTE = "/api/agent/history/delete"


class VocabularyTests(unittest.TestCase):
    """The cleaners decide what a row may carry; everything else is unknown."""

    def test_an_actor_and_a_target_come_from_a_closed_vocabulary(self):
        member = "mem_" + "a" * 32
        self.assertEqual(audit.clean_actor("member", member), ("member", member))
        self.assertEqual(audit.clean_actor("operator", "ops-1"), ("operator", "ops-1"))
        self.assertEqual(audit.clean_actor("system"), ("system", None))
        self.assertEqual(audit.clean_actor("local"), ("local", None))
        for kind in ("root", "", None, 7, "MEMBER", "member "):
            self.assertIsNone(audit.clean_actor(kind, member), kind)
        # A member without an id is not an actor, and neither is an id that is
        # not an identifier.
        self.assertIsNone(audit.clean_actor("member"))
        self.assertIsNone(audit.clean_actor("member", "not an id"))
        self.assertIsNone(audit.clean_actor("member", "/api/state"))
        self.assertEqual(audit.clean_target("workspace", UNKNOWN), ("workspace", UNKNOWN))
        self.assertEqual(audit.clean_target("state"), ("state", None))
        self.assertEqual(audit.clean_target("history"), ("history", None))
        self.assertIsNone(audit.clean_target("ledger", "x"))
        for outcome in audit.OUTCOMES:
            self.assertEqual(audit.clean_outcome(outcome), outcome)
        for outcome in ("ok ", "refused", None, 1):
            self.assertIsNone(audit.clean_outcome(outcome), outcome)

    def test_a_value_shaped_like_a_token_is_refused_and_never_truncated(self):
        for value in ("aer1s_id.secret", "aer1p_id.secret", "aer1i_id.secret", "bootstrap-abc"):
            self.assertTrue(audit.token_shaped(value), value)
            self.assertIsNone(audit.clean_id(value), value)
            self.assertIsNone(audit.clean_actor("member", value), value)
        self.assertFalse(audit.token_shaped(UNKNOWN))
        self.assertEqual(audit.clean_id(UNKNOWN), UNKNOWN)
        # A truncated token is still a token, so the whole value is refused.
        self.assertEqual(audit.clean_detail({"reason": "aer1s_id.secret"}), {})

    def test_a_detail_is_allow_listed_scalar_and_bounded(self):
        cleaned = audit.clean_detail({"plan": "pro", "count": 3, "changed": True, "route": "/api/state",
                                      "note": "a traveller's words", "token": "aer1s_id.secret",
                                      "nested": {"a": 1}, "list": [1, 2], "reason": "x" * 200})
        self.assertEqual(cleaned, {"plan": "pro", "count": 3, "changed": True, "route": "/api/state",
                                   "reason": "x" * audit.MAX_VALUE})
        self.assertEqual(audit.clean_detail(None), {})
        self.assertEqual(audit.clean_detail("words"), {})
        # A key the vocabulary does not carry is dropped, so nothing a caller
        # sends becomes part of a row.
        self.assertEqual(audit.detail_json({"b": 2, "a": 1}), "{}")
        self.assertEqual(audit.detail_json({"via": "test", "count": 1}), '{"count": 1, "via": "test"}')

    def test_an_outcome_names_the_code_and_never_the_message(self):
        self.assertEqual(audit.outcome_for(TenancyError("no", 403, {"code": "role_denied"})),
                         ("denied", "role_denied"))
        self.assertEqual(audit.outcome_for(TenancyError("no", 404)), ("denied", "TenancyError"))
        self.assertEqual(audit.outcome_for(DomainError("boom", 409)), ("denied", "DomainError"))
        self.assertEqual(audit.outcome_for(DomainError("boom", 500)), ("failed", "DomainError"))
        outcome, code = audit.outcome_for(ValueError("aer1s_id.secret was refused"))
        self.assertEqual((outcome, code), ("failed", "ValueError"))
        self.assertNotIn("aer1", code)

    def test_the_request_context_names_one_actor_and_is_cleared(self):
        self.addCleanup(audit.clear)
        audit.clear()
        self.assertEqual(audit.current(), {"requestId": None, "actor": None})
        audit.begin_request("0123456789abcdef")
        self.assertEqual(audit.current(), {"requestId": "0123456789abcdef", "actor": None})
        audit.set_actor("member", "mem_" + "b" * 32)
        self.assertEqual(audit.current()["actor"], ("member", "mem_" + "b" * 32))
        # An actor the vocabulary refuses does not replace the one in force.
        audit.set_actor("root", "x")
        self.assertEqual(audit.current()["actor"], ("member", "mem_" + "b" * 32))
        audit.clear()
        self.assertEqual(audit.current(), {"requestId": None, "actor": None})

    def test_the_context_of_one_thread_never_reaches_another(self):
        self.addCleanup(audit.clear)
        audit.clear()
        seen = []

        def worker():
            audit.begin_request("ffffffffffffffff")
            audit.set_actor("operator", "ops")
            seen.append(audit.current())
            audit.clear()

        thread = threading.Thread(target=worker)
        thread.start()
        thread.join()
        self.assertEqual(seen, [{"requestId": "ffffffffffffffff", "actor": ("operator", "ops")}])
        self.assertEqual(audit.current(), {"requestId": None, "actor": None})


class PolicyTests(unittest.TestCase):
    """Retention: what a policy keeps, and what the environment may ask for."""

    def setUp(self):
        self.connection = sqlite3.connect(":memory:")
        self.addCleanup(self.connection.close)
        self.connection.execute("CREATE TABLE audit(id INTEGER PRIMARY KEY, event TEXT, created TEXT)")
        for index in range(5):
            self.connection.execute("INSERT INTO audit(event,created) VALUES('e',?)",
                                    ("2026-01-0%dT00:00:00+00:00" % (index + 1),))

    def kept(self):
        return [row[0] for row in self.connection.execute("SELECT created FROM audit ORDER BY id")]

    def test_the_default_policy_deletes_nothing(self):
        policy = audit.from_env({})
        self.assertEqual(policy, audit.Policy(0, 0))
        self.assertFalse(policy.bounded)
        self.assertEqual(policy.prune(self.connection), 0)
        self.assertEqual(len(self.kept()), 5)

    def test_a_prune_keeps_the_newest_rows_and_reports_what_it_deleted(self):
        self.assertEqual(audit.Policy(max_rows=2).prune(self.connection), 3)
        self.assertEqual(self.kept(), ["2026-01-04T00:00:00+00:00", "2026-01-05T00:00:00+00:00"])

    def test_an_age_bound_deletes_what_is_older_than_it(self):
        now = dt.datetime(2026, 1, 6, tzinfo=dt.timezone.utc)
        self.assertEqual(audit.Policy(max_age_days=2).prune(self.connection, now=now), 3)
        self.assertEqual(self.kept(), ["2026-01-04T00:00:00+00:00", "2026-01-05T00:00:00+00:00"])

    def test_only_the_audit_table_is_pruned(self):
        with self.assertRaises(ValueError):
            audit.Policy(max_rows=1).prune(self.connection, table="sessions")

    def test_the_environment_refuses_a_value_it_cannot_use(self):
        self.assertEqual(audit.from_env({"AERION_AUDIT_MAX_ROWS": " 10 ", "AERION_AUDIT_MAX_AGE_DAYS": "3"}),
                         audit.Policy(10, 3))
        for environment in ({"AERION_AUDIT_MAX_ROWS": "many"}, {"AERION_AUDIT_MAX_ROWS": "-1"},
                            {"AERION_AUDIT_MAX_AGE_DAYS": "1.5"}):
            with self.assertRaises(SystemExit, msg=environment):
                audit.from_env(environment)


class ControlDatabaseTests(unittest.TestCase):
    """The control database's audit table: its columns, its refusals and its page."""

    def setUp(self):
        audit.clear()
        self.addCleanup(audit.clear)
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.dir = Path(self.temp.name)
        self.clock = [1_000_000.0]
        self.registry = Registry(self.dir / "control.db", workspace_dir=self.dir / "workspaces",
                                 exports_dir=self.dir / "exports", factory=FakeWorkspace,
                                 clock=lambda: self.clock[0])
        self.addCleanup(self.registry.close_all)
        self.workspace = self.registry.adopt(self.dir / "workspace.db")
        self.owner = self.registry.claim("Hugo", "owner@example.com", "我的档案")
        self.member = self.owner["member"]["id"]

    def export(self, ident):
        target = self.registry.exports_dir / (ident + ".json")
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps({"workspace": ident}))
        return target

    def test_a_row_names_its_actor_its_target_its_outcome_and_its_request(self):
        audit.begin_request("0123456789abcdef")
        audit.set_actor("member", self.member)
        self.registry.note(self.workspace["id"], self.member, "test.row", {"via": "test"},
                           target=("workspace", self.workspace["id"]))
        row = self.registry.audit(self.workspace["id"])[0]
        self.assertEqual(row["action"], "test.row")
        self.assertEqual(row["outcome"], "ok")
        self.assertEqual((row["actorKind"], row["actorId"]), ("member", self.member))
        self.assertEqual((row["targetKind"], row["targetId"]), ("workspace", self.workspace["id"]))
        self.assertEqual(row["requestId"], "0123456789abcdef")
        self.assertEqual(row["detail"], {"via": "test"})

    def test_a_row_the_node_cannot_attribute_names_nobody(self):
        audit.clear()
        self.registry.record_operator_action("node.started", {"via": "boot"})
        row = self.registry.admin_audit(1)[0]
        self.assertEqual(row["action"], "node.started")
        self.assertIsNone(row["actorKind"])
        self.assertIsNone(row["actorId"])
        self.assertIsNone(row["requestId"])

    def test_an_old_control_database_gains_the_columns_and_keeps_its_rows(self):
        path = self.dir / "legacy.db"
        db = sqlite3.connect(str(path))
        db.executescript(
            "CREATE TABLE audit(id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT, member_id TEXT,"
            " action TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '{}', created TEXT NOT NULL);"
            "INSERT INTO audit(workspace_id,member_id,action,detail,created)"
            " VALUES('ws_legacy','mem_legacy','invite.created','{}','2026-01-01T00:00:00+00:00');")
        db.close()
        upgraded = Registry(path, workspace_dir=self.dir / "legacy-workspaces",
                            exports_dir=self.dir / "legacy-exports", factory=FakeWorkspace,
                            clock=lambda: self.clock[0])
        self.addCleanup(upgraded.close_all)
        rows = upgraded.audit("ws_legacy")
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["action"], "invite.created")
        # A row written before the columns existed carries no outcome: unknown,
        # never `ok`.
        self.assertIsNone(rows[0]["outcome"])
        self.assertIsNone(rows[0]["actorKind"])
        self.assertIsNone(rows[0]["requestId"])

    def test_a_refused_operator_action_is_recorded_and_names_no_workspace_it_cannot_serve(self):
        with self.assertRaises(TenancyError) as missing:
            self.registry.suspend(UNKNOWN, "abuse report", operator="ops")
        self.assertEqual(missing.exception.status, 404)
        row = self.registry.admin_audit(1)[0]
        self.assertEqual(row["action"], "workspace.suspend.refused")
        self.assertEqual(row["outcome"], "denied")
        self.assertIsNone(row["workspaceId"])
        self.assertEqual((row["actorKind"], row["actorId"]), ("operator", "ops"))
        self.assertEqual((row["targetKind"], row["targetId"]), ("workspace", UNKNOWN))
        self.assertEqual(row["detail"]["operator"], "ops")
        self.assertTrue(row["detail"]["code"])

    def test_a_refused_deletion_writes_no_export_and_names_the_workspace_it_refused(self):
        exported = []

        def export(ident):
            exported.append(ident)
            return self.export(ident)

        with self.assertRaises(TenancyError) as mismatch:
            self.registry.admin_delete(self.workspace["id"], "not the name", export, operator="ops")
        self.assertEqual(mismatch.exception.status, 400)
        self.assertEqual(exported, [])
        row = self.registry.audit(self.workspace["id"])[0]
        self.assertEqual(row["action"], "workspace.delete.refused")
        self.assertEqual(row["outcome"], "denied")
        self.assertEqual(row["detail"]["code"], "confirm_mismatch")
        self.assertEqual((row["actorKind"], row["actorId"]), ("operator", "ops"))

    def test_a_page_walks_back_with_a_cursor_and_refuses_what_is_not_a_number(self):
        for index in range(5):
            self.registry.note(self.workspace["id"], self.member, "test.%d" % index, {})
        everything = self.registry.audit(self.workspace["id"], 200)
        first = self.registry.audit_page(self.workspace["id"], 2)
        self.assertEqual([event["action"] for event in first["events"]], ["test.4", "test.3"])
        self.assertEqual(first["nextBefore"], first["events"][-1]["id"])
        walked, before = [], None
        while True:
            page = self.registry.audit_page(self.workspace["id"], 2, before)
            walked += page["events"]
            before = page["nextBefore"]
            if before is None:
                break
        self.assertEqual([event["id"] for event in walked], [event["id"] for event in everything])
        for limit, cursor in (("many", None), (10, "abc"), (10, 0), (10, -1)):
            with self.assertRaises(TenancyError, msg=(limit, cursor)) as refused:
                self.registry.audit_page(self.workspace["id"], limit, cursor)
            self.assertEqual(refused.exception.status, 400)

    def test_the_export_is_bounded_and_says_when_it_is_not_whole(self):
        for index in range(4):
            self.registry.note(self.workspace["id"], self.member, "test.%d" % index, {})
        events, truncated = self.registry.audit_export(self.workspace["id"], limit=2)
        self.assertEqual([event["action"] for event in events], ["test.3", "test.2"])
        self.assertTrue(truncated)
        events, truncated = self.registry.audit_export(self.workspace["id"])
        self.assertFalse(truncated)
        self.assertEqual([event["action"] for event in events],
                         [event["action"] for event in self.registry.audit(self.workspace["id"], 200)])

    def test_a_refusal_cannot_grow_the_table_without_bound(self):
        with mock.patch.object(audit, "MAX_DENIED_ROWS", 2):
            for index in range(5):
                self.registry.record_denial(self.workspace["id"], self.member, "role.denied",
                                            {"route": "/api/state", "count": index})
        kept = [json.loads(row["detail"])["count"] for row in
                self.registry.db.execute("SELECT detail FROM audit WHERE outcome='denied' ORDER BY id")]
        self.assertEqual(kept, [3, 4])

    def test_retention_keeps_the_newest_rows_and_the_default_deletes_nothing(self):
        self.assertEqual(self.registry.audit_policy, audit.Policy(0, 0))
        for index in range(4):
            self.registry.note(self.workspace["id"], self.member, "test.%d" % index, {})
        total = self.registry.db.execute("SELECT COUNT(*) FROM audit").fetchone()[0]
        self.assertEqual(self.registry.audit_policy.prune(self.registry.db), 0)
        self.assertEqual(self.registry.db.execute("SELECT COUNT(*) FROM audit").fetchone()[0], total)
        self.assertEqual(audit.Policy(max_rows=2).prune(self.registry.db), total - 2)
        self.assertEqual([row["action"] for row in
                          self.registry.db.execute("SELECT action FROM audit ORDER BY id")],
                         ["test.2", "test.3"])


class WorkspaceAuditTests(unittest.TestCase):
    """A workspace database's own audit table."""

    def setUp(self):
        audit.clear()
        self.addCleanup(audit.clear)
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.dir = Path(self.temp.name)

    def workspace(self, name="workspace.db", **kwargs):
        workspace = Workspace(str(self.dir / name), **kwargs)
        self.addCleanup(workspace.close)
        return workspace

    def rows(self, workspace, event):
        return workspace.db.execute("SELECT * FROM audit WHERE event=? ORDER BY id", (event,)).fetchall()

    def test_an_old_workspace_database_gains_the_columns_and_keeps_its_rows(self):
        path = self.dir / "legacy.db"
        db = sqlite3.connect(str(path))
        db.executescript("CREATE TABLE audit(id INTEGER PRIMARY KEY,event TEXT NOT NULL,created TEXT NOT NULL);"
                         "INSERT INTO audit(event,created) VALUES('state.saved','2026-01-01T00:00:00+00:00');")
        db.close()
        workspace = self.workspace("legacy.db")
        columns = {row["name"] for row in workspace.db.execute("PRAGMA table_info(audit)")}
        self.assertLessEqual({"actor_kind", "actor_id", "target_kind", "target_id", "outcome", "request_id",
                              "detail"}, columns)
        row = self.rows(workspace, "state.saved")[0]
        self.assertIsNone(row["outcome"])
        self.assertEqual(row["detail"], "{}")

    def test_a_save_that_was_refused_is_recorded_after_the_rollback(self):
        workspace = self.workspace()
        state = workspace.state()["state"]
        self.assertEqual(workspace.save(state, 0)["revision"], 1)
        with self.assertRaises(DomainError) as conflict:
            workspace.save(state, 0)
        self.assertEqual(conflict.exception.status, 409)
        rows = self.rows(workspace, "state.saved")
        self.assertEqual([row["outcome"] for row in rows], ["ok", "denied"])
        self.assertEqual(json.loads(rows[1]["detail"])["code"], "DomainError")
        self.assertEqual(rows[1]["target_kind"], "state")
        # Nothing was written for the refused save itself: the state is the one
        # the accepted save left.
        self.assertEqual(workspace.state()["revision"], 1)
        self.assertIsNone(rows[1]["request_id"])

    def test_a_row_never_carries_a_token_a_note_or_a_leg(self):
        workspace = self.workspace()
        workspace.audit("billing.key.set", target=("key", None),
                        detail={"reason": "aer1s_id.secret", "plan": "pro", "note": "a traveller's words"})
        row = self.rows(workspace, "billing.key.set")[0]
        self.assertEqual(json.loads(row["detail"]), {"plan": "pro"})
        blob = json.dumps(dict(row))
        self.assertNotIn("aer1", blob)
        self.assertNotIn("traveller", blob)

    def test_a_refusal_cannot_grow_the_table_without_bound(self):
        workspace = self.workspace()
        state = workspace.state()["state"]
        with mock.patch.object(audit, "MAX_DENIED_ROWS", 2):
            for _ in range(5):
                with self.assertRaises(DomainError):
                    workspace.save(state, 99)
        self.assertEqual(len(self.rows(workspace, "state.saved")), 2)

    def test_a_prune_keeps_the_newest_rows_and_records_what_is_still_kept(self):
        workspace = self.workspace(policy=audit.Policy(max_rows=2))
        for index in range(4):
            workspace.audit("state.saved", target=("state", None),
                            stamp="2026-01-0%dT00:00:00+00:00" % (index + 1))
        total = workspace.db.execute("SELECT COUNT(*) FROM audit").fetchone()[0]
        self.assertEqual(workspace.prune_audit(), total - 2)
        self.assertEqual([row["created"] for row in self.rows(workspace, "state.saved")],
                         ["2026-01-03T00:00:00+00:00", "2026-01-04T00:00:00+00:00"])
        meta = dict(workspace.db.execute("SELECT key,value FROM workspace_meta").fetchall())
        self.assertEqual(meta["auditOldestRetained"], "2026-01-03T00:00:00+00:00")

    def test_the_default_policy_writes_no_retention_stamp(self):
        workspace = self.workspace()
        workspace.audit("state.saved", target=("state", None))
        self.assertEqual(workspace.prune_audit(), 0)
        meta = dict(workspace.db.execute("SELECT key,value FROM workspace_meta").fetchall())
        self.assertNotIn("auditOldestRetained", meta)


class AcceptanceGuardTests(unittest.TestCase):
    """Metric 1 reads what happened, and never decides what it can no longer see."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.dir = Path(self.temp.name)

    def test_metric_one_reads_what_happened_and_not_what_was_refused(self):
        path = self.dir / "workspace.db"
        workspace = Workspace(str(path))
        self.addCleanup(workspace.close)
        workspace.audit("state.saved", target=("state", None), stamp="2026-01-01T00:00:00+00:00")
        workspace.audit("state.saved", target=("state", None), outcome="denied",
                        stamp="2026-01-02T00:00:00+00:00")
        archive = acceptance_report.read_archive(str(path))
        self.assertEqual([row["created"] for row in archive["audit"] if row["event"] == "state.saved"],
                         ["2026-01-01T00:00:00+00:00"])
        self.assertIsNone(archive["audit_oldest_retained"])

    def test_a_database_without_the_outcome_column_still_reads(self):
        path = self.dir / "legacy.db"
        db = sqlite3.connect(str(path))
        db.executescript(
            "CREATE TABLE state(id INTEGER PRIMARY KEY CHECK(id=1),revision INTEGER NOT NULL,body TEXT NOT NULL);"
            "INSERT INTO state VALUES(1,0,'{\"flights\": []}');"
            "CREATE TABLE audit(id INTEGER PRIMARY KEY,event TEXT NOT NULL,created TEXT NOT NULL);"
            "INSERT INTO audit(event,created) VALUES('state.saved','2026-01-01T00:00:00+00:00');")
        db.close()
        archive = acceptance_report.read_archive(str(path))
        self.assertEqual(archive["audit"], [{"event": "state.saved", "created": "2026-01-01T00:00:00+00:00"}])
        self.assertIsNone(archive["audit_oldest_retained"])

    def archive(self, oldest):
        created = dt.datetime(2026, 1, 1, tzinfo=dt.timezone.utc)
        return {"created_at": created.isoformat(), "restored_at": None,
                "audit": [{"event": "state.saved", "created": (created + dt.timedelta(hours=1)).isoformat()}],
                "state": {"flights": []}, "snapshots": [],
                "audit_oldest_retained": None if oldest is None else oldest.isoformat()}

    def test_a_pruned_window_is_unknown_and_never_not_activated(self):
        created = dt.datetime(2026, 1, 1, tzinfo=dt.timezone.utc)
        now = created + dt.timedelta(days=10)
        pruned = self.archive(created + dt.timedelta(hours=2))
        self.assertEqual(acceptance_metrics.activation_outcome(pruned, now),
                         ("unknown", acceptance_metrics.AUDIT_PRUNED))
        figure = acceptance_metrics.onboarding_activation([pruned], now)
        self.assertEqual(figure["status"], "unmeasured")
        self.assertIsNone(figure["value"])
        self.assertIn(acceptance_metrics.AUDIT_PRUNED, figure["reason"])
        # The same archive, with nothing pruned, is still decided as before.
        self.assertEqual(acceptance_metrics.activation_outcome(self.archive(None), now), ("not_activated", None))
        self.assertEqual(acceptance_metrics.activation_outcome(self.archive(created), now),
                         ("not_activated", None))


class AuditRouteTests(OperatorNode):
    """A real node on loopback: the page, the export and the rows a refusal leaves."""

    def invites(self, token, workspace_id, count):
        for index in range(count):
            invite = self.node.call("POST", "/api/workspaces/%s/invites" % workspace_id,
                                    body={"email": "p%d@example.com" % index, "name": "P", "role": "viewer"},
                                    token=token)
            self.assertEqual(invite.status, 200, invite.raw)

    def test_a_row_names_the_request_and_the_member_who_acted(self):
        token, workspace_id = self.owner()
        invite = self.node.call("POST", "/api/workspaces/%s/invites" % workspace_id,
                                body={"email": "friend@example.com", "name": "Friend", "role": "viewer"},
                                token=token)
        self.assertEqual(invite.status, 200, invite.raw)
        row = self.node.call("GET", "/api/audit?limit=1", token=token).json()["events"][0]
        self.assertEqual(row["action"], "invite.created")
        self.assertEqual(row["outcome"], "ok")
        self.assertEqual(row["requestId"], invite.header("x-request-id"))
        self.assertEqual((row["actorKind"], row["actorId"]), ("member", row["memberId"]))

    def test_the_page_walks_back_to_the_first_row_and_refuses_a_bad_limit_or_cursor(self):
        token, workspace_id = self.owner()
        self.invites(token, workspace_id, 3)
        everything = self.node.call("GET", "/api/audit?limit=200", token=token).json()["events"]
        walked, before = [], None
        while True:
            query = "/api/audit?limit=2" + ("" if before is None else "&before=%d" % before)
            page = self.node.call("GET", query, token=token).json()
            walked += page["events"]
            before = page["nextBefore"]
            if before is None:
                break
        self.assertEqual([event["id"] for event in walked], [event["id"] for event in everything])
        for query in ("/api/audit?limit=many", "/api/audit?before=abc", "/api/audit?before=0"):
            refused = self.node.call("GET", query, token=token)
            self.assertEqual(refused.status, 400, query)

    def test_the_export_answers_the_same_rows_and_says_when_it_is_not_whole(self):
        token, workspace_id = self.owner()
        self.invites(token, workspace_id, 2)
        everything = self.node.call("GET", "/api/audit?limit=200", token=token).json()["events"]
        export = self.node.call("GET", "/api/audit/export", token=token)
        self.assertEqual(export.status, 200)
        self.assertEqual(export.header("content-disposition"),
                         'attachment; filename="aerion-audit-%s.json"' % workspace_id)
        body = export.json()
        self.assertEqual(body["format"], "aerion-audit-export-v1")
        self.assertEqual(body["workspaceId"], workspace_id)
        self.assertFalse(body["truncated"])
        self.assertEqual([event["id"] for event in body["events"]], [event["id"] for event in everything])
        # The export carries what the page answers and nothing more: no
        # resolved name is added for an actor.
        self.assertEqual(sorted(body["events"][0]), sorted(everything[0]))
        self.assertNotIn("aer1", export.raw.decode("utf-8"))

    def test_a_refused_role_is_recorded_and_an_unauthenticated_caller_writes_nothing(self):
        token, workspace_id = self.owner()
        invite = self.node.call("POST", "/api/workspaces/%s/invites" % workspace_id,
                                body={"email": "viewer@example.com", "name": "Friend", "role": "viewer"},
                                token=token)
        viewer = self.node.call("POST", "/api/session/accept",
                                body={"token": invite.json()["token"]}).json()["token"]
        refused = self.node.call("POST", "/api/tools/enable", body={"provider": "fixture"}, token=viewer)
        self.assertEqual(refused.status, 403)
        row = self.admin("GET", "/api/admin/audit?limit=1").json()["events"][0]
        self.assertEqual(row["action"], "role.denied")
        self.assertEqual(row["outcome"], "denied")
        self.assertEqual(row["workspaceId"], workspace_id)
        self.assertEqual((row["actorKind"], row["actorId"]), ("member", row["memberId"]))
        self.assertEqual(row["detail"], {"route": "/api/tools/enable", "required": "editor", "role": "viewer"})
        self.assertEqual(row["requestId"], refused.header("x-request-id"))
        # A caller the node cannot identify is not recorded at all.
        before = self.node.count("audit")
        anonymous = self.node.call("POST", "/api/tools/enable", body={"provider": "fixture"})
        self.assertEqual(anonymous.status, 401)
        self.assertEqual(self.node.count("audit"), before)

    def test_a_refused_operator_action_is_recorded_without_inventing_a_workspace(self):
        token, workspace_id = self.owner()
        missing = self.admin("POST", "/api/admin/workspaces/%s/suspend" % UNKNOWN, body={"reason": "x"})
        self.assertEqual(missing.status, 404)
        row = self.admin("GET", "/api/admin/audit?limit=1").json()["events"][0]
        self.assertEqual(row["action"], "workspace.suspend.refused")
        self.assertEqual(row["outcome"], "denied")
        self.assertIsNone(row["workspaceId"])
        self.assertEqual((row["actorKind"], row["actorId"]), ("operator", "operator"))
        self.assertEqual((row["targetKind"], row["targetId"]), ("workspace", UNKNOWN))
        self.assertEqual(row["requestId"], missing.header("x-request-id"))
        refused = self.admin("POST", "/api/admin/workspaces/%s/delete" % workspace_id, body={"confirm": "wrong"})
        self.assertEqual(refused.status, 400)
        row = self.admin("GET", "/api/admin/audit?workspace=%s" % workspace_id).json()["events"][0]
        self.assertEqual(row["action"], "workspace.delete.refused")
        self.assertEqual(row["detail"]["code"], "confirm_mismatch")
        self.assertEqual(row["workspaceId"], workspace_id)

    def workspace_rows(self, pattern):
        """The workspace database's own audit rows whose event matches a pattern."""
        db = sqlite3.connect(str(self.node.dir / "workspace.db"))
        self.addCleanup(db.close)
        db.row_factory = sqlite3.Row
        return db.execute("SELECT * FROM audit WHERE event LIKE ? ORDER BY id", (pattern,)).fetchall()

    def test_the_history_deletion_row_names_the_actor_the_target_and_the_request(self):
        token, workspace_id = self.owner()
        deleted = self.node.call("POST", HISTORY_ROUTE, token=token)
        self.assertEqual(deleted.status, 200, deleted.raw)
        rows = self.workspace_rows("agent.history.%")
        self.assertEqual([row["event"] for row in rows], ["agent.history.deleted"])
        row = rows[0]
        self.assertEqual(row["outcome"], "ok")
        self.assertEqual((row["target_kind"], row["target_id"]), ("history", None))
        self.assertEqual(row["actor_kind"], "member")
        self.assertEqual(row["request_id"], deleted.header("x-request-id"))
        self.assertEqual(row["detail"], "{}")
        # The control database names the same attempt for the same member, and
        # answers the same request id.
        event = self.node.call("GET", "/api/audit?limit=1", token=token).json()["events"][0]
        self.assertEqual(event["action"], "agent.history.deleted")
        self.assertEqual(event["actorId"], row["actor_id"])
        self.assertEqual(event["actorId"], event["memberId"])
        self.assertEqual((event["targetKind"], event["targetId"]), ("history", None))
        self.assertEqual(event["outcome"], "ok")
        self.assertEqual(event["requestId"], deleted.header("x-request-id"))

    def test_a_refused_history_deletion_is_recorded_and_leaves_no_history_row(self):
        token, workspace_id = self.owner()
        invite = self.node.call("POST", "/api/workspaces/%s/invites" % workspace_id,
                                body={"email": "editor@example.com", "name": "Editor", "role": "editor"},
                                token=token)
        self.assertEqual(invite.status, 200, invite.raw)
        editor = self.node.call("POST", "/api/session/accept",
                                body={"token": invite.json()["token"]}).json()["token"]
        refused = self.node.call("POST", HISTORY_ROUTE, token=editor)
        self.assertEqual(refused.status, 403, refused.raw)
        row = self.node.call("GET", "/api/audit?limit=1", token=token).json()["events"][0]
        self.assertEqual(row["action"], "role.denied")
        self.assertEqual(row["outcome"], "denied")
        self.assertEqual(row["detail"], {"route": metrics.route_label(HISTORY_ROUTE), "required": "owner",
                                         "role": "editor"})
        self.assertEqual(row["requestId"], refused.header("x-request-id"))
        self.assertEqual(self.workspace_rows("agent.history.%"), [])


class ShareAuditTests(unittest.TestCase):
    """The share paths: a row for a share created, imported and revoked, and for a refusal."""

    def setUp(self):
        audit.clear()
        self.addCleanup(audit.clear)
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.dir = Path(self.temp.name)

    def workspace(self, name):
        workspace = Workspace(str(self.dir / name))
        self.addCleanup(workspace.close)
        return workspace

    def rows(self, workspace, event):
        return workspace.db.execute("SELECT * FROM audit WHERE event=? ORDER BY id", (event,)).fetchall()

    def pair(self):
        """Two workspaces that follow each other, as the Circle tests build them."""
        left, right = self.workspace("left.db"), self.workspace("right.db")
        left.save(archive([leg("left")]), 0)
        right.save(archive([leg("right", note="right outbound")]), 0)
        for workspace, handle, name in ((left, "northwind", "North Wind"), (right, "southstar", "South Star")):
            workspace.circle.set_identity(handle, name, "signal")
            workspace.circle_publish(public_snapshot(len(workspace.state()["state"]["flights"])))
        left.circle_import_passport(right.circle.passport_document(), confirm_pin=True)
        request = left.circle_follow_request(right.circle.passport_id)
        right.circle_follow_import(request)
        accept = right.circle_follow_accept(left.circle.passport_id)
        left.circle_follow_import(accept)
        return left, right

    def test_a_share_is_recorded_when_it_is_created_imported_and_revoked(self):
        left, right = self.pair()
        document = right.circle_share([right.state()["state"]["flights"][0]["id"]])
        created = self.rows(right, "circle.share.created")
        self.assertEqual([(row["target_kind"], row["target_id"], row["outcome"], row["detail"])
                          for row in created], [("share", document["shareId"], "ok", "{}")])
        result = left.circle_import_share(document)
        self.assertTrue(result["imported"])
        self.assertEqual([(row["target_kind"], row["target_id"], row["outcome"]) for row in
                          self.rows(left, "circle.share.imported")], [("share", document["shareId"], "ok")])
        right.circle_revoke_share(document["shareId"])
        self.assertEqual([(row["target_kind"], row["target_id"], row["outcome"]) for row in
                          self.rows(right, "circle.share.revoked")], [("share", document["shareId"], "ok")])
        # A replay is an action that completed: it is recorded, and it names the same share.
        self.assertFalse(left.circle_import_share(document)["imported"])
        self.assertEqual(len(self.rows(left, "circle.share.imported")), 2)
        # No row carries a flight, a note or a share document.
        for workspace in (left, right):
            blob = json.dumps([dict(row) for row in workspace.db.execute("SELECT * FROM audit")])
            self.assertNotIn("outbound", blob)
            self.assertNotIn("12A", blob)

    def test_a_share_the_node_refused_is_recorded_as_denied(self):
        workspace = self.workspace("alone.db")
        workspace.save(archive([leg("f1")]), 0)
        with self.assertRaises(CircleError):
            workspace.circle_share(["f1"])
        with self.assertRaises(CircleError):
            workspace.circle_import_share({"format": "not-a-shared-logbook"})
        with self.assertRaises(CircleError):
            workspace.circle_revoke_share("shr_" + "0" * 32)
        rows = workspace.db.execute("SELECT * FROM audit WHERE outcome='denied' ORDER BY id").fetchall()
        self.assertEqual([row["event"] for row in rows],
                         ["circle.share.created", "circle.share.imported", "circle.share.revoked"])
        # What was attempted is named; an id the node never issued is named only as the attempt.
        self.assertEqual([(row["target_kind"], row["target_id"]) for row in rows],
                         [("share", None), ("share", None), ("share", "shr_" + "0" * 32)])
        for row in rows:
            self.assertEqual(json.loads(row["detail"])["code"], "CircleError")
        self.assertEqual(workspace.circle_shares()["shares"], [])
        self.assertEqual(len(workspace.state()["state"]["flights"]), 1)
