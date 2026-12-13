"""Local usage accounting, entitlement preview and model-key storage.

Aerion Local is free and unlimited: this module never charges, never contacts a
network and never gates the ledger. It records what the local node actually
used, lets the owner set an optional monthly budget for *new* research briefs,
issues immutable usage statements for a month, and keeps a loopback model key
in a `0600` file outside the database and the backup archive.

The plan catalogue mirrors `docs/PRODUCT.md` as a read-only preview for the
future hosted service. A plan is not selectable here because there is no
hosted account or payment: `local` is the only plan that applies to this node.

Author: HugoXK. Python standard library only.
"""
import datetime as dt
import hashlib
import json
import os
import re
import uuid
from pathlib import Path

BILLING_FORMAT = "aerion-billing-v1"
STATEMENT_FORMAT = "aerion-statement-v1"
MONTH = re.compile(r"^\d{4}-(0[1-9]|1[0-2])$")
KEY = re.compile(r"^[\x21-\x7e]{16,256}$")
MAX_BUDGET = 10000
MAX_KEY_BYTES = 4096

PLANS = (
    {
        "id": "local",
        "name": "Local",
        "availability": "shipped",
        "price": {"kind": "free", "amount": None, "note": "永久免费"},
        "researchBriefsPerMonth": None,
        "seats": 1,
        "features": ["完整本地档案", "地图与护照", "无限研究任务", "无账号、无遥测"],
        "note": "本机节点始终完整可用；预算只由你自愿设置。",
    },
    {
        "id": "free",
        "name": "Free",
        "availability": "preview",
        "price": {"kind": "subscription", "amount": None, "note": "托管计划，未定价"},
        "researchBriefsPerMonth": 10,
        "seats": 1,
        "features": ["个人档案", "地图与护照", "每月 10 个新研究任务"],
        "note": "托管服务尚未提供；这里只展示目录，不会限制本机。",
    },
    {
        "id": "pro",
        "name": "Pro",
        "availability": "preview",
        "price": {"kind": "subscription", "amount": None, "note": "托管计划，未定价"},
        "researchBriefsPerMonth": None,
        "seats": 1,
        "features": ["无限研究任务", "高级覆盖报告", "自定义护照域名", "API 令牌", "更长历史导出"],
        "note": "托管服务尚未提供；本机已包含全部本地能力。",
    },
    {
        "id": "crew",
        "name": "Crew",
        "availability": "preview",
        "price": {"kind": "subscription", "amount": None, "note": "托管计划，未定价"},
        "researchBriefsPerMonth": None,
        "seats": None,
        "features": ["共享工作区", "角色与邀请", "共享地图"],
        "note": "本机可用 --tenancy 验证角色与共享工作区。",
    },
    {
        "id": "supporter",
        "name": "Supporter",
        "availability": "preview",
        "price": {"kind": "optional", "amount": None, "note": "自愿支持，未定价"},
        "researchBriefsPerMonth": 10,
        "seats": 1,
        "features": ["与 Free 相同的功能", "支持开放数据工作"],
        "note": "可选支持，不增加功能；本机没有支付入口。",
    },
)

PLAN_INDEX = {plan["id"]: plan for plan in PLANS}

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
CREATE TABLE IF NOT EXISTS billing_statements(
  month TEXT PRIMARY KEY,
  body TEXT NOT NULL,
  created TEXT NOT NULL
);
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


