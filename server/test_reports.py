"""HTTP tests for the node's queue of data reports: a real service on loopback.

A traveller files the five words the page built; the node stores them, answers
with a receipt, and the operator reads and triages them with the admin token.
Every request goes over a real socket, and nothing here leaves the machine.

Author: HugoXK. Python standard library only.
"""
import json
import pathlib
import sqlite3
import tempfile
import unittest

from reports import (MAX_NOTE, MAX_OPEN, MAX_REPORTS, MAX_SUBJECT, MAX_TIER, PARTS, REASONS, ReportError,
                     ReportStore, report_session_key)
from test_github_routes import Flow, Node, control_values

ADMIN = "admin-" + "0123456789abcdef" * 2
MARKER = "REPORT-QUEUE-PRIVATE-MARKER"
STATE = {
    "version": 2,
    "missions": [],
    "flights": [{
        "id": "console-flight",
        "date": "2026-01-02",
        "from": "PVG",
        "to": "SFO",
        "status": "flown",
        "marketingCarrier": "MU",
        "aircraftActual": "B789",
        "flightNumber": "MU1",
        "registration": "B-1234",
        "seat": "12A",
        "note": MARKER,
    }],
}
REPORT = {"subject": "机型 B741 · 747-400", "reason": "wrong", "note": "座位数应为 416",
          "asOf": "2026-09", "tier": "证据包"}


def stored_text_hits(values, secrets):
    """Every (table, column, rowid, secret) where a stored text value holds one
    of the secrets.

    Only text values are searched. A binary value — a digest, a timestamp, a
    float — is not a place a flight value, an address or a token is stored in,
    and its bytes can spell a short value by chance; `LeakCheckTests` shows the
    case this replaces.
    """
    hits = []
    for table, column, rowid, value in values:
        if not isinstance(value, str):
            continue
        for secret in secrets:
            if secret in value:
                hits.append((table, column, rowid, secret))
    return hits


class LeakCheckTests(unittest.TestCase):
    """The leak check reads the values a table holds, not the page's bytes.

    The check used to search the control database's own bytes for every
    private value. A three-byte value turns up there by chance: measured on
    this suite, an index entry whose workspace id ended in "12" and whose next
    column was a timestamp float — whose first byte is 0x41 — read "12A"
    together, and no row of any table held a seat. That failed the suite about
    once in a hundred and fifty runs and named a value nobody had stored.
    """

    def build(self, rows):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        path = pathlib.Path(directory.name) / "control.db"
        connection = sqlite3.connect(str(path))
        connection.execute("CREATE TABLE invites_workspace("
                           "workspace_id TEXT, expires REAL, used INTEGER, secret_hash BLOB)")
        connection.executemany("INSERT INTO invites_workspace VALUES (?, ?, ?, ?)", rows)
        connection.commit()
        values = list(control_values(path))
        connection.close()
        return path, values

    def test_a_short_value_between_two_stored_values_is_not_a_leak(self):
        # The id ends in "12" and the timestamp beside it begins with 0x41, so
        # the file's bytes hold "12A" while no value does.
        path, values = self.build([("ws_7f5b9e1eb93d4e2eaf93da9429b7f012", 1797604282.5, 1, None)])
        self.assertIn(b"12A", path.read_bytes())
        self.assertEqual([value for _, _, _, value in values if isinstance(value, str)],
                         ["ws_7f5b9e1eb93d4e2eaf93da9429b7f012"])
        self.assertEqual(stored_text_hits(values, ("12A",)), [])

    def test_a_short_value_stored_as_text_is_a_leak(self):
        # A value the node would never store, written the way a real leak is
        # stored: as text in a column, read back by the same reader.
        _, values = self.build([("ws_7f5b9e1eb93d4e2eaf93da9429b7f012", 1797604282.5, 1, None),
                                ("seat 12A", 1797604282.5, 0, None)])
        self.assertEqual(stored_text_hits(values, ("12A",)),
                         [("invites_workspace", "workspace_id", 2, "12A")])
        self.assertEqual(stored_text_hits(values, ("MU1", "PVG", "B789")), [])

    def test_a_binary_value_is_not_searched(self):
        _, values = self.build([("ws_7f5b9e1eb93d4e2eaf93da9429b7f012", 1797604282.5, 1,
                                b"\x31\x32\x41" + bytes(29))])
        self.assertEqual([value for _, column, _, value in values if column == "secret_hash"],
                         [b"\x31\x32\x41" + bytes(29)])
        self.assertEqual(stored_text_hits(values, ("12A",)), [])


