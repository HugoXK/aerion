"""Cloud subscription accounting, usage entitlements and model-key storage.

Aerion Cloud bills a workspace (the tenant) for a hosted plan. The only
applicable plan on a self-hosted node is ``self_hosted``: it is free and
unlimited and is never treated as a cloud subscription. A cloud deployment
starts on the free plan, enforces that plan's monthly research allowance, and
exposes a provider-neutral subscription and invoice model. No payment provider
is connected yet, so a paid plan cannot be activated and no invoice carries an
amount.

Statements (invoices) are immutable per month and protected by a content hash.
They record plan snapshot, usage quantities and an explicit ``charge: none``
with a null amount while pricing is unpublished. Revenue, currency and
collection stay out of this module until a provider adapter is configured.
"""
import datetime as dt
import hashlib
import json
import os
import re
import uuid
from pathlib import Path

BILLING_FORMAT = "aerion-billing-v2"
INVOICE_FORMAT = "aerion-invoice-v1"
LEGACY_STATEMENT_FORMAT = "aerion-statement-v1"
MONTH = re.compile(r"^\d{4}-(0[1-9]|1[0-2])$")
KEY = re.compile(r"^[\x21-\x7e]{16,256}$")
MAX_BUDGET = 10000
MAX_KEY_BYTES = 4096
CLOUD_PLANS = ("free", "pro", "crew", "supporter")

PLANS = (
    {
        "id": "free",
        "name": "Free",
        "availability": "cloud",
        "price": {"kind": "subscription", "amount": None, "note": "定价尚未发布"},
        "researchBriefsPerMonth": 10,
        "seats": 1,
        "features": ["个人飞行档案", "地图、护照与图鉴", "每月 10 个新研究任务"],
        "note": "云端入门计划；自然月内新建研究任务受配额约束。",
    },
    {
        "id": "pro",
        "name": "Pro",
        "availability": "cloud",
        "price": {"kind": "subscription", "amount": None, "note": "定价与支付尚未发布"},
        "researchBriefsPerMonth": None,
        "seats": 1,
        "features": ["无限研究任务", "高级覆盖报告", "自定义护照域名", "API 令牌", "更长历史导出"],
        "note": "需要支付提供商完成后才能开通；当前无法自助购买。",
    },
    {
        "id": "crew",
        "name": "Crew",
        "availability": "cloud",
        "price": {"kind": "subscription", "amount": None, "note": "定价与支付尚未发布"},
        "researchBriefsPerMonth": None,
        "seats": None,
        "features": ["共享工作区", "角色与邀请", "共享地图与档案"],
        "note": "面向俱乐部或朋友群的共享计划；席位计费尚未接入。",
    },
    {
        "id": "supporter",
        "name": "Supporter",
        "availability": "cloud",
        "price": {"kind": "optional", "amount": None, "note": "自愿支持，未定价"},
        "researchBriefsPerMonth": 10,
        "seats": 1,
        "features": ["与 Free 相同的功能", "支持开放数据工作"],
        "note": "可选支持计划；不增加功能配额，也不进入扣费流程。",
    },
    {
        "id": "self_hosted",
        "name": "Self-hosted",
        "availability": "self-hosted",
        "price": {"kind": "free", "amount": None, "note": "自托管节点不计费"},
        "researchBriefsPerMonth": None,
        "seats": None,
        "features": ["完整本地档案", "无限研究任务", "无账号、无遥测"],
        "note": "该节点未启用云端订阅；账单与配额不适用。",
    },
)

PLAN_INDEX = {plan["id"]: plan for plan in PLANS}