class BillingStore:
    """Accounting for one workspace database.

    The caller owns the workspace lock. Every method is deterministic for a
    supplied clock so tests can issue statements for a closed month.
    """

    def __init__(self, db, key_path=None, clock=None):
        self.db = db
        self.key_path = Path(key_path) if key_path else None
        self.clock = clock or (lambda: dt.datetime.now(dt.timezone.utc).isoformat())
        self.db.executescript(SCHEMA_SQL)
        self.db.execute("INSERT OR IGNORE INTO billing_settings VALUES(1,NULL,?)", (self.clock(),))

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
        budget = self.budget()
        remaining = None if budget is None else max(0, int(budget) - int(briefs))
        return {
            "format": BILLING_FORMAT,
            "month": month,
            "researchBriefs": int(briefs),
            "modelDrafts": int(drafts),
            "budget": budget,
            "remaining": remaining,
            "exhausted": budget is not None and int(briefs) >= int(budget),
        }

    def budget_state(self):
        month = _current_month(self.clock())
        return self.usage(month)

    def assert_brief_allowed(self):
        state = self.budget_state()
        if state["exhausted"]:
            raise BillingError(
                "Monthly research budget reached (%d of %d); no new brief was created"
                % (state["researchBriefs"], state["budget"]),
                409, "research_budget_exhausted")
        return state

    def record_model_draft(self, model=None):
        meta = {"model": model} if model else {}
        self.db.execute("INSERT INTO billing_usage(kind,at,meta) VALUES('model.draft',?,?)",
                        (self.clock(), json.dumps(meta, ensure_ascii=False, sort_keys=True)))

    # ---------------------------------------------------------- statements
    def _line(self, kind, label, quantity, unit):
        return {"kind": kind, "label": label, "quantity": int(quantity),
                "unit": unit, "unitAmountMinor": None, "amountMinor": None}

    def issue(self, month=None):
        month = self._month(month or _current_month(self.clock()))
        if month > _current_month(self.clock()):
            raise BillingError("Cannot issue a statement for a future month")
        existing = self.db.execute("SELECT * FROM billing_statements WHERE month=?", (month,)).fetchone()
        if existing:
            return json.loads(existing["body"])
        usage = self.usage(month)
        stamp = self.clock()
        state = "open" if month == _current_month(stamp) else "closed"
        body = {
            "format": STATEMENT_FORMAT,
            "id": "stmt_" + month.replace("-", ""),
            "month": month,
            "state": state,
            "plan": "local",
            "currency": None,
            "amountMinor": None,
            "charge": "none",
            "issuedAt": stamp,
            "usage": {key: usage[key] for key in ("researchBriefs", "modelDrafts")},
            "lineItems": [
                self._line("research.briefs", "新建研究任务", usage["researchBriefs"], "项"),
                self._line("model.drafts", "本地模型草稿", usage["modelDrafts"], "次"),
                self._line("seats", "本地席位", 1, "席"),
            ],
            "totals": {"researchBriefs": usage["researchBriefs"],
                       "modelDrafts": usage["modelDrafts"], "seats": 1},
            "note": ("本机结算单只记录用量，不收费、不出网。"
                     if state == "closed" else
                     "本月临时结算单；后续用量不会改变已签发的单据。"),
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
                "issuedAt": body.get("issuedAt"), "usage": body.get("usage"),
                "amountMinor": body.get("amountMinor"), "charge": body.get("charge"),
            })
        return result

    def statement(self, month):
        month = self._month(month)
        row = self.db.execute("SELECT * FROM billing_statements WHERE month=?", (month,)).fetchone()
        if row is None:
            raise BillingError("No statement has been issued for %s" % month, 404, "statement_not_found")
        return json.loads(row["body"])

    def reconcile(self, month):
        month = self._month(month)
        body = self.statement(month)
        issues = []
        if body.get("contentHash") != _digest(body):
            issues.append("content hash does not match the stored statement")
        if body.get("format") != STATEMENT_FORMAT:
            issues.append("statement format is not %s" % STATEMENT_FORMAT)
        usage = body.get("usage") or {}
        lines = {line.get("kind"): line for line in body.get("lineItems") or []}
        for kind, key in (("research.briefs", "researchBriefs"), ("model.drafts", "modelDrafts")):
            line = lines.get(kind)
            if line is None:
                issues.append("%s line is missing" % kind)
            elif line.get("quantity") != usage.get(key):
                issues.append("%s quantity does not match the recorded usage" % kind)
            elif line.get("amountMinor") is not None:
                issues.append("%s must not carry an amount on a local statement" % kind)
        totals = body.get("totals") or {}
        for key in ("researchBriefs", "modelDrafts"):
            if totals.get(key) != usage.get(key):
                issues.append("%s total does not match the recorded usage" % key)
        if body.get("charge") != "none" or body.get("amountMinor") is not None:
            issues.append("a local statement must not charge")
        live = self.usage(month)
        pending = {key: live[key] for key in ("researchBriefs", "modelDrafts")
                   if live[key] != usage.get(key)}
        if body.get("state") == "closed" and pending:
            issues.append("live usage changed after a closed statement was issued")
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
    def status(self):
        month = _current_month(self.clock())
        usage = self.usage(month)
        budget = self.budget()
        return {
            "format": BILLING_FORMAT,
            "plan": "local",
            "charged": False,
            "currency": None,
            "plans": [dict(plan, current=plan["id"] == "local",
                           available=plan["availability"] == "shipped") for plan in PLANS],
            "usage": usage,
            "budget": budget,
            "remaining": usage["remaining"],
            "key": self.key_status(),
            "statements": self.statements(),
        }