class ReportQueueTests(Flow, unittest.TestCase):
    """A loopback node with an identity layer and an admin token."""

    hosted = False
    environment = {"AERION_ADMIN_TOKEN": ADMIN}

    def admin(self, method, path, body=None, **kwargs):
        kwargs.setdefault("token", ADMIN)
        return self.request(method, path, body=body, **kwargs)

    def owner(self):
        claimed = self.claim()
        self.assertEqual(claimed.status, 200, claimed.raw)
        self.assertTrue(claimed.json()["operator"], "this node has an operator console")
        return claimed.json()["token"], claimed.json()["workspace"]["id"]

    def viewer(self, owner, workspace_id):
        invite = self.request("POST", "/api/workspaces/%s/invites" % workspace_id,
                              body={"email": "viewer@example.com", "name": "审阅者", "role": "viewer"}, token=owner)
        self.assertEqual(invite.status, 200, invite.raw)
        accepted = self.request("POST", "/api/session/accept", body={"token": invite.json()["token"]})
        self.assertEqual(accepted.status, 200, accepted.raw)
        return accepted.json()["token"]

    def words(self, row):
        return {key: row[key] for key in PARTS}

    def test_a_report_is_stored_as_the_page_wrote_it_and_triaged_without_deleting(self):
        owner, workspace_id = self.owner()
        viewer = self.viewer(owner, workspace_id)
        # A read-only member may file: a report changes nothing in an archive.
        filed = self.request("POST", "/api/reports", body=REPORT, token=viewer)
        self.assertEqual(filed.status, 201, filed.raw)
        self.assertEqual(filed.header("cache-control"), "no-store")
        receipt = filed.json()["report"]
        self.assertRegex(receipt["id"], r"^rp_[0-9a-f]{16}$")
        self.assertEqual(receipt["status"], "open")
        self.assertEqual(sorted(receipt), ["id", "receivedAt", "status"])
        self.assertEqual(self.node.count("reports"), 1)
        # The overview carries the count of the reports waiting, and no word of
        # any of them.
        overview = self.admin("GET", "/api/admin/overview").json()
        self.assertEqual(overview["reports"], {"open": 1, "stored": 1, "maxOpen": MAX_OPEN, "max": MAX_REPORTS})
        self.assertNotIn(REPORT["note"], json.dumps(overview, ensure_ascii=False))
        self.assertNotIn(REPORT["subject"], json.dumps(overview, ensure_ascii=False))

        listed = self.admin("GET", "/api/admin/reports?status=open").json()
        self.assertEqual(listed["counts"], {"open": 1, "accepted": 0, "rejected": 0, "duplicate": 0})
        self.assertEqual(listed["capacity"], {"open": 1, "maxOpen": MAX_OPEN, "stored": 1, "max": MAX_REPORTS})
        self.assertEqual(len(listed["reports"]), 1)
        row = listed["reports"][0]
        # The stored text is the text the page sent, word for word.
        self.assertEqual(self.words(row), REPORT)
        self.assertEqual(row["id"], receipt["id"])
        self.assertEqual(row["receivedAt"], receipt["receivedAt"])
        self.assertEqual(row["status"], "open")
        self.assertEqual(row["history"], [])
        self.assertEqual(sorted(row), ["asOf", "history", "id", "note", "reason", "receivedAt", "status",
                                       "subject", "tier", "updatedAt"])
        self.assertEqual(self.admin("GET", "/api/admin/reports").json()["reports"], listed["reports"])
        self.assertEqual(self.admin("GET", "/api/admin/reports/" + receipt["id"]).json()["report"], row)

        # Triage records a decision and deletes nothing; a second decision is
        # appended, and the report keeps both with its text unchanged.
        first = self.admin("POST", "/api/admin/reports/%s/resolve" % receipt["id"],
                           body={"status": "accepted", "note": "已核对目录，下一版修正"})
        self.assertEqual(first.status, 200, first.raw)
        self.assertEqual(first.json()["report"]["status"], "accepted")
        second = self.admin("POST", "/api/admin/reports/%s/resolve" % receipt["id"],
                            body={"status": "duplicate"})
        self.assertEqual(second.status, 200, second.raw)
        row = second.json()["report"]
        self.assertEqual(row["status"], "duplicate")
        self.assertEqual([(item["status"], item["note"]) for item in row["history"]],
                         [("accepted", "已核对目录，下一版修正"), ("duplicate", "")])
        self.assertEqual(self.words(row), REPORT)
        self.assertEqual(self.node.count("reports"), 1)
        self.assertEqual(self.node.count("report_events"), 2)
        self.assertEqual(self.admin("GET", "/api/admin/overview").json()["reports"],
                         {"open": 0, "stored": 1, "maxOpen": MAX_OPEN, "max": MAX_REPORTS})
        self.assertEqual(self.admin("GET", "/api/admin/reports?status=open").json()["reports"], [])
        self.assertEqual(self.admin("GET", "/api/admin/reports?status=duplicate").json()["counts"],
                         {"open": 0, "accepted": 0, "rejected": 0, "duplicate": 1})
        # The operator's own action is in the node's audit, without any text.
        # The operator's reads of the console are recorded there too, so the
        # triage rows are read from the answer and not from its first places.
        events = [event for event in self.admin("GET", "/api/admin/audit?limit=20").json()["events"]
                  if event["action"] == "report.triaged"]
        self.assertEqual([event["action"] for event in events], ["report.triaged", "report.triaged"])
        self.assertEqual(events[0]["detail"], {"report": receipt["id"], "status": "duplicate", "operator": "operator"})
        self.assertEqual(events[0]["operator"], "operator")
        self.assertIsNone(events[0]["workspaceId"])
        self.assertIsNone(events[0]["memberId"])

        # What is not a decision is refused, and an unknown report is a 404.
        for body in ({"status": "open"}, {"status": "deleted"}, {}, {"status": "accepted", "note": 5},
                     {"status": "accepted", "note": "字" * 201}):
            refused = self.admin("POST", "/api/admin/reports/%s/resolve" % receipt["id"], body=body)
            self.assertEqual(refused.status, 400, body)
            self.assertEqual(refused.json()["code"], "report_invalid")
        unknown = "rp_" + "0" * 16
        missing = self.admin("POST", "/api/admin/reports/%s/resolve" % unknown, body={"status": "accepted"})
        self.assertEqual(missing.status, 404)
        self.assertEqual(missing.json()["code"], "report_not_found")
        self.assertEqual(self.admin("GET", "/api/admin/reports/" + unknown).status, 404)
        self.assertEqual(self.admin("GET", "/api/admin/reports?status=nope").status, 400)
        self.assertEqual(self.admin("GET", "/api/admin/reports?limit=many").status, 400)
        self.assertEqual(self.admin("GET", "/api/admin/reports/%s/resolve" % receipt["id"]).status, 404)
        self.assertEqual(self.node.count("report_events"), 2)

    def test_a_stored_report_holds_no_flight_field_no_identifier_and_no_session_token(self):
        owner, workspace_id = self.owner()
        viewer = self.viewer(owner, workspace_id)
        saved = self.request("POST", "/api/state", body={"revision": 0, "state": STATE}, token=owner)
        self.assertEqual(saved.status, 200, saved.raw)
        # A body that carries anything but the five words is refused whole,
        # and a body that misses one of them is refused too.
        for extra in ({"flightNumber": "MU1"}, {"registration": "B-1234"}, {"seat": "12A"},
                      {"flights": STATE["flights"]}, {"token": owner}, {"sessionId": "ses_" + "0" * 32},
                      {"email": "viewer@example.com"}, {"workspaceId": workspace_id}):
            refused = self.request("POST", "/api/reports", body=dict(REPORT, **extra), token=viewer)
            self.assertEqual(refused.status, 400, extra)
            self.assertEqual(refused.json()["code"], "report_invalid")
        partial = dict(REPORT)
        del partial["note"]
        self.assertEqual(self.request("POST", "/api/reports", body=partial, token=viewer).status, 400)
        self.assertEqual(self.request("POST", "/api/reports", body=[REPORT], token=viewer).status, 400)
        self.assertEqual(self.node.count("reports"), 0)

        filed = self.request("POST", "/api/reports", body=REPORT, token=viewer)
        self.assertEqual(filed.status, 201, filed.raw)
        listed = self.admin("GET", "/api/admin/reports")
        detail = self.admin("GET", "/api/admin/reports/" + filed.json()["report"]["id"])

        # The table's columns are the queue's own: no flight field by name,
        # and the one row holds the five words and the bookkeeping.
        connection = sqlite3.connect(str(self.node.dir / "workspace.db.control.db"), timeout=15)
        try:
            columns = [row[1] for row in connection.execute("PRAGMA table_info(reports)")]
            rows = connection.execute("SELECT * FROM reports").fetchall()
            events = connection.execute("SELECT * FROM report_events").fetchall()
        finally:
            connection.close()
        self.assertEqual(columns, ["id", "subject", "reason", "note", "as_of", "tier", "received",
                                   "status", "updated"])
        self.assertEqual(len(rows), 1)
        self.assertEqual(events, [])
        session_id = owner[len("aer1s_"):].rsplit(".", 1)[0]
        self.assertNotIn(session_id, json.dumps(rows, ensure_ascii=False))

        # Nothing in the answers or the log is a flight value, a session, an
        # address or a token.
        private = (MARKER, "console-flight", "MU1", "B789", "B-1234", "12A", "PVG",
                   "owner@example.com", "viewer@example.com", owner, viewer, ADMIN)
        for response in (filed, listed, detail):
            self.assertEqual(response.header("cache-control"), "no-store")
            blob = json.dumps(response.json(), ensure_ascii=False)
            for secret in private:
                self.assertNotIn(secret, blob)
            self.assertNotIn("flights", blob)
        logged = json.dumps(self.node.records, ensure_ascii=False)
        for secret in private + (REPORT["note"],):
            self.assertNotIn(secret, logged)
        # The control database holds no flight value, no token and no session
        # secret anywhere. Every value of every table is read back and searched
        # as text, which is how a stored flight value, token or secret would be
        # there.
        secrets = (MARKER, "console-flight", "MU1", "B789", "B-1234", "12A", "PVG", owner, viewer, ADMIN,
                   owner.rsplit(".", 1)[1], viewer.rsplit(".", 1)[1])
        values = self.node.control_values()
        self.assertEqual(stored_text_hits(values, secrets), [])
        # A member's address is the identity layer's own column: it may stand
        # there, and nowhere else in the control database.
        addresses = ("owner@example.com", "viewer@example.com")
        self.assertEqual({(table, column) for table, column, _, _ in stored_text_hits(values, addresses)}
                         - {("members", "email"), ("invites", "email"), ("identities", "login")}, set())
        # The file's own bytes are searched as well, for the values long enough
        # that no page can spell them: a three- or four-byte value (a seat, an
        # airport code, a flight number, a type) turns up where a text value
        # ends and the binary value beside it begins. Measured on this suite:
        # an index entry whose workspace id ended in "12" and whose next column
        # was a timestamp float, whose first byte is 0x41, read "12A" together
        # while no row of any table held a seat — about once in a hundred and
        # fifty runs. LeakCheckTests says both directions of this.
        stored = self.node.control_bytes()
        for secret in secrets:
            if len(secret) >= 6:
                self.assertNotIn(secret.encode("utf-8"), stored)
        row_blob = json.dumps(rows, ensure_ascii=False)
        for secret in private:
            self.assertNotIn(secret, row_blob)

    def test_the_node_refuses_what_the_page_would_never_send(self):
        owner, _ = self.owner()

        def file(**changes):
            body = dict(REPORT)
            body.update(changes)
            return self.request("POST", "/api/reports", body=body, token=owner)

        # What the page itself can send is stored as sent: nothing is trimmed.
        spaced = {"subject": "整体数据", "reason": "stale", "note": "  前后有空格  ", "asOf": "", "tier": ""}
        for ok in ({"note": ""}, {"note": "字" * MAX_NOTE}, {"asOf": "2026-09-30"},
                   {"reason": "artwork", "tier": ""}):
            self.assertEqual(file(**ok).status, 201, ok)
        self.assertEqual(file(**spaced).status, 201)
        newest = self.admin("GET", "/api/admin/reports?limit=1").json()["reports"][0]
        self.assertEqual(self.words(newest), spaced)

        for bad in ({"reason": "other"}, {"reason": "spam"}, {"reason": ""}, {"reason": None}, {"reason": 5},
                    {"note": "字" * (MAX_NOTE + 1)}, {"note": 5}, {"note": None}, {"note": "含\x00控制符"},
                    {"note": "含\x7f删除符"},
                    {"subject": ""}, {"subject": "   "}, {"subject": "字" * (MAX_SUBJECT + 1)},
                    {"subject": "两行\n条目"}, {"subject": 5},
                    {"asOf": "2026.09"}, {"asOf": "2026-9"}, {"asOf": "2026-09-30T10:00"}, {"asOf": "2026-09-300"},
                    {"tier": "字" * (MAX_TIER + 1)}, {"tier": "带\t制表符"}):
            refused = file(**bad)
            self.assertEqual(refused.status, 400, bad)
            self.assertEqual(refused.json()["code"], "report_invalid")
        self.assertEqual(self.node.count("reports"), 5)

    def test_a_session_may_file_five_reports_a_minute(self):
        owner, workspace_id = self.owner()
        for index in range(5):
            filed = self.request("POST", "/api/reports", body=dict(REPORT, note="第 %d 条" % index), token=owner)
            self.assertEqual(filed.status, 201, index)
        limited = self.request("POST", "/api/reports", body=REPORT, token=owner)
        self.assertEqual(limited.status, 429)
        self.assertEqual(limited.json()["code"], "report_rate_limited")
        self.assertEqual(self.node.count("reports"), 5)
        # The limit is per session, as the node states it: a second session of
        # the same member is a second session.
        again = self.request("POST", "/api/session/reenter",
                            body={"email": "owner@example.com", "workspaceId": workspace_id})
        self.assertEqual(again.status, 200, again.raw)
        self.assertEqual(self.request("POST", "/api/reports", body=REPORT, token=again.json()["token"]).status, 201)
        self.assertEqual(self.node.count("reports"), 6)

    def test_the_two_sides_of_the_queue_answer_only_their_own_credential(self):
        owner, workspace_id = self.owner()
        filed = self.request("POST", "/api/reports", body=REPORT, token=owner)
        ident = filed.json()["report"]["id"]
        # Filing needs a session: anonymous, a wrong token and a GET are refused.
        self.assertEqual(self.request("POST", "/api/reports", body=REPORT).status, 401)
        wrong = self.request("POST", "/api/reports", body=REPORT, token="wrong-" + "0" * 40)
        self.assertEqual(wrong.status, 401)
        self.assertEqual(wrong.json()["code"], "auth_required")
        self.assertEqual(self.request("GET", "/api/reports", token=owner).status, 404)
        # Reading and triaging need the operator's token, never a member's.
        for method, path, body in (("GET", "/api/admin/reports", None),
                                   ("GET", "/api/admin/reports/" + ident, None),
                                   ("POST", "/api/admin/reports/%s/resolve" % ident, {"status": "accepted"})):
            for token in (None, owner, "wrong-" + "0" * 40):
                refused = self.request(method, path, body=body, token=token)
                self.assertEqual(refused.status, 401, (method, path, token))
                self.assertEqual(refused.json()["code"], "admin_unauthorized")
            cross_site = self.request(method, path, body=body, token=ADMIN,
                                      headers={"Sec-Fetch-Site": "cross-site"})
            self.assertEqual(cross_site.status, 403)
        self.assertEqual(self.node.count("report_events"), 0)
        # A suspended workspace files nothing, like every other path it has:
        # the suspension ended the session, so the node asks for a sign-in.
        suspended = self.admin("POST", "/api/admin/workspaces/%s/suspend" % workspace_id, body={"reason": "abuse"})
        self.assertEqual(suspended.status, 200, suspended.raw)
        refused = self.request("POST", "/api/reports", body=REPORT, token=owner)
        self.assertEqual(refused.status, 401)
        self.assertEqual(refused.json()["code"], "auth_required")
        self.assertEqual(self.node.count("reports"), 1)

    def test_a_node_without_the_identity_layer_has_no_queue(self):
        node = Node(self, tenancy=False)
        token = node.call("GET", "/api/session").json()["token"]
        response = node.call("POST", "/api/reports", body=REPORT, token=token)
        self.assertEqual(response.status, 404)
        self.assertEqual(response.json()["error"], "Not found")
        self.assertEqual(node.call("GET", "/api/admin/reports", token=ADMIN).status, 404)

    def test_a_node_without_an_operator_has_no_queue(self):
        # A report is handed to an operator. A node that has no operator
        # console could store reports nobody can ever read, so it has no route
        # and the page is told there is nobody to hand one to.
        node = Node(self, environment={"AERION_ADMIN_TOKEN": ""})
        claimed = node.call("POST", "/api/session/claim",
                            body={"name": "Hugo", "email": "owner@example.com", "workspaceName": "主档案"})
        self.assertEqual(claimed.status, 200, claimed.raw)
        self.assertFalse(claimed.json()["operator"])
        response = node.call("POST", "/api/reports", body=REPORT, token=claimed.json()["token"])
        self.assertEqual(response.status, 404)
        self.assertEqual(response.json()["error"], "Not found")
        self.assertEqual(node.call("GET", "/api/admin/reports", token=ADMIN).status, 404)


