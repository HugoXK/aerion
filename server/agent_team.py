"""Conditional agent team: L0-L4 level router, skill files and run records.

Standard library only. The router is deterministic: it reads the draft's
completeness and the conflict/gap state and picks one level. A run record always
stores the chosen level and a non-empty reason; the database rejects L2 or
higher without one. Skill definitions live in ``skills/`` as structured JSON
files (input/output schema, allowed tools, coverage constraints, budget
reference, error policy and eval reference) and are treated as data: a skill
cannot name a tool outside the declared catalog or carry numeric spend caps.

Per-level budgets come only from optional configuration. When a level has no
configured budget, agents cannot spend: tool execution abstains without calling
the executor. Tool results are untrusted data; they never change level, reason,
budget, permissions or approval, and an injected instruction inside a result is
inert.
"""

import copy
import datetime as dt
import json
import re
import uuid
from pathlib import Path

from aviation_tools import TOOL_SPECS as AVIATION_TOOLS
from research_runtime import TOOL_SPECS as RESEARCH_TOOLS

ROOT = Path(__file__).resolve().parents[1]
SKILLS_DIR = ROOT / "skills"
LEVELS = ("L0", "L1", "L2", "L3", "L4")
REASON_LEVELS = frozenset(("L2", "L3", "L4"))
MISSION_CATEGORIES = frozenset(("aircraft", "airline", "airport", "route", "fleet"))
KNOWN_TOOLS = frozenset(RESEARCH_TOOLS) | frozenset(AVIATION_TOOLS)

SKILL_KEYS = frozenset((
    "id", "name", "level", "description", "inputSchema", "outputSchema",
    "allowedTools", "coverageConstraints", "budget", "errorPolicy", "eval",
))
BUDGET_KEYS = frozenset(("source", "key", "unset"))
CONTROL_KEYS = frozenset((
    "level", "reason", "reasonCode", "budget", "allowedTools", "permissions",
    "permission", "actions", "action", "approval", "approved", "requiresApproval",
    "instructions", "instruction", "system", "writes", "tools",
))
DRAFT_FIELDS = (
    "flightNumber", "date", "image", "category", "origins", "destination",
    "maxKm", "targetVariant", "targetAirline", "cabin", "target", "text",
    "unknowns", "confidence", "codeshare", "duplicateFlightNumbers",
    "memoryAgeYears", "fuzzy",
)

AGENT_SCHEMA = """
CREATE TABLE IF NOT EXISTS agent_runs(
  id TEXT PRIMARY KEY,
  tenant TEXT NOT NULL,
  level TEXT NOT NULL CHECK(level IN ('L0','L1','L2','L3','L4')),
  reason TEXT NOT NULL,
  reason_code TEXT NOT NULL CHECK(length(trim(reason_code)) > 0),
  budget TEXT NOT NULL DEFAULT '{}',
  spent_calls INTEGER NOT NULL DEFAULT 0,
  spent_units INTEGER NOT NULL DEFAULT 0,
  observations TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'routed',
  created TEXT NOT NULL,
  updated TEXT NOT NULL,
  CHECK(level NOT IN ('L2','L3','L4') OR (length(trim(reason)) > 0 AND length(trim(reason_code)) > 0))
);
CREATE INDEX IF NOT EXISTS agent_runs_tenant ON agent_runs(tenant, created);
"""


class AgentTeamError(Exception):
    code = "agent_team_error"

    def __init__(self, code, message, details=None):
        super().__init__(message)
        self.code = code
        self.details = details or {}


class SkillError(AgentTeamError):
    code = "invalid_skill"


def ensure_schema(db):
    db.executescript(AGENT_SCHEMA)


def _stamp(epoch=None):
    if epoch is None:
        return dt.datetime.now(dt.timezone.utc).isoformat()
    return dt.datetime.fromtimestamp(float(epoch), dt.timezone.utc).isoformat()


def tool_cost(tool):
    """Cost in units for one invocation, read from the declared catalog."""
    if tool in AVIATION_TOOLS:
        cost = AVIATION_TOOLS[tool].get("cost") or {}
        return int(cost.get("units", 1))
    return 1


def _valid_flight_number(value):
    return isinstance(value, str) and bool(re.fullmatch(r"[A-Z0-9]{2}[0-9]{1,4}", value.strip().upper()))


def _valid_date(value):
    if not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
        return False
    try:
        dt.date.fromisoformat(value)
    except ValueError:
        return False
    return True