class BillingProvider:
    """Provider-neutral subscription adapter.

    A real adapter (Stripe, Paddle or an internal billing service) implements
    ``change_plan`` and returns the activated subscription fields. The default
    adapter is deliberately disconnected: it refuses every paid plan instead of
    pretending a checkout exists.
    """

    id = "none"

    def status(self):
        return {"id": self.id, "status": "not_connected", "checkout": False,
                "webhook": False,
                "note": "未接入支付提供商；付费计划不可开通，账单不收款。"}

    def change_plan(self, subscription, plan):
        raise BillingError(
            "Changing to the %s plan requires a payment provider, which is not connected"
            % plan, 409, "payment_provider_unavailable")


class NullProvider(BillingProvider):
    pass


SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS billing_settings(
  id INTEGER PRIMARY KEY CHECK(id=1),
  research_budget INTEGER,
  updated TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS billing_usage(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  at TEXT NOT NULL,
  meta TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS billing_subscription(
  id INTEGER PRIMARY KEY CHECK(id=1),
  plan TEXT NOT NULL,
  status TEXT NOT NULL,
  seats INTEGER,
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'none',
  provider_customer TEXT,
  provider_subscription TEXT,
  created TEXT NOT NULL,
  updated TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS billing_statements(
  month TEXT PRIMARY KEY,
  body TEXT NOT NULL,
  created TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS billing_provider_usage(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  month TEXT NOT NULL,
  workspace TEXT,
  traveller TEXT,
  run_id TEXT,
  task_key TEXT,
  provider TEXT NOT NULL,
  tool TEXT NOT NULL,
  units INTEGER NOT NULL,
  price_lookup TEXT NOT NULL,
  outcome TEXT NOT NULL,
  cost_status TEXT NOT NULL,
  cost_minor INTEGER,
  currency TEXT,
  reason TEXT
);
CREATE INDEX IF NOT EXISTS billing_provider_usage_month
  ON billing_provider_usage(month,outcome,currency);
"""


class BillingError(Exception):
    def __init__(self, message, status=400, code="billing_error"):
        super().__init__(message)
        self.status = status
        self.code = code


def _digest(payload):
    body = dict(payload)
    body.pop("contentHash", None)
    data = json.dumps(body, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(data.encode("utf-8")).hexdigest()


def _fingerprint(raw):
    return "sha256:" + hashlib.sha256(raw.encode("utf-8")).hexdigest()[:12]


def _current_month(stamp):
    return stamp[:7]


def _month_start(month):
    return month + "-01T00:00:00+00:00"


def _next_month(month):
    year, number = (int(part) for part in month.split("-"))
    return "%04d-01" % (year + 1) if number == 12 else "%04d-%02d" % (year, number + 1)


def _current_period(month):
    return _month_start(month), _month_start(_next_month(month))


class BillingStore:
    """Subscription, usage and invoices for one workspace database.

    The caller owns the workspace lock. Every method is deterministic for a
    supplied clock so tests can issue invoices for a closed month.
    """

    def __init__(self, db, key_path=None, clock=None, cloud=False, provider=None):
        self.db = db
        self.key_path = Path(key_path) if key_path else None
        self.clock = clock or (lambda: dt.datetime.now(dt.timezone.utc).isoformat())
        self.cloud = bool(cloud)
        self.provider = provider or NullProvider()
        self.db.executescript(SCHEMA_SQL)
        self.db.execute("INSERT OR IGNORE INTO billing_settings VALUES(1,NULL,?)", (self.clock(),))
        self._ensure_subscription()

    # ---------------------------------------------------------- subscription
    def _ensure_subscription(self):
        row = self.db.execute("SELECT * FROM billing_subscription WHERE id=1").fetchone()
        if row is None:
            plan = "free" if self.cloud else "self_hosted"
            start, end = _current_period(_current_month(self.clock()))
            stamp = self.clock()
            seats = PLAN_INDEX[plan]["seats"]
            self.db.execute(
                "INSERT INTO billing_subscription"
                "(id,plan,status,seats,period_start,period_end,provider,created,updated) "
                "VALUES(1,?,?,?,?,?,'none',?,?)",
                (plan, "active", seats, start, end, stamp, stamp))
            return
        if self.cloud and row["plan"] not in CLOUD_PLANS:
            self._write_subscription("free", "active", 1, provider="none")

    def _write_subscription(self, plan, status, seats, provider="none",
                            customer=None, external=None, period_end=None, stamp=None):
        stamp = stamp or self.clock()
        start, end = _current_period(_current_month(stamp))
        if period_end:
            end = period_end
        seats = PLAN_INDEX[plan]["seats"] if seats is None else seats
        self.db.execute(
            "UPDATE billing_subscription SET plan=?,status=?,seats=?,period_start=?,"
            "period_end=?,provider=?,provider_customer=?,provider_subscription=?,updated=? "
            "WHERE id=1",
            (plan, status, seats, start, end, provider, customer, external, stamp))

    def subscription(self):
        row = self.db.execute("SELECT * FROM billing_subscription WHERE id=1").fetchone()
        plan = row["plan"] if self.cloud else "self_hosted"
        if plan not in PLAN_INDEX:
            plan = "free" if self.cloud else "self_hosted"
        status = row["status"] if self.cloud else "active"
        start, end = row["period_start"], row["period_end"]
        if plan in ("free", "self_hosted"):
            start, end = _current_period(_current_month(self.clock()))
        definition = PLAN_INDEX[plan]
        return {
            "plan": plan,
            "name": definition["name"],
            "status": status,
            "deployment": "cloud" if self.cloud else "self-hosted",
            "seats": row["seats"],
            "periodStart": start,
            "periodEnd": end,
            "renewsAt": end,
            "cancelAtPeriodEnd": False,
            "provider": row["provider"] if self.cloud else "self-hosted",
            "linked": bool(self.cloud and (row["provider_customer"] or row["provider_subscription"])),
            "currency": None,
            "amountMinor": None,
            "pricing": "unpublished",
            "note": definition["note"],
        }

    def change_plan(self, plan):
        if not self.cloud:
            raise BillingError("Cloud subscriptions are not enabled on this node",
                               409, "cloud_billing_unavailable")
        if not isinstance(plan, str) or plan not in CLOUD_PLANS:
            raise BillingError("Plan must be one of %s" % ", ".join(CLOUD_PLANS))
        current = self.subscription()
        if plan == current["plan"]:
            return current
        if plan == "free":
            self._write_subscription("free", "active", 1, provider="none")
            return self.subscription()
        activated = self.provider.change_plan(current, plan)
        if not isinstance(activated, dict) or activated.get("plan") != plan:
            raise BillingError("The payment provider returned an invalid subscription",
                               502, "billing_provider_error")
        self._write_subscription(
            plan, activated.get("status", "active"), activated.get("seats"),
            provider=self.provider.id,
            customer=activated.get("customer"),
            external=activated.get("subscription"),
            period_end=activated.get("periodEnd"))
        return self.subscription()

    def cancel(self):
        if not self.cloud:
            raise BillingError("Cloud subscriptions are not enabled on this node",
                               409, "cloud_billing_unavailable")
        return self.change_plan("free")

    # ------------------------------------------------------------ settings
    def _settings(self):
        return self.db.execute("SELECT * FROM billing_settings WHERE id=1").fetchone()

    def budget(self):
        return self._settings()["research_budget"]

    def set_budget(self, value):
        if value is None:
            budget = None
        else:
            if isinstance(value, bool) or not isinstance(value, int):
                raise BillingError("Research budget must be an integer or null")
            if value < 0 or value > MAX_BUDGET:
                raise BillingError("Research budget must be between 0 and %d" % MAX_BUDGET)
            budget = value
        self.db.execute("UPDATE billing_settings SET research_budget=?,updated=? WHERE id=1",
                        (budget, self.clock()))
        return self.budget_state()

    # ------------------------------------------------------------- limits
    def _plan_limit(self):
        if not self.cloud:
            return None
        return PLAN_INDEX[self.subscription()["plan"]]["researchBriefsPerMonth"]

    def _limits(self):
        plan_limit = self._plan_limit()
        budget = self.budget()
        values = [value for value in (plan_limit, budget) if value is not None]
        effective = min(values) if values else None
        if plan_limit is not None and (budget is None or plan_limit <= budget):
            source = "plan"
        elif budget is not None:
            source = "budget"
        else:
            source = "none"
        return {"plan": plan_limit, "budget": budget, "effective": effective, "source": source}

    # --------------------------------------------------------------- usage
    @staticmethod
    def _month(value):
        if not isinstance(value, str) or not MONTH.match(value):
            raise BillingError("Month must be YYYY-MM")
        return value

    def usage(self, month=None):
        month = self._month(month or _current_month(self.clock()))
        briefs = self.db.execute(
            "SELECT COUNT(*) FROM research WHERE substr(created,1,7)=?", (month,)).fetchone()[0]
        drafts = self.db.execute(
            "SELECT COUNT(*) FROM billing_usage WHERE kind='model.draft' AND substr(at,1,7)=?",
            (month,)).fetchone()[0]
        limits = self._limits()
        effective = limits["effective"]
        remaining = None if effective is None else max(0, int(effective) - int(briefs))
        return {
            "format": BILLING_FORMAT,
            "month": month,
            "researchBriefs": int(briefs),
            "modelDrafts": int(drafts),
            "plan": self.subscription()["plan"],
            "planLimit": limits["plan"],
            "budget": limits["budget"],
            "limit": effective,
            "limitSource": limits["source"],
            "remaining": remaining,
            "exhausted": effective is not None and int(briefs) >= int(effective),
        }

    def budget_state(self):
        return self.usage(_current_month(self.clock()))

    def assert_brief_allowed(self):
        state = self.budget_state()
        if not self.cloud:
            return state
        plan_limit = PLAN_INDEX[self.subscription()["plan"]]["researchBriefsPerMonth"]
        if plan_limit is not None and state["researchBriefs"] >= plan_limit:
            raise BillingError(
                "Monthly plan quota reached (%d of %d new research briefs on %s); "
                "no new brief was created"
                % (state["researchBriefs"], plan_limit,
                   PLAN_INDEX[self.subscription()["plan"]]["name"]),
                409, "plan_quota_exhausted")
        if state["budget"] is not None and state["researchBriefs"] >= state["budget"]:
            raise BillingError(
                "Monthly research budget reached (%d of %d); no new brief was created"
                % (state["researchBriefs"], state["budget"]),
                409, "research_budget_exhausted")
        return state

    def record_model_draft(self, model=None):
        meta = {"model": model} if model else {}
        self.db.execute("INSERT INTO billing_usage(kind,at,meta) VALUES('model.draft',?,?)",
                        (self.clock(), json.dumps(meta, ensure_ascii=False, sort_keys=True)))

    # -------------------------------------------------------- provider spend
    # #81: provider-call metering is additive and operator-only. These rows are
    # never read by ``usage``, ``status`` or invoice code, so no workspace role
    # learns a provider cost through ``/api/billing/*``.
    @staticmethod
    def _provider_cost(status, amount, currency, reason):
        if status == "unknown":
            if amount is not None:
                raise BillingError("An unknown provider cost cannot carry an amount")
            if not isinstance(reason, str) or not reason.strip():
                raise BillingError("An unknown provider cost needs a reason")
            if currency is not None and not (isinstance(currency, str) and re.fullmatch(r"[A-Z]{3}", currency)):
                raise BillingError("A provider cost currency must be an explicit 3-letter code")
            return None, currency, reason
        if status != "known":
            raise BillingError("Provider cost status must be known or unknown")
        if isinstance(amount, bool) or not isinstance(amount, int) or amount < 0:
            raise BillingError("A known provider cost must be a non-negative whole number of minor units")
        if not isinstance(currency, str) or not re.fullmatch(r"[A-Z]{3}", currency):
            raise BillingError("A known provider cost needs an explicit 3-letter currency")
        return amount, currency, reason

    def record_provider_usage(self, *, provider, tool, at, month, price_lookup, outcome,
                              cost_status, cost_minor=None, currency=None, reason=None,
                              workspace=None, traveller=None, run_id=None, task_key=None, units=1):
        """Record one provider call attempt (``called`` after egress, ``refused``)."""
        if not isinstance(provider, str) or not provider.strip():
            raise BillingError("A provider usage record needs a provider")
        if not isinstance(tool, str) or not tool.strip():
            raise BillingError("A provider usage record needs a tool")
        if isinstance(units, bool) or not isinstance(units, int) or units < 1:
            raise BillingError("Provider usage units must be a positive whole number")
        if not isinstance(month, str) or not MONTH.match(month):
            raise BillingError("Month must be YYYY-MM")
        if price_lookup not in ("found", "missing", "unconfigured", "invalid_config"):
            raise BillingError("Provider price lookup must be found, missing, unconfigured or invalid_config")
        if outcome not in ("called", "refused"):
            raise BillingError("Provider call outcome must be called or refused")
        amount, currency, reason = self._provider_cost(cost_status, cost_minor, currency, reason)
        cursor = self.db.execute(
            "INSERT INTO billing_provider_usage(at,month,workspace,traveller,run_id,task_key,"
            "provider,tool,units,price_lookup,outcome,cost_status,cost_minor,currency,reason) "
            "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (str(at), month, None if workspace is None else str(workspace),
             None if traveller is None else str(traveller),
             None if run_id is None else str(run_id),
             None if task_key is None else str(task_key),
             provider, tool, units, price_lookup, outcome, cost_status,
             amount, currency, reason))
        return int(cursor.lastrowid)

    def settle_provider_usage(self, row_id, *, outcome="refused", reason="pre_egress_failure"):
        """Settle a pre-egress record: a call that never left the node is not billed."""
        if outcome not in ("called", "refused"):
            raise BillingError("Provider call outcome must be called or refused")
        cursor = self.db.execute(
            "UPDATE billing_provider_usage SET outcome=?,reason=? WHERE id=?",
            (outcome, reason, int(row_id)))
        return cursor.rowcount > 0

    def provider_spend_minor(self, month, currency):
        """Total known cost of calls that actually left the node in one UTC month."""
        month = self._month(month)
        if not isinstance(currency, str) or not re.fullmatch(r"[A-Z]{3}", currency):
            raise BillingError("A provider cost currency must be an explicit 3-letter code")
        row = self.db.execute(
            "SELECT COALESCE(SUM(cost_minor),0) FROM billing_provider_usage "
            "WHERE month=? AND currency=? AND outcome='called' AND cost_status='known'",
            (month, currency)).fetchone()
        return int(row[0])

    # ------------------------------------------------------------- invoices
    def _line(self, kind, label, quantity, unit):
        return {"kind": kind, "label": label, "quantity": int(quantity),
                "unit": unit, "unitAmountMinor": None, "amountMinor": None}

    def issue(self, month=None):
        month = self._month(month or _current_month(self.clock()))
        if month > _current_month(self.clock()):
            raise BillingError("Cannot issue an invoice for a future month")
        existing = self.db.execute("SELECT * FROM billing_statements WHERE month=?", (month,)).fetchone()
        if existing:
            return json.loads(existing["body"])
        usage = self.usage(month)
        subscription = self.subscription()
        plan = PLAN_INDEX[subscription["plan"]]
        stamp = self.clock()
        state = "open" if month == _current_month(stamp) else "closed"
        seats = subscription["seats"] or 1
        body = {
            "format": INVOICE_FORMAT,
            "id": "inv_" + month.replace("-", ""),
            "month": month,
            "state": state,
            "plan": subscription["plan"],
            "planName": plan["name"],
            "subscription": {
                "plan": subscription["plan"],
                "status": subscription["status"],
                "seats": subscription["seats"],
                "periodStart": _month_start(month),
                "periodEnd": _month_start(_next_month(month)),
            },
            "currency": None,
            "amountMinor": None,
            "charge": "none",
            "pricing": "unpublished",
            "collection": "not_collected",
            "issuedAt": stamp,
            "usage": {
                "researchBriefs": usage["researchBriefs"],
                "modelDrafts": usage["modelDrafts"],
                "seats": seats,
                "planLimit": usage["planLimit"],
                "limit": usage["limit"],
                "limitSource": usage["limitSource"],
            },
            "lineItems": [
                self._line("plan.base", "%s 订阅" % plan["name"], 1, "月"),
                self._line("research.briefs", "新建研究任务", usage["researchBriefs"], "项"),
                self._line("model.drafts", "模型草稿", usage["modelDrafts"], "次"),
                self._line("seats", "订阅席位", seats, "席"),
            ],
            "totals": {"researchBriefs": usage["researchBriefs"],
                       "modelDrafts": usage["modelDrafts"], "seats": seats},
            "note": ("云端订阅账单只记录计划与用量；定价和收款尚未接入。"
                     if state == "closed" else
                     "本月临时账单；后续用量不会改变已签发的单据。"),
        }
        body["contentHash"] = _digest(body)
        self.db.execute("INSERT INTO billing_statements(month,body,created) VALUES(?,?,?)",
                        (month, json.dumps(body, ensure_ascii=False, sort_keys=True), stamp))
        return body

    def statements(self):
        rows = self.db.execute("SELECT * FROM billing_statements ORDER BY month DESC").fetchall()
        result = []
        for row in rows:
            body = json.loads(row["body"])
            result.append({
                "id": body.get("id"), "month": row["month"], "state": body.get("state"),
                "plan": body.get("plan"), "issuedAt": body.get("issuedAt"),
                "usage": body.get("usage"), "amountMinor": body.get("amountMinor"),
                "charge": body.get("charge"), "format": body.get("format"),
            })
        return result

    def statement(self, month):
        month = self._month(month)
        row = self.db.execute("SELECT * FROM billing_statements WHERE month=?", (month,)).fetchone()
        if row is None:
            raise BillingError("No invoice has been issued for %s" % month, 404,
                               "statement_not_found")
        return json.loads(row["body"])

    def reconcile(self, month):
        month = self._month(month)
        body = self.statement(month)
        issues = []
        if body.get("contentHash") != _digest(body):
            issues.append("content hash does not match the stored invoice")
        if body.get("format") not in (INVOICE_FORMAT, LEGACY_STATEMENT_FORMAT):
            issues.append("invoice format is not recognised")
        usage = body.get("usage") or {}
        lines = {line.get("kind"): line for line in body.get("lineItems") or []}
        for kind, key in (("research.briefs", "researchBriefs"), ("model.drafts", "modelDrafts")):
            line = lines.get(kind)
            if line is None:
                issues.append("%s line is missing" % kind)
            elif line.get("quantity") != usage.get(key):
                issues.append("%s quantity does not match the recorded usage" % kind)
            elif line.get("amountMinor") is not None:
                issues.append("%s must not carry an amount while pricing is unpublished" % kind)
        totals = body.get("totals") or {}
        for key in ("researchBriefs", "modelDrafts"):
            if totals.get(key) != usage.get(key):
                issues.append("%s total does not match the recorded usage" % key)
        if body.get("charge") != "none" or body.get("amountMinor") is not None:
            issues.append("an unpublished invoice must not charge")
        live = self.usage(month)
        pending = {key: live[key] for key in ("researchBriefs", "modelDrafts")
                   if live[key] != usage.get(key)}
        if body.get("state") == "closed" and pending:
            issues.append("live usage changed after a closed invoice was issued")
        return {"ok": not issues, "month": month, "state": body.get("state"),
                "issues": issues, "pending": pending, "usage": usage, "live": live}

    # ----------------------------------------------------------- model key
    def key_status(self):
        if self.key_path is None or not self.key_path.is_file():
            return {"configured": False, "fingerprint": None, "updated": None,
                    "storage": "none"}
        try:
            raw = self.key_path.read_text(encoding="utf-8")
            stamp = dt.datetime.fromtimestamp(self.key_path.stat().st_mtime,
                                              dt.timezone.utc).isoformat()
        except OSError:
            return {"configured": False, "fingerprint": None, "updated": None,
                    "storage": "unreadable"}
        if not KEY.match(raw.strip()):
            return {"configured": False, "fingerprint": None, "updated": stamp,
                    "storage": "invalid"}
        return {"configured": True, "fingerprint": _fingerprint(raw.strip()),
                "updated": stamp, "storage": "local-file"}

    def model_key(self):
        if self.key_path is None or not self.key_path.is_file():
            return None
        try:
            raw = self.key_path.read_text(encoding="utf-8").strip()
        except OSError:
            return None
        return raw if KEY.match(raw) else None

    def set_model_key(self, value):
        if not isinstance(value, str):
            raise BillingError("Model key must be a string")
        raw = value.strip()
        if not KEY.match(raw):
            raise BillingError("Model key must be 16-256 printable characters without spaces")
        if self.key_path is None:
            raise BillingError("An in-memory workspace cannot store a model key", 409,
                               "key_storage_unavailable")
        self.key_path.parent.mkdir(parents=True, exist_ok=True)
        temporary = self.key_path.with_name(self.key_path.name + ".tmp-" + uuid.uuid4().hex)
        fd = os.open(str(temporary), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            os.write(fd, raw.encode("utf-8"))
            os.fsync(fd)
        finally:
            os.close(fd)
        try:
            os.replace(str(temporary), str(self.key_path))
            os.chmod(str(self.key_path), 0o600)
        except Exception:
            try:
                temporary.unlink()
            except OSError:
                pass
            raise
        return self.key_status()

    def revoke_model_key(self):
        if self.key_path is not None:
            try:
                self.key_path.unlink()
            except FileNotFoundError:
                pass
            except OSError as error:
                raise BillingError("Could not remove the model key: %s" % error, 500,
                                   "key_revoke_failed")
        return self.key_status()

    # ------------------------------------------------------------- summary
    def _plan_catalogue(self):
        subscription = self.subscription()
        provider = self.provider.status() if self.cloud else None
        plans = []
        source = ((PLAN_INDEX[ident] for ident in CLOUD_PLANS) if self.cloud
                  else (PLAN_INDEX["self_hosted"],))
        for plan in source:
            current = plan["id"] == subscription["plan"]
            if current:
                available, reason = True, None
            elif not self.cloud:
                available, reason = False, "cloud_billing_unavailable"
            elif plan["id"] == "free":
                available, reason = True, None
            elif provider and provider.get("checkout"):
                available, reason = True, None
            else:
                available, reason = False, "payment_provider_unavailable"
            plans.append(dict(plan, current=current, available=available,
                              unavailableReason=reason))
        return plans

    def status(self):
        usage = self.usage()
        subscription = self.subscription()
        return {
            "format": BILLING_FORMAT,
            "deployment": "cloud" if self.cloud else "self-hosted",
            "plan": subscription["plan"],
            "subscription": subscription,
            "provider": self.provider.status() if self.cloud else {
                "id": "self-hosted", "status": "not_applicable", "checkout": False,
                "webhook": False, "note": "该节点为自托管部署，不使用云端订阅。"},
            "charged": False,
            "currency": None,
            "pricing": "unpublished",
            "plans": self._plan_catalogue(),
            "usage": usage,
            "budget": self.budget(),
            "remaining": usage["remaining"],
            "key": self.key_status(),
            "statements": self.statements(),
            "invoices": self.statements(),
        }