class ReportStoreTests(unittest.TestCase):
    """The queue itself, over an in-memory database."""

    def setUp(self):
        self.db = sqlite3.connect(":memory:", isolation_level=None)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA foreign_keys=ON")
        self.ticks = 0

        def clock():
            self.ticks += 1
            return "2026-12-18T00:00:%02d+00:00" % self.ticks

        self.store = ReportStore(self.db, clock=clock)

    def tearDown(self):
        self.db.close()

    def test_the_backlog_is_bounded_by_refusing_and_never_by_dropping(self):
        for index in range(MAX_OPEN):
            self.store.add(dict(REPORT, note="第 %d 条" % index))
        with self.assertRaises(ReportError) as caught:
            self.store.add(REPORT)
        self.assertEqual(caught.exception.status, 409)
        self.assertEqual(caught.exception.code, "report_queue_full")
        listing = self.store.listing(limit=MAX_OPEN)
        self.assertEqual(listing["capacity"], {"open": MAX_OPEN, "maxOpen": MAX_OPEN,
                                               "stored": MAX_OPEN, "max": MAX_REPORTS})
        self.assertEqual(self.store.summary(), {"open": MAX_OPEN, "stored": MAX_OPEN,
                                                "maxOpen": MAX_OPEN, "max": MAX_REPORTS})
        self.assertEqual(listing["reports"][-1]["note"], "第 0 条", "the oldest report is still here")
        # The operator's own decision makes room: a triaged report leaves the
        # backlog and stays in the table with its history.
        oldest = listing["reports"][-1]["id"]
        resolved = self.store.resolve(oldest, "rejected", "不在这个节点的范围内")
        self.assertEqual(resolved["status"], "rejected")
        self.assertEqual(len(resolved["history"]), 1)
        self.assertEqual(self.store.listing()["capacity"]["open"], MAX_OPEN - 1)
        self.assertEqual(self.store.listing()["capacity"]["stored"], MAX_OPEN)
        self.assertEqual(self.store.summary()["open"], MAX_OPEN - 1)
        self.assertEqual(self.store.add(REPORT)["status"], "open")

    def test_a_listing_filters_by_state_and_bounds_its_limit(self):
        first = self.store.add(REPORT)
        second = self.store.add(dict(REPORT, subject="航司 MU · China Eastern"))
        self.store.resolve(first["id"], "rejected", "不在范围内")
        self.assertEqual([row["id"] for row in self.store.listing(status="open")["reports"]], [second["id"]])
        self.assertEqual([row["id"] for row in self.store.listing(status="rejected")["reports"]], [first["id"]])
        self.assertEqual([row["id"] for row in self.store.listing()["reports"]], [second["id"], first["id"]])
        self.assertEqual(len(self.store.listing(limit=1)["reports"]), 1)
        self.assertEqual(len(self.store.listing(limit=0)["reports"]), 1)
        self.assertEqual(len(self.store.listing(limit=10 ** 6)["reports"]), 2)
        for bad in ("many", "1.5", None, "-"):
            with self.assertRaises(ReportError):
                self.store.listing(limit=bad)
        with self.assertRaises(ReportError):
            self.store.listing(status="closed")
        with self.assertRaises(ReportError) as caught:
            self.store.resolve("rp_" + "0" * 16, "accepted")
        self.assertEqual(caught.exception.status, 404)

    def test_the_session_key_is_a_digest_and_the_reasons_are_the_page_s(self):
        key = report_session_key({"session": {"id": "ses_abc"}})
        self.assertRegex(key, r"^[0-9a-f]{64}$")
        self.assertNotIn("ses_abc", key)
        self.assertEqual(key, report_session_key({"session": {"id": "ses_abc"}}))
        self.assertNotEqual(key, report_session_key({"session": {"id": "ses_abd"}}))
        self.assertRegex(report_session_key(None), r"^[0-9a-f]{64}$")
        self.assertEqual(REASONS, ("stale", "wrong", "missing", "artwork"))


if __name__ == "__main__":
    unittest.main()