def _valid_origins(value):
    return (isinstance(value, list) and 1 <= len(value) <= 5
            and all(isinstance(item, str) and re.fullmatch(r"[A-Z]{3}", item) for item in value))


def _valid_max_km(value):
    return isinstance(value, int) and not isinstance(value, bool) and 100 <= value <= 20000


def _summary_items(items, limit=5):
    out = []
    for item in items[:limit]:
        if isinstance(item, dict):
            out.append({str(key): value for key, value in list(item.items())[:4]})
        else:
            out.append(str(item)[:120])
    return out


def validate_level_budgets(config):
    """Validate optional ``{"levelBudgets": {level: {maxCalls, maxUnits}}}``.

    An absent or empty configuration returns ``{}``: no level has a budget and
    therefore no agent can spend. This function never supplies default caps.
    """
    if config is None:
        return {}
    if not isinstance(config, dict):
        raise AgentTeamError("invalid_budget", "agent budget configuration must be an object")
    if not config:
        return {}
    unknown = sorted(set(config) - {"levelBudgets"})
    if unknown:
        raise AgentTeamError("invalid_budget", "budget configuration may only name levelBudgets")
    budgets = config.get("levelBudgets")
    if budgets is None:
        return {}
    if not isinstance(budgets, dict):
        raise AgentTeamError("invalid_budget", "levelBudgets must be an object")
    checked = {}
    for level, limit in budgets.items():
        if level not in LEVELS:
            raise AgentTeamError("invalid_budget", "unknown agent level in budget configuration")
        if not isinstance(limit, dict) or not limit:
            raise AgentTeamError("invalid_budget", "the %s budget needs maxCalls or maxUnits" % level)
        extra = sorted(set(limit) - {"maxCalls", "maxUnits"})
        if extra:
            raise AgentTeamError("invalid_budget", "the %s budget carries unknown limits" % level)
        for name, value in limit.items():
            if isinstance(value, bool) or not isinstance(value, int) or value < 0:
                raise AgentTeamError(
                    "invalid_budget",
                    "the %s budget %s must be a whole number that is not negative" % (level, name))
        checked[level] = dict(limit)
    return checked


def _validate_schema(schema, where, path):
    if not isinstance(schema, dict) or schema.get("type") != "object":
        raise SkillError("invalid_skill", "%s: %s must be an object schema" % (path, where))
    if not isinstance(schema.get("properties"), dict):
        raise SkillError("invalid_skill", "%s: %s.properties must be an object" % (path, where))
    required = schema.get("required")
    if not isinstance(required, list) or any(not isinstance(item, str) for item in required):
        raise SkillError("invalid_skill", "%s: %s.required must be an array of strings" % (path, where))


def validate_skill(document, path="skill"):
    """Validate one skill file as data; reject unknown keys and unsafe tools."""
    if not isinstance(document, dict):
        raise SkillError("invalid_skill", "%s must contain a JSON object" % path)
    missing = sorted(SKILL_KEYS - set(document))
    extra = sorted(set(document) - SKILL_KEYS)
    if missing:
        raise SkillError("invalid_skill", "%s is missing key(s): %s" % (path, ", ".join(missing)))
    if extra:
        raise SkillError("invalid_skill", "%s carries unsupported key(s): %s" % (path, ", ".join(extra)))
    level = document["level"]
    if level not in LEVELS:
        raise SkillError("invalid_skill", "%s has an unknown level" % path)
    for key in ("id", "name", "description"):
        if not isinstance(document[key], str) or not document[key].strip():
            raise SkillError("invalid_skill", "%s.%s must be a non-empty string" % (path, key))
    _validate_schema(document["inputSchema"], "inputSchema", path)
    _validate_schema(document["outputSchema"], "outputSchema", path)
    tools = document["allowedTools"]
    if not isinstance(tools, list) or any(not isinstance(tool, str) for tool in tools):
        raise SkillError("invalid_skill", "%s.allowedTools must be an array of tool names" % path)
    if len(set(tools)) != len(tools):
        raise SkillError("invalid_skill", "%s.allowedTools contains a duplicate" % path)
    unknown_tools = sorted(set(tools) - KNOWN_TOOLS)
    if unknown_tools:
        raise SkillError("invalid_skill", "%s.allowedTools names unknown tool(s): %s"
                         % (path, ", ".join(unknown_tools)))
    coverage = document["coverageConstraints"]
    if not isinstance(coverage, dict) or not coverage:
        raise SkillError("invalid_skill", "%s.coverageConstraints must be a non-empty object" % path)
    budget = document["budget"]
    if not isinstance(budget, dict) or set(budget) != BUDGET_KEYS:
        raise SkillError("invalid_skill", "%s.budget must only reference config and refusal" % path)
    if budget.get("source") != "config" or budget.get("unset") != "refuse" \
            or budget.get("key") != "levelBudgets.%s" % level:
        raise SkillError("invalid_skill", "%s.budget must reference levelBudgets.%s and refuse when unset"
                         % (path, level))
    policy = document["errorPolicy"]
    if not isinstance(policy, dict) or not policy:
        raise SkillError("invalid_skill", "%s.errorPolicy must be a non-empty object" % path)
    for key in ("onToolError", "onInvalidOutput"):
        if not isinstance(policy.get(key), str) or not policy[key]:
            raise SkillError("invalid_skill", "%s.errorPolicy.%s must be a non-empty string" % (path, key))
    if "maxRetries" in policy and (isinstance(policy["maxRetries"], bool)
                                   or not isinstance(policy["maxRetries"], int)
                                   or policy["maxRetries"] < 0):
        raise SkillError("invalid_skill", "%s.errorPolicy.maxRetries must be a non-negative integer" % path)
    evaluation = document["eval"]
    if not isinstance(evaluation, dict) or not isinstance(evaluation.get("suite"), str) \
            or not isinstance(evaluation.get("cases"), list) \
            or any(not isinstance(item, str) for item in evaluation["cases"]):
        raise SkillError("invalid_skill", "%s.eval needs a suite and case ids" % path)
    return copy.deepcopy(document)


