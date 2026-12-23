"""Operator-only provider spend: price table, quota gate and cost readout.

This module adds the #81 provider-spend delta on top of the cloud billing
baseline. Configuration is node-level and operator-only, read from the
environment on each provider call (never from a workspace session and never
written through an API):

- ``AERION_PROVIDER_SPEND_QUOTA``: a non-negative whole number of minor units
  of the price-table currency, enforced per calendar month in UTC across the
  whole node, including deleted workspaces whose usage rows were carried into
  the node-level ledger at deletion. There is no built-in default: when it is
  unset every provider call is refused before egress.
- ``AERION_PROVIDER_PRICES_FILE``: a JSON price table with format
  ``aerion-provider-prices-v1``::

      {
        "format": "aerion-provider-prices-v1",
        "currency": "USD",
        "prices": {
          "<provider-id>": {
            "<tool-id>": {"amountMinor": 25, "currency": "USD"}
          }
        }
      }

  The table declares one explicit 3-letter currency; every entry must carry
  the same currency. A missing or mismatched currency is invalid configuration
  and fails closed. There is no exchange-rate lookup and no conversion.

A provider call is checked and recorded before egress. An unset or invalid
configuration, a missing price entry and a call that would exceed the monthly
quota are all typed refusals that leave the machine untouched. A missing price
entry records the provider cost as ``unknown`` with a reason; unknown cost is
never stored or reported as zero. When a call leaves the node it is recorded as
``called`` with the known price from the table.

Provider cost is operator-only. It is readable through ``GET
/api/admin/provider-cost`` behind the operator token (never a workspace
session) or the node-local ``python3 server/provider_spend.py --db ...``
command, and it never enters any ``/api/billing/*`` response. A missing or
unreadable store is never treated as zero: the quota gate blocks egress and
the report marks node spend unknown with an explicit read error.
"""
import argparse
import datetime as dt
import json
import os
import re
import sqlite3
import sys
import threading
from pathlib import Path

PRICE_FORMAT = "aerion-provider-prices-v1"
REPORT_FORMAT = "aerion-provider-cost-v1"
QUOTA_ENV = "AERION_PROVIDER_SPEND_QUOTA"
PRICES_ENV = "AERION_PROVIDER_PRICES_FILE"
CURRENCY = re.compile(r"^[A-Z]{3}$")
MONTH = re.compile(r"^\d{4}-(0[1-9]|1[0-2])$")
TERMINAL_TASK_STATUSES = ("succeeded", "failed", "skipped")
MAX_PRICE_BYTES = 1024 * 1024

PROVIDER_SPEND_UNCONFIGURED = "provider_spend_unconfigured"
PROVIDER_SPEND_INVALID_CONFIG = "provider_spend_invalid_config"
PROVIDER_PRICE_UNKNOWN = "provider_price_unknown"
PROVIDER_QUOTA_EXHAUSTED = "provider_quota_exhausted"
PROVIDER_SPEND_UNAVAILABLE = "provider_spend_unavailable"
PROVIDER_SPEND_READ_ERROR = "provider_spend_read_error"


