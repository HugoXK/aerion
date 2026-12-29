"""Optional local inference adapter: a loopback model may propose steps, never run them.

Author: HugoXK. Python standard library only.

The agent's worker is deterministic. With an adapter in use, a model on the
user's own machine may propose an ordered list of steps chosen from the
read-only tools the registry already allows. The proposal is only a proposal:
it is checked against the tool catalog here and executed through the same
``ToolRegistry`` as the deterministic path, so the model never widens its own
permissions, never receives the captured ledger and never calls a tool itself.
Any failure (no model, unreachable endpoint, malformed or unknown step) makes
the caller fall back to the deterministic worker; the caller records the reason
and the bounded model output in the event history.

The endpoint is the one ``LocalModel`` already reads from the environment
(``AERION_LOCAL_MODEL_URL``, ``AERION_LOCAL_MODEL_NAME``,
``AERION_LOCAL_MODEL_TIMEOUT``): loopback only, no redirects, no proxies. The
adapter is in use only when ``AERION_AGENT_ADAPTER`` is set to ``1``; any other
value, or no value, keeps the agent deterministic.
"""
import json
import os
import time

from local_model import LocalModel, LocalModelError
from research_runtime import READ

ENABLE_VARIABLE = "AERION_AGENT_ADAPTER"
DEFAULT_MAX_STEPS = 12
MAX_BRIEF_CHARS = 2000
MAX_OUTPUT_CHARS = 4000
MAX_REASON_CHARS = 200
TOKEN_BUDGET = 600

SYSTEM_PROMPT = (
    "You plan steps for an aviation research assistant. Return ONLY a JSON object "
    "of the form {\"steps\": [{\"tool\": <tool name>, \"reason\": <one short "
    "sentence>}]}. Use tool names only from the list you are given, each name at "
    "most once. Order the steps so that each step has what it needs. Never invent "
    "a tool, an airport, an airline, an aircraft, a schedule, a price or a claim. "
    "Output no prose and no markdown."
)

TRANSPORT_CODES = frozenset(("timeout", "unreachable", "http", "unauthorized", "too_large",
                             "invalid_response", "redirect"))


def _clip(text):
    return str(text)[:MAX_OUTPUT_CHARS]


class AdapterError(Exception):
    """The adapter produced no usable plan. ``code`` says why; ``output`` is the bounded raw output."""

    def __init__(self, code, message, output=""):
        super().__init__(message)
        self.code = code
        self.output = _clip(output or "")

    @property
    def retryable(self):
        return self.code in ("timeout", "unreachable")


class InferenceAdapter:
    """Turns one local model call into a validated list of read-only steps."""

    def __init__(self, model, enabled=False, max_steps=DEFAULT_MAX_STEPS, clock=time.monotonic):
        self.model = model
        self.enabled = bool(enabled)
        self.max_steps = max(1, min(int(max_steps), 50))
        self.clock = clock

    @classmethod
    def from_env(cls, env=None, model=None, clock=time.monotonic):
        """Read the switch and, unless one is given, the shared local model from the environment."""
        source = os.environ if env is None else env
        return cls(model if model is not None else LocalModel.from_env(source),
                   enabled=str(source.get(ENABLE_VARIABLE, "")).strip() == "1", clock=clock)

    @property
    def reason(self):
        """Why the adapter is not in use, or ``None`` when it is."""
        if not self.enabled:
            return "adapter_disabled"
        if self.model.config_error:
            return "model_config_error"
        if not self.model.enabled:
            return "model_not_configured"
        return None

    def status(self):
        """Operator-facing state. It names the endpoint host but carries no secret."""
        active = self.reason is None
        return {"enabled": active, "reason": self.reason,
                "detail": self.model.config_error if self.enabled else None,
                "model": self.model.model_name if active else None,
                "endpoint": self.model.netloc if active else None,
                "maxSteps": self.max_steps}

    def data_sent(self, brief, catalog):
        """Exactly what a call sends: the request text and the names and labels of read-only tools."""
        text = str(brief or "")
        offered = self._offered(catalog)
        return {"request": text,
                "tools": [{"tool": name, "does": label} for name, label in offered.items()]}

    def propose(self, brief, catalog):
        """Ask the local model for a plan and return ``{steps, output, ...}`` or raise ``AdapterError``."""
        reason = self.reason
        if reason:
            raise AdapterError(reason, "The inference adapter is not in use (%s)" % reason)
        brief_text = str(brief or "")
        if len(brief_text) > MAX_BRIEF_CHARS:
            raise AdapterError("brief_too_large",
                               "The request text exceeds %d characters" % MAX_BRIEF_CHARS)
        sent = self.data_sent(brief_text, catalog)
        content = json.dumps(sent, ensure_ascii=False)
        started = self.clock()
        try:
            draft = self.model.complete(SYSTEM_PROMPT, content, TOKEN_BUDGET)
        except LocalModelError as error:
            code = error.code if error.code in TRANSPORT_CODES else "model_error"
            raise AdapterError(code, str(error)) from error
        duration = max(0, int((self.clock() - started) * 1000))
        steps = self._validate(draft, catalog)
        return {"steps": steps, "output": _clip(json.dumps(draft, ensure_ascii=False, default=str)),
                "model": self.model.model_name, "endpoint": self.model.netloc,
                "durationMs": duration, "briefChars": len(brief_text), "toolCount": len(sent["tools"])}

    def _offered(self, catalog):
        offered = {}
        for name in sorted((catalog or {})):
            spec = catalog[name] or {}
            if spec.get("kind", READ) == READ:
                offered[name] = str(spec.get("label") or name)
        return offered

    def _validate(self, draft, catalog):
        """Accept only known, read-only, distinct tools, at most ``max_steps`` of them."""
        raw = _clip(json.dumps(draft, ensure_ascii=False, default=str))

        def refuse(code, message):
            raise AdapterError(code, message, raw)

        if not isinstance(draft, dict) or not isinstance(draft.get("steps"), list):
            refuse("invalid_response", "The model output is not an object with a steps list")
        steps = draft["steps"]
        if not steps:
            refuse("empty_plan", "The model proposed no steps")
        if len(steps) > self.max_steps:
            refuse("too_many_steps", "The model proposed %d steps; the limit is %d" % (len(steps), self.max_steps))
        offered = self._offered(catalog)
        plan, seen = [], set()
        for item in steps:
            tool = item.get("tool") if isinstance(item, dict) else None
            if not isinstance(tool, str) or tool not in (catalog or {}):
                refuse("unknown_tool", "The model proposed a tool that is not in the allow-list")
            if tool not in offered:
                refuse("non_read_tool", "The model proposed a tool that is not read-only")
            if tool in seen:
                refuse("duplicate_tool", "The model proposed %s more than once" % tool)
            seen.add(tool)
            plan.append({"tool": tool, "reason": str(item.get("reason") or "")[:MAX_REASON_CHARS]})
        return plan