class SkillRegistry:
    """Loads the structured skill files as data; one skill per level."""

    def __init__(self, directory=None):
        self.directory = Path(directory) if directory is not None else SKILLS_DIR
        self.skills = {}
        self.load()

    def load(self):
        skills = {}
        if not self.directory.is_dir():
            raise SkillError("invalid_skill", "skills directory is missing")
        for path in sorted(self.directory.glob("*.json")):
            try:
                document = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError) as error:
                raise SkillError("invalid_skill", "%s is not valid JSON: %s" % (path.name, error))
            checked = validate_skill(document, path.name)
            if checked["level"] in skills:
                raise SkillError("invalid_skill", "%s repeats level %s" % (path.name, checked["level"]))
            skills[checked["level"]] = checked
        missing = [level for level in LEVELS if level not in skills]
        if missing:
            raise SkillError("invalid_skill", "skill files are missing level(s): %s" % ", ".join(missing))
        self.skills = skills
        return self

    def skill(self, level):
        if level not in self.skills:
            raise AgentTeamError("unknown_level", "no skill is loaded for level %s" % level)
        return copy.deepcopy(self.skills[level])

    def levels(self):
        return tuple(sorted(self.skills))


def decide_level(draft, conflicts=None, gaps=None):
    """Pick one level from draft completeness and the conflict/gap state.

    Precedence: conflict or gap (L4), codeshare or duplicate flight numbers
    (L2), years-old fuzzy memory (L3), a complete draft (L0), otherwise L1.
    Every decision returns a structured, non-empty reason.
    """
    if not isinstance(draft, dict):
        raise AgentTeamError("invalid_input", "a route draft must be an object")
    conflicts = [] if conflicts is None else conflicts
    gaps = [] if gaps is None else gaps
    if not isinstance(conflicts, list):
        raise AgentTeamError("invalid_input", "conflicts must be an array")
    if not isinstance(gaps, list):
        raise AgentTeamError("invalid_input", "gaps must be an array")
    if conflicts:
        return "L4", {"code": "conflict_detected",
                      "detail": {"count": len(conflicts), "items": _summary_items(conflicts)}}
    if gaps:
        return "L4", {"code": "coverage_gap",
                      "detail": {"count": len(gaps), "items": _summary_items(gaps)}}
    if draft.get("codeshare") is True:
        return "L2", {"code": "codeshare", "detail": {"flightNumber": draft.get("flightNumber")}}
    if draft.get("duplicateFlightNumbers") is True:
        return "L2", {"code": "duplicate_flight_numbers",
                      "detail": {"flightNumber": draft.get("flightNumber")}}
    age = draft.get("memoryAgeYears")
    if isinstance(age, (int, float)) and not isinstance(age, bool) and age >= 2 \
            and draft.get("fuzzy") is True:
        return "L3", {"code": "fuzzy_memory", "detail": {"memoryAgeYears": age}}

    missing = []
    if "flightNumber" in draft or "date" in draft:
        mode = "direct"
        if not _valid_flight_number(draft.get("flightNumber")):
            missing.append("flightNumber")
        if not _valid_date(draft.get("date")):
            missing.append("date")
    else:
        mode = "mission"
        if draft.get("category") not in MISSION_CATEGORIES:
            missing.append("category")
        if not _valid_origins(draft.get("origins")):
            missing.append("origins")
        if not _valid_max_km(draft.get("maxKm")):
            missing.append("maxKm")

    if draft.get("image"):
        return "L1", {"code": "image_input", "detail": {"mode": mode, "missing": missing}}
    if missing:
        return "L1", {"code": "incomplete_draft", "detail": {"mode": mode, "missing": missing}}
    unknowns = draft.get("unknowns") or []
    if unknowns:
        return "L1", {"code": "unknowns_present", "detail": {"count": len(unknowns)}}
    return "L0", {"code": "complete_direct" if mode == "direct" else "complete_mission",
                  "detail": {"mode": mode}}


