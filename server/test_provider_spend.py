"""Unit tests for #81: provider spend metering, quota, price table and report.

The provider is the aviation fixture from ``test_aviation_tools``. Its opener
never reaches the network, so every test can assert whether egress was attempted
and that a refusal happens before it.
"""
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path

import provider_spend
from billing import BillingError
from aviation_tools import PROVIDER_UNAVAILABLE
from provider_spend import (
    PRICE_FORMAT,
    PROVIDER_PRICE_UNKNOWN,
    PROVIDER_QUOTA_EXHAUSTED,
    PROVIDER_SPEND_INVALID_CONFIG,
    PROVIDER_SPEND_READ_ERROR,
    PROVIDER_SPEND_UNAVAILABLE,
    PROVIDER_SPEND_UNCONFIGURED,
    ProviderSpendError,
    ProviderSpendGate,
    build_report,
    load_config,
)
from service import Workspace
from tenancy import Registry
from test_aviation_tools import FakeOpener, FixtureProvider, build

WORKSPACE = "local"
TRAVELLER = "mem_a"
TOOL = "search_flight_candidates"
PROVIDER = "fixture"
MONTH = "2026-12"


def price_table(amount=25, currency="USD", entries=None, table_currency=None):
    if entries is not None:
        prices = entries
    else:
        prices = {PROVIDER: {TOOL: {"amountMinor": amount, "currency": currency}}}
    return {"format": PRICE_FORMAT, "currency": table_currency or currency, "prices": prices}


def write_table(directory, document):
    path = Path(directory) / "prices.json"
    path.write_text(json.dumps(document), encoding="utf-8")
    return str(path)


def environment(directory, *, quota=1000, document=None):
    path = write_table(directory, document if document is not None else price_table())
    env = {"AERION_PROVIDER_PRICES_FILE": path}
    if quota is not None:
        env["AERION_PROVIDER_SPEND_QUOTA"] = str(quota)
    return env


class Clock:
    def __init__(self, value="2026-12-15T08:00:00+00:00"):
        self.value = value

    def __call__(self):
        return self.value


def payload(day):
    return {"dateFrom": "2026-12-%02d" % day, "dateTo": "2026-12-%02d" % day}


class ConfigTests(unittest.TestCase):
    def test_unset_configuration_is_typed_and_fails_closed(self):
        for env in ({}, {"AERION_PROVIDER_SPEND_QUOTA": "100"},
                    {"AERION_PROVIDER_PRICES_FILE": "/tmp/x.json"}):
            with self.assertRaises(ProviderSpendError) as error:
                load_config(env)
            self.assertEqual(error.exception.code, PROVIDER_SPEND_UNCONFIGURED)

    def test_invalid_configuration_is_typed(self):
        with tempfile.TemporaryDirectory() as directory:
            good = environment(directory, quota=100)
            cases = [
                dict(good, AERION_PROVIDER_SPEND_QUOTA="abc"),
                dict(good, AERION_PROVIDER_SPEND_QUOTA="-1"),
                dict(good, AERION_PROVIDER_SPEND_QUOTA="1.5"),
                dict(good, AERION_PROVIDER_PRICES_FILE=str(Path(directory) / "missing.json")),
            ]
            for index, env in enumerate(cases):
                with self.assertRaises(ProviderSpendError, msg=index) as error:
                    load_config(env)
                self.assertEqual(error.exception.code, PROVIDER_SPEND_INVALID_CONFIG)
            documents = [
                "not json",
                {"format": "wrong", "currency": "USD", "prices": {}},
                {"format": PRICE_FORMAT, "currency": "usd", "prices": {}},
                {"format": PRICE_FORMAT, "currency": "US", "prices": {}},
                price_table(table_currency="USD", currency="EUR"),
                {"format": PRICE_FORMAT, "currency": "USD",
                 "prices": {PROVIDER: {TOOL: {"amountMinor": -1, "currency": "USD"}}}},
                {"format": PRICE_FORMAT, "currency": "USD",
                 "prices": {PROVIDER: {TOOL: {"amountMinor": True, "currency": "USD"}}}},
                {"format": PRICE_FORMAT, "currency": "USD",
                 "prices": {PROVIDER: {TOOL: {"amountMinor": 10, "currency": "EUR"}}}},
                {"format": PRICE_FORMAT, "currency": "USD",
                 "prices": {PROVIDER: {TOOL: {"amountMinor": 10}}}},
                {"format": PRICE_FORMAT, "currency": "USD", "prices": []},
                {"format": PRICE_FORMAT, "currency": "USD", "prices": {}, "extra": 1},
            ]
            for index, document in enumerate(documents):
                env = dict(good, AERION_PROVIDER_PRICES_FILE=write_table(directory, document)
                           if not isinstance(document, str) else
                           str(Path(directory) / ("raw-%d.json" % index)))
                if isinstance(document, str):
                    Path(env["AERION_PROVIDER_PRICES_FILE"]).write_text(document, encoding="utf-8")
                with self.assertRaises(ProviderSpendError, msg=index) as error:
                    load_config(env)
                self.assertEqual(error.exception.code, PROVIDER_SPEND_INVALID_CONFIG)

    def test_a_valid_table_declares_one_explicit_currency(self):
        with tempfile.TemporaryDirectory() as directory:
            config = load_config(environment(directory, quota=250))
            self.assertEqual(config.currency, "USD")
            self.assertEqual(config.quota_minor, 250)
            self.assertEqual(config.entry(PROVIDER, TOOL), {"amountMinor": 25, "currency": "USD"})
            self.assertIsNone(config.entry(PROVIDER, "reprice_offer"))


class GateTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.ws = Workspace(str(Path(self.temp.name) / "spend.db"), cloud=True)
        self.clock = Clock()

    def tearDown(self):
        self.ws.close()
        self.temp.cleanup()

    def gate(self, env, stores=None, clock=None):
        return ProviderSpendGate(
            lambda scope: self.ws.billing if scope == WORKSPACE else None,
            lambda: [self.ws.billing] if stores is None else stores,
            environment=env, clock=clock or self.clock)

    def registry(self, env=None, provider=None, clock=None, stores=None):
        opener = FakeOpener()
        provider = provider or FixtureProvider()
        registry = build(provider, opener=opener, now=1781683200.0)
        registry.enable(WORKSPACE, TRAVELLER, PROVIDER)
        if env is not None:
            registry.set_spend_gate(self.gate(env, stores=stores, clock=clock))
        return registry, provider, opener

    def rows(self):
        return [dict(row) for row in self.ws.db.execute(
            "SELECT * FROM billing_provider_usage ORDER BY id").fetchall()]

    def test_unset_quota_blocks_before_egress_and_records_unknown(self):
        registry, provider, opener = self.registry(environment(self.temp.name, quota=None))
        answer = registry.call(TOOL, payload(1), WORKSPACE, TRAVELLER, task="t1", run_id="r1")
        self.assertEqual(answer["status"], PROVIDER_SPEND_UNCONFIGURED)
        self.assertTrue(answer["abstain"])
        self.assertEqual(provider.calls, [])
        self.assertEqual(opener.requests, [])
        row = self.rows()[0]
        self.assertEqual(row["outcome"], "refused")
        self.assertEqual(row["price_lookup"], "unconfigured")
        self.assertEqual(row["cost_status"], "unknown")
        self.assertIsNone(row["cost_minor"])
        self.assertEqual(row["reason"], PROVIDER_SPEND_UNCONFIGURED)
        self.assertEqual(row["task_key"], "t1")
        self.assertEqual(row["run_id"], "r1")
        self.assertEqual(row["units"], 1)
        self.assertEqual(row["month"], MONTH)
        self.assertEqual(row["at"], "2026-12-15T08:00:00+00:00")
        self.assertIsNone(row["currency"])

    def test_existing_brief_and_model_draft_counting_still_work_without_config(self):
        self.ws.db.execute(
            "INSERT INTO research(id,title,status,request,created,updated) VALUES(?,?,?,?,?,?)",
            ("r1", "Brief", "ready", "{}", "2026-12-01T00:00:00+00:00", "2026-12-01T00:00:00+00:00"))
        self.ws.billing.clock = self.clock
        self.ws.billing.record_model_draft("local")
        self.ws.billing.assert_brief_allowed()
        usage = self.ws.billing.usage(MONTH)
        self.assertEqual(usage["researchBriefs"], 1)
        self.assertEqual(usage["modelDrafts"], 1)
        serialized = json.dumps(self.ws.billing.status())
        for leaked in (PROVIDER, "providerSpend", "perTask", "costMinor"):
            self.assertNotIn(leaked, serialized)

    def test_valid_price_records_known_cost_and_task_identity(self):
        registry, provider, opener = self.registry(environment(self.temp.name, quota=1000))
        answer = registry.call(TOOL, payload(1), WORKSPACE, TRAVELLER, task="t1", run_id="r1")
        self.assertEqual(answer["status"], "ok")
        self.assertEqual(len(provider.calls), 1)
        self.assertEqual(len(opener.requests), 1)
        row = self.rows()[0]
        self.assertEqual(row["outcome"], "called")
        self.assertEqual(row["price_lookup"], "found")
        self.assertEqual(row["cost_status"], "known")
        self.assertEqual(row["cost_minor"], 25)
        self.assertEqual(row["currency"], "USD")
        self.assertIsNone(row["reason"])
        self.assertEqual(row["provider"], PROVIDER)
        self.assertEqual(row["tool"], TOOL)
        self.assertEqual(row["workspace"], WORKSPACE)
        self.assertEqual(row["traveller"], TRAVELLER)
        self.assertEqual(row["task_key"], "t1")
        self.assertEqual(row["run_id"], "r1")
        self.assertEqual(self.ws.billing.provider_spend_minor(MONTH, "USD"), 25)
        # Provider cost never enters a workspace billing response.
        for surface in (self.ws.billing.status(), self.ws.billing.usage(MONTH),
                        self.ws.billing.issue(MONTH)):
            serialized = json.dumps(surface)
            self.assertNotIn("providerSpend", serialized)
            self.assertNotIn("costMinor", serialized)
            self.assertNotIn("billing_provider_usage", serialized)

    def test_missing_price_entry_blocks_before_egress_and_is_never_zero(self):
        table = price_table(entries={PROVIDER: {"reprice_offer": {"amountMinor": 25, "currency": "USD"}}})
        registry, provider, opener = self.registry(environment(self.temp.name, document=table))
        answer = registry.call(TOOL, payload(1), WORKSPACE, TRAVELLER, task="t1", run_id="r1")
        self.assertEqual(answer["status"], PROVIDER_PRICE_UNKNOWN)
        self.assertEqual(answer["error"]["abstain"], True)
        self.assertEqual(provider.calls, [])
        self.assertEqual(opener.requests, [])
        row = self.rows()[0]
        self.assertEqual(row["outcome"], "refused")
        self.assertEqual(row["price_lookup"], "missing")
        self.assertEqual(row["cost_status"], "unknown")
        self.assertIsNone(row["cost_minor"])
        self.assertEqual(row["reason"], PROVIDER_PRICE_UNKNOWN)
        self.assertEqual(row["currency"], "USD")
        report = build_report([self.ws.billing.db], month=MONTH, environment=environment(self.temp.name))
        self.assertEqual(report["perProvider"][0]["costStatus"], "unknown")
        self.assertIsNone(report["perProvider"][0]["costMinor"])
        self.assertEqual(report["refusals"][0]["reason"], PROVIDER_PRICE_UNKNOWN)
        self.assertEqual(report["refusals"][0]["costStatus"], "unknown")
        self.assertEqual(report["nodeSpend"]["calledMinor"], 0)

    def test_invalid_configuration_blocks_before_egress(self):
        env = environment(self.temp.name, document=price_table(table_currency="USD", currency="EUR"))
        registry, provider, opener = self.registry(env)
        answer = registry.call(TOOL, payload(1), WORKSPACE, TRAVELLER)
        self.assertEqual(answer["status"], PROVIDER_SPEND_INVALID_CONFIG)
        self.assertEqual(provider.calls, [])
        self.assertEqual(opener.requests, [])
        row = self.rows()[0]
        self.assertEqual(row["price_lookup"], "invalid_config")
        self.assertEqual(row["cost_status"], "unknown")
        self.assertIsNone(row["cost_minor"])
        self.assertEqual(row["reason"], PROVIDER_SPEND_INVALID_CONFIG)

    def test_quota_is_enforced_before_egress_with_no_overage(self):
        registry, provider, opener = self.registry(environment(self.temp.name, quota=25))
        first = registry.call(TOOL, payload(1), WORKSPACE, TRAVELLER)
        self.assertEqual(first["status"], "ok")
        second = registry.call(TOOL, payload(2), WORKSPACE, TRAVELLER)
        self.assertEqual(second["status"], PROVIDER_QUOTA_EXHAUSTED)
        self.assertEqual(len(provider.calls), 1)
        self.assertEqual(len(opener.requests), 1)
        rows = self.rows()
        self.assertEqual([row["outcome"] for row in rows], ["called", "refused"])
        self.assertEqual(rows[1]["reason"], PROVIDER_QUOTA_EXHAUSTED)
        self.assertEqual(rows[1]["cost_minor"], 25)
        self.assertEqual(rows[1]["currency"], "USD")
        self.assertEqual(self.ws.billing.provider_spend_minor(MONTH, "USD"), 25)

    def test_zero_quota_refuses_a_positive_price_before_egress(self):
        registry, provider, opener = self.registry(environment(self.temp.name, quota=0))
        answer = registry.call(TOOL, payload(1), WORKSPACE, TRAVELLER)
        self.assertEqual(answer["status"], PROVIDER_QUOTA_EXHAUSTED)
        self.assertEqual(provider.calls, [])
        self.assertEqual(opener.requests, [])

    def test_quota_is_node_wide_and_resets_each_utc_calendar_month(self):
        with tempfile.TemporaryDirectory() as other:
            second = Workspace(str(Path(other) / "second.db"), cloud=True)
            try:
                clock = Clock("2026-12-31T23:59:59+00:00")
                env = environment(self.temp.name, quota=25)
                first_registry, _, _ = self.registry(env, clock=clock,
                                                     stores=[self.ws.billing, second.billing])
                self.assertEqual(first_registry.call(TOOL, payload(1), WORKSPACE, TRAVELLER)["status"], "ok")
                # The second workspace shares the node quota.
                gate = ProviderSpendGate(
                    lambda scope: second.billing if scope == "ws_second" else self.ws.billing,
                    lambda: [self.ws.billing, second.billing], environment=env, clock=clock)
                second_registry = build(FixtureProvider())
                second_registry.enable("ws_second", TRAVELLER, PROVIDER)
                second_registry.set_spend_gate(gate)
                blocked = second_registry.call(TOOL, payload(2), "ws_second", TRAVELLER)
                self.assertEqual(blocked["status"], PROVIDER_QUOTA_EXHAUSTED)
                # A new UTC month starts a fresh quota.
                clock.value = "2027-01-01T00:00:00+00:00"
                allowed = second_registry.call(TOOL, payload(3), "ws_second", TRAVELLER)
                self.assertEqual(allowed["status"], "ok")
                self.assertEqual(self.ws.billing.provider_spend_minor("2026-12", "USD"), 25)
                self.assertEqual(second.billing.provider_spend_minor("2027-01", "USD"), 25)
            finally:
                second.close()

    def test_pre_egress_failure_settles_as_refused_and_is_not_billed(self):
        provider = FixtureProvider(fail={"request": RuntimeError("adapter failed before egress")})
        registry, provider, opener = self.registry(environment(self.temp.name, quota=25), provider=provider)
        failed = registry.call(TOOL, payload(1), WORKSPACE, TRAVELLER, task="t1", run_id="r1")
        self.assertEqual(failed["status"], PROVIDER_UNAVAILABLE)
        self.assertEqual(opener.requests, [])
        row = self.rows()[0]
        self.assertEqual(row["outcome"], "refused")
        self.assertEqual(row["reason"], "pre_egress_failure")
        self.assertEqual(self.ws.billing.provider_spend_minor(MONTH, "USD"), 0)
        provider.fail.clear()
        allowed = registry.call(TOOL, payload(2), WORKSPACE, TRAVELLER, task="t1", run_id="r1")
        self.assertEqual(allowed["status"], "ok")

    def test_egress_refusal_is_settled_and_not_billed(self):
        provider = FixtureProvider(url="https://evil.example/v1/%s" % TOOL)
        registry, provider, opener = self.registry(environment(self.temp.name, quota=25), provider=provider)
        answer = registry.call(TOOL, payload(1), WORKSPACE, TRAVELLER)
        self.assertEqual(answer["status"], "egress_refused")
        self.assertEqual(opener.requests, [])
        row = self.rows()[0]
        self.assertEqual(row["outcome"], "refused")
        self.assertEqual(row["reason"], "pre_egress_failure")
        self.assertEqual(self.ws.billing.provider_spend_minor(MONTH, "USD"), 0)

    def test_a_cached_answer_is_not_gated_or_metered_again(self):
        registry, provider, opener = self.registry(environment(self.temp.name, quota=25))
        self.assertEqual(registry.call(TOOL, payload(1), WORKSPACE, TRAVELLER)["status"], "ok")
        again = registry.call(TOOL, payload(1), WORKSPACE, TRAVELLER)
        self.assertEqual(again["status"], "ok")
        self.assertTrue(again["cached"])
        self.assertEqual(len(opener.requests), 1)
        self.assertEqual(len(self.rows()), 1)

    def test_unreadable_node_store_fails_closed_before_egress(self):
        class Unreadable:
            def provider_spend_minor(self, month, currency):
                raise sqlite3.DatabaseError("store is unreadable")

        registry, provider, opener = self.registry(
            environment(self.temp.name, quota=1000), stores=[self.ws.billing, Unreadable()])
        answer = registry.call(TOOL, payload(1), WORKSPACE, TRAVELLER)
        self.assertEqual(answer["status"], PROVIDER_SPEND_UNAVAILABLE)
        self.assertTrue(answer["abstain"])
        self.assertEqual(provider.calls, [])
        self.assertEqual(opener.requests, [])
        row = self.rows()[0]
        self.assertEqual(row["outcome"], "refused")
        self.assertEqual(row["cost_status"], "unknown")
        self.assertIsNone(row["cost_minor"])
        self.assertEqual(row["reason"], PROVIDER_SPEND_UNAVAILABLE)


class NodeLedgerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.dir = Path(self.temp.name)
        self.clock = Clock()
        self.node_db = self.dir / "node.db"
        self.main = Workspace(str(self.node_db), cloud=True)
        self.registry = Registry(
            str(self.dir / "node.db.control.db"),
            workspace_dir=self.dir / "workspaces",
            exports_dir=self.dir / "exports",
            factory=lambda path: Workspace(str(path), cloud=True),
            clock=lambda: 1781683200.0,
        )
        self.main_row = self.registry.adopt(str(self.node_db), "Main")
        self.registry.attach(self.main_row["id"], self.main)
        self.owner = self.registry.claim("Hugo", "owner@example.com", "Main")

    def tearDown(self):
        self.registry.close_all()
        self.temp.cleanup()

    def gate(self, env):
        return ProviderSpendGate(self.registry.provider_spend_store,
                                 self.registry.provider_spend_stores,
                                 environment=env, clock=self.clock)

    def export(self, ident):
        target = self.registry.exports_dir / (ident + ".json")
        target.write_text(json.dumps({"workspace": ident}))
        return target

    def call(self, scope, env, day):
        provider = FixtureProvider()
        opener = FakeOpener()
        registry = build(provider, opener=opener, now=1781683200.0)
        registry.enable(scope, TRAVELLER, PROVIDER)
        registry.set_spend_gate(self.gate(env))
        answer = registry.call(TOOL, payload(day), scope, TRAVELLER)
        return answer, provider, opener

    def test_owner_delete_and_recreate_keeps_node_wide_spend(self):
        env = environment(self.temp.name, quota=25)
        crew = self.registry.create_workspace(self.owner, "Crew")["workspace"]
        switched = self.registry.switch(self.owner["token"], crew["id"])
        allowed, provider, opener = self.call(self.main_row["id"], env, 1)
        self.assertEqual(allowed["status"], "ok")
        self.assertEqual(len(provider.calls), 1)
        self.assertEqual(len(opener.requests), 1)
        self.registry.delete_workspace(switched, self.main_row["id"], "Main", self.export)
        self.assertFalse(self.node_db.is_file())
        extra = self.registry.create_workspace(switched, "Extra")["workspace"]
        for scope in (crew["id"], extra["id"]):
            answer, provider, opener = self.call(scope, env, 2)
            self.assertEqual(answer["status"], PROVIDER_QUOTA_EXHAUSTED)
            self.assertEqual(provider.calls, [])
            self.assertEqual(opener.requests, [])
        report = build_report(provider_spend.node_database_paths(str(self.node_db)),
                              month=MONTH, environment=env)
        self.assertEqual(report["readStatus"], "ok")
        self.assertEqual(report["nodeSpend"]["calledMinor"], 25)
        self.assertEqual(report["nodeSpend"]["remainingMinor"], 0)
        self.assertTrue(report["nodeSpend"]["exhausted"])
        self.assertEqual(report["perProvider"][0]["calls"], 1)
        self.assertEqual(report["perProvider"][0]["costMinor"], 25)

    def test_operator_delete_keeps_node_wide_spend(self):
        env = environment(self.temp.name, quota=25)
        crew = self.registry.create_workspace(self.owner, "Crew")["workspace"]
        allowed, _, _ = self.call(self.main_row["id"], env, 1)
        self.assertEqual(allowed["status"], "ok")
        self.registry.admin_delete(self.main_row["id"], "Main", self.export)
        answer, provider, opener = self.call(crew["id"], env, 2)
        self.assertEqual(answer["status"], PROVIDER_QUOTA_EXHAUSTED)
        self.assertEqual(provider.calls, [])
        self.assertEqual(opener.requests, [])

    def test_missing_active_workspace_store_blocks_other_workspaces(self):
        env = environment(self.temp.name, quota=1000)
        crew = self.registry.create_workspace(self.owner, "Crew")["workspace"]
        crew_path = self.registry.workspace_path(crew["id"])
        self.registry.close(crew["id"])
        Path(crew_path).unlink()
        answer, provider, opener = self.call(self.main_row["id"], env, 1)
        self.assertEqual(answer["status"], PROVIDER_SPEND_UNAVAILABLE)
        self.assertTrue(answer["abstain"])
        self.assertEqual(provider.calls, [])
        self.assertEqual(opener.requests, [])
        rows = [dict(row) for row in self.main.db.execute(
            "SELECT * FROM billing_provider_usage ORDER BY id").fetchall()]
        self.assertEqual(rows[0]["outcome"], "refused")
        self.assertEqual(rows[0]["cost_status"], "unknown")
        self.assertIsNone(rows[0]["cost_minor"])
        self.assertEqual(rows[0]["reason"], PROVIDER_SPEND_UNAVAILABLE)

class ReportTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.ws = Workspace(str(Path(self.temp.name) / "report.db"), cloud=True)
        self.clock = Clock()

    def tearDown(self):
        self.ws.close()
        self.temp.cleanup()

    def record(self, *, task=None, run_id=None, outcome="called", status="known",
               cost=25, currency="USD", provider=PROVIDER, tool=TOOL, at=None,
               price_lookup="found", reason=None):
        return self.ws.billing.record_provider_usage(
            provider=provider, tool=tool, at=at or self.clock(), month=MONTH,
            price_lookup=price_lookup, outcome=outcome, cost_status=status,
            cost_minor=cost, currency=currency, reason=reason, workspace=WORKSPACE,
            traveller=TRAVELLER, run_id=run_id, task_key=task, units=1)

    def add_task(self, run_id, task_key, status):
        self.ws.db.execute(
            "INSERT INTO workflow_tasks(run_id,task_key,status,created,updated) VALUES(?,?,?,?,?)",
            (run_id, task_key, status, "2026-12-01T00:00:00+00:00", "2026-12-01T00:00:00+00:00"))

    def test_per_task_cost_includes_terminal_workflow_tasks_only(self):
        for key, status in (("done", "succeeded"), ("failed", "failed"),
                            ("skip", "skipped"), ("wait", "pending"), ("run", "running")):
            self.add_task("r1", key, status)
            self.record(task=key, run_id="r1")
        self.record(task="orphan", run_id="unknown-run")
        report = build_report([self.ws.billing.db], month=MONTH,
                              environment=environment(self.temp.name, quota=1000))
        self.assertEqual({row["taskKey"] for row in report["perTask"]},
                         {"done", "failed", "skip"})
        self.assertEqual({row["status"] for row in report["perTask"]},
                         {"succeeded", "failed", "skipped"})
        for row in report["perTask"]:
            self.assertEqual(row["costStatus"], "known")
            self.assertEqual(row["costMinor"], 25)
            self.assertEqual(row["currency"], "USD")
            self.assertEqual(row["providers"], [PROVIDER])
        self.assertEqual(report["excludedNonTerminalCalls"], 2)
        self.assertEqual(report["unattributedCalls"], 1)
        self.assertEqual(report["perProvider"][0]["calls"], 6)
        self.assertEqual(report["perProvider"][0]["units"], 6)
        self.assertEqual(report["perProvider"][0]["costMinor"], 150)
        self.assertEqual(report["nodeSpend"]["calledMinor"], 150)
        self.assertEqual(report["nodeSpend"]["remainingMinor"], 850)

    def test_totals_aggregate_providers_and_currencies_honestly(self):
        self.add_task("r1", "done", "succeeded")
        self.record(task="done", run_id="r1", provider="fixture", cost=25,
                    tool=TOOL)
        self.record(task="done", run_id="r1", provider="other", cost=10,
                    tool=TOOL)
        report = build_report([self.ws.billing.db], month=MONTH,
                              environment=environment(self.temp.name, quota=1000))
        task = report["perTask"][0]
        self.assertEqual(task["providers"], ["fixture", "other"])
        self.assertEqual(task["calls"], 2)
        self.assertEqual(task["costMinor"], 35)
        self.assertEqual([row["provider"] for row in report["perProvider"]], ["fixture", "other"])
        self.record(task="done", run_id="r1", provider="eur", cost=5, currency="EUR",
                    tool=TOOL)
        mixed = build_report([self.ws.billing.db], month=MONTH,
                             environment=environment(self.temp.name, quota=1000))
        self.assertEqual(mixed["perTask"][0]["costStatus"], "unknown")
        self.assertIsNone(mixed["perTask"][0]["costMinor"])

    def test_unconfigured_report_never_reports_zero_cost(self):
        self.record(outcome="refused", status="unknown", cost=None, price_lookup="unconfigured",
                    reason=PROVIDER_SPEND_UNCONFIGURED)
        report = build_report([self.ws.billing.db], month=MONTH,
                              environment={"AERION_PROVIDER_PRICES_FILE": "", "AERION_PROVIDER_SPEND_QUOTA": ""})
        self.assertEqual(report["config"]["status"], "unconfigured")
        self.assertEqual(report["config"]["reason"], PROVIDER_SPEND_UNCONFIGURED)
        self.assertIsNone(report["nodeSpend"]["quotaMinor"])
        self.assertIsNone(report["nodeSpend"]["calledMinor"])
        self.assertIsNone(report["perProvider"][0]["costMinor"])
        self.assertEqual(report["perProvider"][0]["costStatus"], "unknown")
        self.assertEqual(report["perProvider"][0]["unknownRefusals"], 1)

    def test_invalid_month_is_refused(self):
        with self.assertRaises(ValueError):
            build_report([self.ws.billing.db], month="2026-13")

    def test_missing_or_corrupt_source_is_unknown_not_zero(self):
        corrupt = Path(self.temp.name) / "corrupt.db"
        corrupt.write_bytes(b"not a sqlite database")
        missing = Path(self.temp.name) / "missing.db"
        for source, reason in ((corrupt, "unreadable"), (missing, "missing")):
            report = build_report([source], month=MONTH,
                                  environment=environment(self.temp.name, quota=25))
            self.assertEqual(report["readStatus"], "unknown")
            self.assertEqual(report["readErrors"],
                             [{"source": source.name, "reason": reason}])
            self.assertEqual(report["nodeSpend"]["reason"], PROVIDER_SPEND_READ_ERROR)
            self.assertIsNone(report["nodeSpend"]["calledMinor"])
            self.assertIsNone(report["nodeSpend"]["remainingMinor"])
            self.assertIsNone(report["nodeSpend"]["exhausted"])
            self.assertEqual(report["perProvider"], [])

    def test_old_billing_database_upgrades_additively_without_data_loss(self):
        self.ws.db.execute(
            "INSERT INTO research(id,title,status,request,created,updated) VALUES(?,?,?,?,?,?)",
            ("r1", "Existing brief", "ready", "{}", "2026-12-01T00:00:00+00:00",
             "2026-12-01T00:00:00+00:00"))
        self.ws.billing.clock = self.clock
        self.ws.billing.record_model_draft("model-x")
        statement = self.ws.billing.issue(MONTH)
        path = self.ws.path
        self.ws.close()
        connection = sqlite3.connect(path)
        connection.execute("DROP TABLE billing_provider_usage")
        connection.commit()
        connection.close()
        upgraded = Workspace(path, cloud=True)
        try:
            tables = {row[0] for row in upgraded.db.execute(
                "SELECT name FROM sqlite_master WHERE type='table'")}
            self.assertIn("billing_provider_usage", tables)
            usage = upgraded.billing.usage(MONTH)
            self.assertEqual(usage["researchBriefs"], 1)
            self.assertEqual(usage["modelDrafts"], 1)
            self.assertEqual(upgraded.billing.statement(MONTH)["contentHash"],
                             statement["contentHash"])
            upgraded.billing.record_provider_usage(
                provider=PROVIDER, tool=TOOL, at=self.clock(), month=MONTH,
                price_lookup="found", outcome="called", cost_status="known",
                cost_minor=25, currency="USD")
            self.assertEqual(upgraded.billing.provider_spend_minor(MONTH, "USD"), 25)
        finally:
            upgraded.close()

    def test_record_rejects_unknown_cost_as_zero_and_known_cost_without_currency(self):
        with self.assertRaises(BillingError):
            self.record(outcome="refused", status="unknown", cost=0,
                        price_lookup="missing", reason=PROVIDER_PRICE_UNKNOWN)
        with self.assertRaises(BillingError):
            self.record(outcome="refused", status="unknown", cost=None,
                        price_lookup="missing", reason=None)
        with self.assertRaises(BillingError):
            self.record(status="known", cost=25, currency=None)
        with self.assertRaises(BillingError):
            self.record(status="known", cost=-1, currency="USD")


if __name__ == "__main__":
    unittest.main()