class ProviderSpendError(Exception):
    """A typed provider-spend refusal or configuration problem."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


class ProviderSpendConfig:
    """A validated node price table and quota, in one explicit currency."""

    def __init__(self, currency, quota_minor, prices):
        self.currency = currency
        self.quota_minor = int(quota_minor)
        self._prices = prices

    def entry(self, provider, tool):
        """The price entry for one provider call, or None when it is missing."""
        tools = self._prices.get(provider)
        if not isinstance(tools, dict):
            return None
        entry = tools.get(tool)
        return dict(entry) if isinstance(entry, dict) else None

    def describe(self):
        return {"status": "configured", "currency": self.currency,
                "quotaMinor": self.quota_minor, "reason": None}


def _invalid(message):
    raise ProviderSpendError(PROVIDER_SPEND_INVALID_CONFIG, message)


def load_config(environment=None):
    """Validate the node-level provider-spend configuration.

    Raises ProviderSpendError with a typed code when the configuration is unset
    or malformed. Nothing is cached: an operator edits the environment or the
    price file and the next provider call sees the new value (there is no
    database write surface).
    """
    env = os.environ if environment is None else environment
    quota_raw = str(env.get(QUOTA_ENV, "") or "").strip()
    prices_raw = str(env.get(PRICES_ENV, "") or "").strip()
    if not quota_raw:
        raise ProviderSpendError(
            PROVIDER_SPEND_UNCONFIGURED,
            "%s is not set; provider calls are blocked" % QUOTA_ENV)
    if not prices_raw:
        raise ProviderSpendError(
            PROVIDER_SPEND_UNCONFIGURED,
            "%s is not set; provider calls are blocked" % PRICES_ENV)
    if not re.fullmatch(r"[0-9]+", quota_raw):
        _invalid("%s must be a non-negative whole number of minor units" % QUOTA_ENV)
    path = Path(prices_raw)
    try:
        if not path.is_file():
            raise OSError
        raw = path.read_bytes()
    except OSError:
        _invalid("%s must name a readable price table file" % PRICES_ENV)
    if len(raw) > MAX_PRICE_BYTES:
        _invalid("the price table file is too large")
    try:
        document = json.loads(raw.decode("utf-8"))
    except (UnicodeError, ValueError):
        _invalid("the price table is not valid JSON")
    if not isinstance(document, dict) or set(document) != {"format", "currency", "prices"}:
        _invalid("the price table must contain only format, currency and prices")
    if document.get("format") != PRICE_FORMAT:
        _invalid("the price table format must be %s" % PRICE_FORMAT)
    currency = document.get("currency")
    if not isinstance(currency, str) or not CURRENCY.match(currency):
        _invalid("the price table currency must be an explicit 3-letter uppercase code")
    prices = document.get("prices")
    if not isinstance(prices, dict):
        _invalid("the price table prices must be an object keyed by provider")
    for provider, tools in prices.items():
        if not isinstance(provider, str) or not provider.strip() or provider != provider.strip():
            _invalid("every price provider id must be a non-empty string")
        if not isinstance(tools, dict):
            _invalid("provider prices must be an object keyed by tool")
        for tool, entry in tools.items():
            if not isinstance(tool, str) or not tool.strip() or tool != tool.strip():
                _invalid("every price tool id must be a non-empty string")
            if not isinstance(entry, dict) or set(entry) != {"amountMinor", "currency"}:
                _invalid("every price entry must contain only amountMinor and currency")
            amount = entry.get("amountMinor")
            if isinstance(amount, bool) or not isinstance(amount, int) or amount < 0:
                _invalid("every price amountMinor must be a non-negative whole number of minor units")
            if entry.get("currency") != currency:
                _invalid("every price entry currency must match the price table currency")
    return ProviderSpendConfig(currency, int(quota_raw), prices)


def _now_iso(clock):
    value = clock() if clock is not None else dt.datetime.now(dt.timezone.utc)
    if isinstance(value, dt.datetime):
        if value.tzinfo is None:
            value = value.replace(tzinfo=dt.timezone.utc)
        return value.astimezone(dt.timezone.utc).isoformat()
    return str(value)


class ProviderSpendGate:
    """The pre-egress billing gate for aviation-tool provider calls.

    ``resolve_store(workspace_scope)`` returns the BillingStore that records the
    call for that workspace scope, and ``node_stores()`` returns every
    workspace's BillingStore on the node, because the quota is node-wide and
    per calendar month in UTC. A process-local lock serialises the check and
    the pre-egress record so concurrent calls on this node cannot overspend.
    """

    def __init__(self, resolve_store, node_stores, environment=None, clock=None, lock=None):
        self.resolve_store = resolve_store
        self.node_stores = node_stores
        self.environment = environment
        self.clock = clock
        self._lock = lock or threading.Lock()

    def _env(self):
        return os.environ if self.environment is None else self.environment

    def _node_spend(self, month, currency):
        total = 0
        for store in self.node_stores():
            total += int(store.provider_spend_minor(month, currency))
        return total

    def before_call(self, *, tool, provider, workspace, traveller=None, task=None,
                    run_id=None, units=1):
        """Check and record one provider call before egress.

        Returns ``{"allowed": True, ...}`` or ``{"allowed": False, "code": ...}``.
        Every refusal and every allowed call is recorded before egress; an
        unknown cost is stored with costStatus ``unknown`` and a null amount.
        """
        with self._lock:
            store = self.resolve_store(workspace)
            if store is None:
                return {"allowed": False, "code": PROVIDER_SPEND_UNAVAILABLE,
                        "message": "the workspace for this provider call is not available; the call was blocked"}
            stamp = _now_iso(self.clock)
            month = stamp[:7]

            def record(**fields):
                return store.record_provider_usage(
                    workspace=workspace, traveller=traveller, run_id=run_id, task_key=task,
                    provider=provider, tool=tool, units=units, at=stamp, month=month, **fields)

            try:
                config = load_config(self._env())
            except ProviderSpendError as error:
                lookup = ("unconfigured" if error.code == PROVIDER_SPEND_UNCONFIGURED
                          else "invalid_config")
                try:
                    record(price_lookup=lookup, outcome="refused", cost_status="unknown",
                           cost_minor=None, currency=None, reason=error.code)
                except Exception:
                    pass
                return {"allowed": False, "code": error.code, "message": error.message}

            entry = config.entry(provider, tool)
            if entry is None:
                try:
                    record(price_lookup="missing", outcome="refused", cost_status="unknown",
                           cost_minor=None, currency=config.currency, reason=PROVIDER_PRICE_UNKNOWN)
                except Exception:
                    return {"allowed": False, "code": PROVIDER_SPEND_UNAVAILABLE,
                            "message": "provider cost could not be recorded; the call was blocked"}
                return {"allowed": False, "code": PROVIDER_PRICE_UNKNOWN,
                        "message": "no price entry exists for this provider tool; the provider cost "
                                   "is unknown and the call was blocked"}

            cost = int(entry["amountMinor"])
            try:
                spent = self._node_spend(month, config.currency)
            except Exception:
                try:
                    record(price_lookup="found", outcome="refused", cost_status="unknown",
                           cost_minor=None, currency=config.currency, reason=PROVIDER_SPEND_UNAVAILABLE)
                except Exception:
                    pass
                return {"allowed": False, "code": PROVIDER_SPEND_UNAVAILABLE,
                        "message": "provider spend could not be checked; the call was blocked"}

            if spent + cost > config.quota_minor:
                try:
                    record(price_lookup="found", outcome="refused", cost_status="known",
                           cost_minor=cost, currency=config.currency, reason=PROVIDER_QUOTA_EXHAUSTED)
                except Exception:
                    pass
                return {"allowed": False, "code": PROVIDER_QUOTA_EXHAUSTED,
                        "message": "the monthly provider spend quota would be exceeded; the call was blocked"}

            try:
                row_id = record(price_lookup="found", outcome="called", cost_status="known",
                                cost_minor=cost, currency=config.currency, reason=None)
            except Exception:
                return {"allowed": False, "code": PROVIDER_SPEND_UNAVAILABLE,
                        "message": "provider spend could not be recorded; the call was blocked"}
            return {"allowed": True, "store": store, "rowId": row_id, "month": month,
                    "currency": config.currency, "costMinor": cost}

    def settle(self, decision, *, egressed, reason=None):
        """A call recorded before egress that never left the node is not billed."""
        if not isinstance(decision, dict) or not decision.get("allowed") or egressed:
            return
        store = decision.get("store")
        row_id = decision.get("rowId")
        if store is None or row_id is None:
            return
        try:
            store.settle_provider_usage(row_id, outcome="refused",
                                        reason=reason or "pre_egress_failure")
        except Exception:
            pass


# -------------------------------------------------------------- operator report

USAGE_COLUMNS = ("id", "at", "month", "workspace", "traveller", "run_id", "task_key",
                 "provider", "tool", "units", "price_lookup", "outcome", "cost_status",
                 "cost_minor", "currency", "reason")


def _open_source(source):
    if isinstance(source, sqlite3.Connection):
        return source, False
    path = str(source)
    if not os.path.isfile(path):
        return None, False
    connection = sqlite3.connect("file:%s?mode=ro" % path, uri=True)
    connection.row_factory = sqlite3.Row
    return connection, True


def _read_rows(source, month):
    """Read one source's usage and task rows, or report why it is unknown.

    Returns ``(rows, tasks, error)``. A missing, corrupt or unreadable source is
    an error, never an empty result: the report must not turn unknown spend
    into zero.
    """
    try:
        connection, close = _open_source(source)
    except sqlite3.Error:
        return [], {}, "unreadable"
    if connection is None:
        return [], {}, "missing"
    try:
        tables = {row[0] for row in connection.execute(
            "SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
        if "billing_provider_usage" in tables:
            table = "billing_provider_usage"
        elif "provider_spend_ledger" in tables:
            table = "provider_spend_ledger"
        else:
            return [], {}, "missing usage table"
        rows = [dict(row) for row in connection.execute(
            "SELECT %s FROM %s WHERE month=? ORDER BY id"
            % (", ".join(USAGE_COLUMNS), table), (month,)).fetchall()]
        tasks = {}
        if "workflow_tasks" in tables:
            for row in connection.execute(
                    "SELECT run_id, task_key, status FROM workflow_tasks").fetchall():
                tasks[(row["run_id"], row["task_key"])] = row["status"]
        return rows, tasks, None
    except sqlite3.Error:
        return [], {}, "unreadable"
    finally:
        if close:
            connection.close()


def _task_status(row, tasks, marker):
    run_id = row.get("run_id")
    task_key = row.get("task_key")
    if not task_key:
        return None
    if run_id is not None and (marker, run_id, task_key) in tasks:
        return tasks[(marker, run_id, task_key)]
    if run_id is None:
        matches = {status for (source, _, key), status in tasks.items()
                   if source == marker and key == task_key}
        if len(matches) == 1:
            return matches.pop()
    return None


def _totals(rows):
    called = [row for row in rows if row.get("outcome") == "called"]
    refused = [row for row in rows if row.get("outcome") != "called"]
    called_unknown = [row for row in called if row.get("cost_status") != "known"]
    called_known = [row for row in called if row.get("cost_status") == "known"]
    refused_unknown = [row for row in refused if row.get("cost_status") != "known"]
    currencies = sorted({row.get("currency") for row in called_known if row.get("currency")})
    if called_unknown or (not called and refused_unknown):
        status = "unknown"
    elif called:
        status = "known"
    else:
        status = "none"
    cost_minor = None
    currency = None
    if status == "known":
        if len(currencies) == 1:
            currency = currencies[0]
            cost_minor = sum(int(row.get("cost_minor") or 0) for row in called_known)
        else:
            status = "unknown"
    return {
        "calls": len(called),
        "units": sum(int(row.get("units") or 0) for row in called),
        "refused": len(refused),
        "unknownCalls": len(called_unknown),
        "unknownRefusals": sum(1 for row in refused if row.get("cost_status") != "known"),
        "costStatus": status,
        "costMinor": cost_minor,
        "currency": currency,
    }


def build_report(sources, month=None, environment=None, clock=None):
    """Build the operator-only per-provider and per-task cost report.

    ``sources`` is a list of SQLite database paths or connections (one node
    database or every workspace database on the node). Per-task aggregates
    contain only terminal workflow tasks (``succeeded``, ``failed``,
    ``skipped``); pending and running tasks are excluded. Unknown cost is
    reported as ``costStatus: unknown`` with a null amount, never zero.
    """
    stamp = _now_iso(clock)
    month = stamp[:7] if month is None else str(month)
    if not MONTH.match(month):
        raise ValueError("Month must be YYYY-MM")
    seen = set()
    rows = []
    tasks = {}
    read_errors = []
    for source in sources:
        if isinstance(source, sqlite3.Connection):
            marker = id(source)
            label = "connection"
        else:
            marker = os.path.abspath(str(source))
            label = os.path.basename(marker) or marker
        if marker in seen:
            continue
        seen.add(marker)
        found, task_rows, error = _read_rows(source, month)
        if error is not None:
            read_errors.append({"source": label, "reason": error})
            continue
        for entry in found:
            entry["_source"] = marker
        rows.extend(found)
        for (run_id, task_key), status in task_rows.items():
            tasks[(marker, run_id, task_key)] = status

    config_state = {"status": "configured", "currency": None, "quotaMinor": None, "reason": None}
    config = None
    try:
        config = load_config(environment)
        config_state = config.describe()
    except ProviderSpendError as error:
        config_state = {"status": ("unconfigured" if error.code == PROVIDER_SPEND_UNCONFIGURED
                                   else "invalid"),
                        "currency": None, "quotaMinor": None, "reason": error.code}

    by_currency = {}
    for row in rows:
        if row.get("outcome") == "called" and row.get("cost_status") == "known" and row.get("currency"):
            by_currency[row["currency"]] = by_currency.get(row["currency"], 0) + int(row.get("cost_minor") or 0)
    if config is not None:
        spent = int(by_currency.get(config.currency, 0))
        if read_errors:
            node_spend = {
                "month": month,
                "currency": config.currency,
                "quotaMinor": config.quota_minor,
                "calledMinor": None,
                "remainingMinor": None,
                "exhausted": None,
                "byCurrency": {},
                "reason": PROVIDER_SPEND_READ_ERROR,
            }
        else:
            node_spend = {
                "month": month,
                "currency": config.currency,
                "quotaMinor": config.quota_minor,
                "calledMinor": spent,
                "remainingMinor": max(0, config.quota_minor - spent),
                "exhausted": spent >= config.quota_minor,
                "byCurrency": dict(sorted(by_currency.items())),
                "reason": None,
            }
    else:
        node_spend = {
            "month": month,
            "currency": None,
            "quotaMinor": None,
            "calledMinor": None,
            "remainingMinor": None,
            "exhausted": None,
            "byCurrency": {},
            "reason": PROVIDER_SPEND_READ_ERROR if read_errors else config_state["reason"],
        }

    provider_groups = {}
    for row in rows:
        provider_groups.setdefault(row.get("provider") or "unknown", []).append(row)
    per_provider = []
    for provider in sorted(provider_groups):
        group = provider_groups[provider]
        totals = _totals(group)
        per_provider.append(dict(provider=provider, **totals))

    task_groups = {}
    excluded_non_terminal = 0
    unattributed = 0
    for row in rows:
        if not row.get("task_key"):
            continue
        status = _task_status(row, tasks, row.get("_source"))
        if status not in TERMINAL_TASK_STATUSES:
            if status in ("pending", "running"):
                excluded_non_terminal += 1
            else:
                unattributed += 1
            continue
        key = (row.get("workspace") or "", row.get("run_id") or "", row.get("task_key"))
        task_groups.setdefault(key, []).append(dict(row, _task_status=status))
    per_task = []
    for key in sorted(task_groups):
        group = task_groups[key]
        workspace, run_id, task_key = key
        totals = _totals(group)
        per_task.append(dict(workspace=workspace or None, runId=run_id or None, taskKey=task_key,
                             status=group[0]["_task_status"],
                             providers=sorted({row.get("provider") or "unknown" for row in group}),
                             **totals))

    refusal_groups = {}
    for row in rows:
        if row.get("outcome") == "called":
            continue
        key = (row.get("workspace") or "", row.get("provider") or "unknown", row.get("tool") or "",
               row.get("price_lookup") or "", row.get("cost_status") or "",
               row.get("reason") or "", row.get("currency") or "")
        refusal_groups[key] = refusal_groups.get(key, 0) + 1
    refusals = [dict(workspace=workspace or None, provider=provider, tool=tool,
                     priceLookup=lookup, costStatus=cost_status, reason=reason,
                     currency=currency or None, count=count)
                for (workspace, provider, tool, lookup, cost_status, reason, currency), count
                in sorted(refusal_groups.items())]

    return {
        "format": REPORT_FORMAT,
        "month": month,
        "config": config_state,
        "readStatus": "unknown" if read_errors else "ok",
        "readErrors": read_errors,
        "nodeSpend": node_spend,
        "perProvider": per_provider,
        "perTask": per_task,
        "excludedNonTerminalCalls": excluded_non_terminal,
        "unattributedCalls": unattributed,
        "refusals": refusals,
    }


def node_database_paths(db):
    """Resolve the databases belonging to one node's --db path.

    A single-user node has one workspace database. A tenancy node has a control
    database at ``<db>.control.db`` whose ``workspaces`` table names every
    tenant database; active tenants and the control database's node-level
    provider-spend ledger are both included, so deleted workspaces' carried
    spend stays in the node-wide bill. Every active workspace path is included
    even when its file is missing, so the report surfaces the read error
    instead of silently reporting zero.
    """
    if str(db) == ":memory:":
        return []
    paths = []

    def add(candidate):
        if not candidate:
            return
        resolved = os.path.abspath(str(candidate))
        if resolved not in paths:
            paths.append(resolved)

    text = str(db)
    control = Path(text) if text.endswith(".control.db") else Path(text + ".control.db")
    if control.is_file():
        try:
            connection = sqlite3.connect("file:%s?mode=ro" % control, uri=True)
            try:
                for row in connection.execute(
                        "SELECT path FROM workspaces WHERE deleted_at IS NULL "
                        "ORDER BY created,id").fetchall():
                    add(row[0])
            finally:
                connection.close()
        except sqlite3.Error:
            # The control database is still passed as a source below, so the
            # report surfaces the read failure instead of dropping the ledger.
            pass
        add(control)
    else:
        add(text)
    return paths


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", required=True, help="the node database path (same as server --db)")
    parser.add_argument("--month", help="calendar month YYYY-MM in UTC; defaults to the current month")
    parser.add_argument("--json", action="store_true", help="emit JSON instead of a summary")
    args = parser.parse_args(argv)
    try:
        report = build_report(node_database_paths(args.db), month=args.month)
    except ValueError as error:
        parser.error(str(error))
    if args.json:
        sys.stdout.write(json.dumps(report, ensure_ascii=False, sort_keys=True, indent=2) + "\n")
        return 0
    config = report["config"]
    spend = report["nodeSpend"]
    print("provider cost report · %s · %s" % (report["format"], report["month"]))
    print("configuration: %s%s%s" % (
        config["status"],
        " · currency %s" % config["currency"] if config.get("currency") else "",
        " · %s" % config["reason"] if config.get("reason") else ""))
    print("node spend: %s" % (
        "%d of %d %s minor units (remaining %d)" % (
            spend["calledMinor"], spend["quotaMinor"], spend["currency"], spend["remainingMinor"])
        if spend["calledMinor"] is not None else "unknown (%s)" % spend["reason"]))
    for row in report["perProvider"]:
        cost = ("%d %s" % (row["costMinor"], row["currency"] or "")
                if row["costStatus"] == "known" else row["costStatus"])
        print("provider %s: calls %d, units %d, refused %d, cost %s" % (
            row["provider"], row["calls"], row["units"], row["refused"], cost))
    for row in report["perTask"]:
        cost = ("%d %s" % (row["costMinor"], row["currency"] or "")
                if row["costStatus"] == "known" else row["costStatus"])
        print("task %s/%s/%s (%s): calls %d, cost %s" % (
            row["workspace"] or "-", row["runId"] or "-", row["taskKey"], row["status"],
            row["calls"], cost))
    for row in report["refusals"]:
        print("refused %s/%s: %s · %s × %d" % (
            row["provider"], row["tool"], row["reason"], row["costStatus"], row["count"]))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