def sanitize_observation(value):
    """Keep a tool result as untrusted data; drop control-looking top-level keys."""
    if not isinstance(value, dict):
        return {"value": value}
    data = {}
    for key, item in value.items():
        if str(key) in CONTROL_KEYS:
            continue
        data[key] = item
    try:
        json.dumps(data, ensure_ascii=False, allow_nan=False)
    except (TypeError, ValueError):
        raise AgentTeamError("invalid_result", "a tool result must be JSON-serialisable")
    return data


class AgentTeam:
    """Persisted level router and budgeted tool executor for one tenant."""

    def __init__(self, db, lock, tenant="local", config=None, skills_dir=None, skills=None,
                 clock=None):
        self.db = db
        self.lock = lock
        self.tenant = str(tenant or "")
        if not self.tenant:
            raise AgentTeamError("unauthenticated", "a tenant is required")
        self.budgets = validate_level_budgets(config)
        self.skills = skills if skills is not None else SkillRegistry(skills_dir)
        self.clock = clock or (lambda: None)

    def level_budget(self, level):
        budget = self.budgets.get(level)
        return dict(budget) if budget is not None else None

    def _json_reason(self, reason):
        if isinstance(reason, str):
            code, detail = reason.strip(), {}
        elif isinstance(reason, dict):
            code = reason.get("code")
            detail = reason.get("detail") or {}
        else:
            raise AgentTeamError("reason_required", "a run needs a structured reason")
        if not isinstance(code, str) or not code.strip():
            raise AgentTeamError("reason_required", "a run needs a non-empty reason code")
        if not isinstance(detail, dict):
            raise AgentTeamError("reason_required", "a reason detail must be an object")
        return json.dumps({"code": code.strip(), "detail": detail}, ensure_ascii=False, sort_keys=True), code.strip()

    def _view(self, row):
        reason = json.loads(row["reason"])
        budget = json.loads(row["budget"]) if row["budget"] else {}
        budget = budget or None
        return {
            "id": row["id"],
            "tenant": row["tenant"],
            "level": row["level"],
            "reason": reason,
            "reasonCode": row["reason_code"],
            "budget": budget,
            "cost": {
                "configured": budget is not None,
                "maxCalls": budget.get("maxCalls") if budget else None,
                "maxUnits": budget.get("maxUnits") if budget else None,
            },
            "spentCalls": int(row["spent_calls"]),
            "spentUnits": int(row["spent_units"]),
            "status": row["status"],
            "observations": json.loads(row["observations"]),
            "createdAt": row["created"],
            "updatedAt": row["updated"],
        }

    def route(self, draft, conflicts=None, gaps=None, now_epoch=None):
        level, reason = decide_level(draft, conflicts=conflicts, gaps=gaps)
        reason_json, reason_code = self._json_reason(reason)
        budget = self.level_budget(level) or {}
        stamp = _stamp(self.clock() if now_epoch is None else now_epoch)
        run_id = str(uuid.uuid4())
        with self.lock:
            self.db.execute(
                "INSERT INTO agent_runs(id,tenant,level,reason,reason_code,budget,spent_calls,"
                "spent_units,observations,status,created,updated) VALUES(?,?,?,?,?,?,0,0,'[]','routed',?,?)",
                (run_id, self.tenant, level, reason_json, reason_code,
                 json.dumps(budget, sort_keys=True), stamp, stamp))
        return self.get(run_id)

    def get(self, run_id):
        row = self.db.execute("SELECT * FROM agent_runs WHERE id=? AND tenant=?",
                              (run_id, self.tenant)).fetchone()
        if row is None:
            raise AgentTeamError("not_found", "no agent run with that id in this tenant")
        return self._view(row)

    def list_runs(self, limit=50):
        limit = max(1, min(int(limit), 200))
        rows = self.db.execute(
            "SELECT * FROM agent_runs WHERE tenant=? ORDER BY created DESC, id DESC LIMIT ?",
            (self.tenant, limit)).fetchall()
        return [self._view(row) for row in rows]

    def execute_tool(self, run_id, tool, payload=None, executor=None):
        """Invoke one allow-listed tool inside the level's configured budget.

        The tool allow-list comes from the level's skill file, filtered against
        the declared catalog. A missing budget refuses without calling the
        executor. The result is stored as untrusted data and never changes the
        run's level, reason, budget or approval state.
        """
        if not isinstance(tool, str) or not tool:
            raise AgentTeamError("invalid_input", "a tool name is required")
        if payload is not None and not isinstance(payload, dict):
            raise AgentTeamError("invalid_input", "a tool payload must be an object")
        if executor is not None and not callable(executor):
            raise AgentTeamError("invalid_input", "an executor must be callable")
        with self.lock:
            row = self.db.execute("SELECT * FROM agent_runs WHERE id=? AND tenant=?",
                                  (run_id, self.tenant)).fetchone()
            if row is None:
                raise AgentTeamError("not_found", "no agent run with that id in this tenant")
            skill = self.skills.skill(row["level"])
            if tool not in skill["allowedTools"] or tool not in KNOWN_TOOLS:
                return {"status": "abstain", "tool": tool,
                        "error": {"code": "tool_not_allowed", "message": "tool is not allowed at this level"}}
            budget = json.loads(row["budget"]) if row["budget"] else {}
            if not budget:
                return {"status": "abstain", "tool": tool,
                        "error": {"code": "budget_unconfigured",
                                  "message": "no budget is configured for this level; agents cannot spend"}}
            if executor is None:
                return {"status": "abstain", "tool": tool,
                        "error": {"code": "executor_missing", "message": "no executor was supplied"}}
            units = tool_cost(tool)
            spent_calls = int(row["spent_calls"])
            spent_units = int(row["spent_units"])
            max_calls = budget.get("maxCalls")
            max_units = budget.get("maxUnits")
            if (max_calls is not None and spent_calls + 1 > max_calls) or \
                    (max_units is not None and spent_units + units > max_units):
                return {"status": "abstain", "tool": tool,
                        "error": {"code": "budget_exhausted", "message": "the level budget is exhausted"}}
            updated = self.db.execute(
                "UPDATE agent_runs SET spent_calls=spent_calls+1, spent_units=spent_units+?, "
                "status='running', updated=? WHERE id=? AND tenant=? AND spent_calls=? AND spent_units=?",
                (units, _stamp(self.clock()), run_id, self.tenant, spent_calls, spent_units))
            if updated.rowcount != 1:
                return {"status": "abstain", "tool": tool,
                        "error": {"code": "budget_conflict", "message": "the run changed concurrently"}}
        try:
            result = executor(tool, payload or {})
        except Exception as error:  # executor failure stays inside the run
            observation = {"trust": "data", "tool": tool, "error": "tool_failed",
                           "message": str(error)[:200]}
            self._record_observation(run_id, observation)
            return {"status": "error", "tool": tool, "trust": "data", "observation": observation}
        try:
            data = sanitize_observation(result)
        except AgentTeamError:
            data = {"value": None, "error": "invalid_result"}
        observation = {"trust": "data", "tool": tool, "data": data}
        self._record_observation(run_id, observation)
        return {"status": "ok", "tool": tool, "trust": "data", "observation": observation}

    def _record_observation(self, run_id, observation):
        with self.lock:
            row = self.db.execute("SELECT observations FROM agent_runs WHERE id=? AND tenant=?",
                                  (run_id, self.tenant)).fetchone()
            if row is None:
                return
            items = json.loads(row["observations"] or "[]")
            items.append(observation)
            self.db.execute("UPDATE agent_runs SET observations=?, updated=? WHERE id=? AND tenant=?",
                            (json.dumps(items, ensure_ascii=False, sort_keys=True),
                             _stamp(self.clock()), run_id, self.tenant))
