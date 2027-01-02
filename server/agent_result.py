"""AgentResult v1: the single typed contract between the runtime and the UI.

The workspace never parses prose from a run. Everything it shows comes from
this object, and an invalid object is rejected as a whole instead of being
rendered partially.
"""

import re

from mission import (AVAILABILITY_LEVELS, AVAILABILITY_VERSION, CURRENT_SERVICE_VALUES, EVIDENCE_STATES,
                      EXPLORATION_ONLY_LEVEL)

AGENT_RESULT_VERSION = 1
VERDICTS = ("eligible", "needs_verification", "ineligible")
CHECK_STATUSES = ("satisfied", "violated", "unknown")
CLAIM_VERDICTS = ("user_confirmed", "source_verified", "historical", "inferred",
                  "unsupported", "stale", "conflicted", "unknown")
SEMANTICS = ("observed", "scheduled", "announced", "inferred", "unknown")
ACTION_KINDS = ("select", "exclude", "research", "edit")
EXECUTION_STATES = ("queued", "running", "ready", "selected", "reviewed", "failed",
                    "cancelled", "no_covered_path", "budget_exhausted")


class AgentResultError(ValueError):
    def __init__(self, errors):
        self.errors = list(errors)
        super().__init__("invalid AgentResult: " + "; ".join(self.errors))


def _is_object(value):
    return isinstance(value, dict)


def _text(errors, value, field, where):
    if not isinstance(value.get(field), str) or not value.get(field):
        errors.append("%s.%s must be a non-empty string" % (where, field))


def _list(errors, value, field, where):
    item = value.get(field)
    if not isinstance(item, list):
        errors.append("%s.%s must be an array" % (where, field))
        return []
    return item


def _finite(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _validate_explanation(errors, explanation, candidate, where):
    """Check the optional blocker explanation of one candidate (#230).

    A proposal is three fields together: blocker.adjustment, proposedBrief
    and changed. They are all present or all absent. A conflict states both
    of its values, each a number or null.
    """
    at = where + ".explanation"
    if not _is_object(explanation):
        errors.append(at + " must be an object")
        return

    def strings(item, fields, label):
        for field in fields:
            _text(errors, item, field, label)

    verdict = explanation.get("verdict")
    if verdict not in VERDICTS:
        errors.append(at + ".verdict is invalid")
    if explanation.get("candidateCode") != candidate.get("code"):
        errors.append(at + ".candidateCode must equal the candidate code")
    reported = candidate.get("verdict")
    reported = reported.get("verdict") if _is_object(reported) else None
    if verdict in VERDICTS and reported in VERDICTS and verdict != reported:
        errors.append(at + ".verdict must equal the candidate verdict")
    blocker = explanation.get("blocker")
    verification = explanation.get("verification")
    proposed_brief = explanation.get("proposedBrief")
    changed = explanation.get("changed")
    conflict = explanation.get("conflict")
    adjustment = None
    if blocker is not None:
        label = at + ".blocker"
        if not _is_object(blocker):
            errors.append(label + " must be an object or null")
        else:
            strings(blocker, ("constraintId", "kind", "op", "provenance", "reason"), label)
            if blocker.get("status") not in CHECK_STATUSES:
                errors.append(label + ".status is invalid")
            if not isinstance(blocker.get("hard"), bool):
                errors.append(label + ".hard must be a boolean")
            value = blocker.get("value")
            if not (_finite(value) or (isinstance(value, str) and value) or isinstance(value, list)):
                errors.append(label + ".value must be a number, a non-empty string or an array")
            adjustment = blocker.get("adjustment")
            if adjustment is not None:
                spot = label + ".adjustment"
                if not _is_object(adjustment):
                    errors.append(spot + " must be an object or null")
                else:
                    strings(adjustment, ("field", "unit"), spot)
                    if not _finite(adjustment.get("from")) or adjustment["from"] < 0:
                        errors.append(spot + ".from must be a non-negative number")
                    target = adjustment.get("to")
                    if not isinstance(target, int) or isinstance(target, bool) or target < 1 \
                            or not _finite(adjustment.get("from")) or target <= adjustment["from"]:
                        errors.append(spot + ".to must be an integer above from")
                    if adjustment.get("boundary") != "inclusive":
                        errors.append(spot + ".boundary must be inclusive")
    if verification is not None:
        label = at + ".verification"
        if not _is_object(verification):
            errors.append(label + " must be an object or null")
        else:
            strings(verification, ("constraintId", "kind", "reason"), label)
    if ((blocker is not None and verification is not None)
            or (verdict == "ineligible") != (blocker is not None)
            or (verdict == "needs_verification") != (verification is not None)):
        errors.append(at + " must name one blocker for an ineligible candidate, or one missing proof for a "
                            "candidate that needs verification, and nothing for an eligible one")
    remaining = explanation.get("remainingBlockers")
    if not isinstance(remaining, list):
        errors.append(at + ".remainingBlockers must be an array")
        remaining = []
    for index, item in enumerate(remaining):
        label = at + ".remainingBlockers[%d]" % index
        if not _is_object(item):
            errors.append(label + " must be an object")
            continue
        strings(item, ("constraintId", "kind"), label)
        if item.get("status") not in CHECK_STATUSES:
            errors.append(label + ".status is invalid")
    count = explanation.get("remainingCount")
    if not isinstance(count, int) or isinstance(count, bool) or count != len(remaining):
        errors.append(at + ".remainingCount must equal the number of remaining blockers")
    if proposed_brief is not None:
        label = at + ".proposedBrief"
        if not _is_object(proposed_brief):
            errors.append(label + " must be an object or null")
        else:
            _text(errors, proposed_brief, "title", label)
            origins = proposed_brief.get("origins")
            if not isinstance(origins, list):
                errors.append(label + ".origins must be an array")
            else:
                for index, origin in enumerate(origins):
                    if not isinstance(origin, str) or not origin:
                        errors.append(label + ".origins[%d] must be a non-empty string" % index)
            if not _finite(proposed_brief.get("maxKm")) or proposed_brief["maxKm"] <= 0:
                errors.append(label + ".maxKm must be a positive number")
    if changed is not None:
        label = at + ".changed"
        if not _is_object(changed):
            errors.append(label + " must be an object or null")
        else:
            strings(changed, ("field", "constraintId"), label)
    if conflict is not None:
        label = at + ".conflict"
        if not _is_object(conflict):
            errors.append(label + " must be an object or null")
        else:
            strings(conflict, ("field",), label)
            # Both values are stated, each as a number or null. An absent key is
            # not a stated value; the browser validator (src/agent-result.mjs)
            # rejects it the same way.
            for field in ("briefValue", "missionValue"):
                if field not in conflict or (conflict[field] is not None and not _finite(conflict[field])):
                    errors.append("%s.%s must be a number or null" % (label, field))
    proposed = proposed_brief is not None or changed is not None or adjustment is not None
    if proposed and (proposed_brief is None or changed is None or adjustment is None or conflict is not None):
        errors.append(at + " must carry adjustment, proposedBrief and changed together, and no conflict")
    elif proposed and _is_object(blocker) and _is_object(changed):
        if changed.get("constraintId") != blocker.get("constraintId"):
            errors.append(at + ".changed.constraintId must equal the blocker constraint")
        if _is_object(proposed_brief) and _is_object(adjustment) \
                and proposed_brief.get("maxKm") != adjustment.get("to"):
            errors.append(at + ".proposedBrief.maxKm must equal the adjustment target")


def validate_agent_result(value):
    errors = []
    if not _is_object(value):
        raise AgentResultError(["result must be an object"])
    if value.get("schemaVersion") != AGENT_RESULT_VERSION:
        errors.append("schemaVersion must be %d" % AGENT_RESULT_VERSION)
    for field in ("missionId", "runId", "summary"):
        _text(errors, value, field, "result")
    if not isinstance(value.get("missionRevision"), int) or isinstance(value.get("missionRevision"), bool) \
            or value["missionRevision"] < 1:
        errors.append("missionRevision must be a positive integer")

    brief = value.get("brief")
    if not _is_object(brief):
        errors.append("brief must be an object")
    else:
        _text(errors, brief, "title", "brief")
        for index, origin in enumerate(_list(errors, brief, "origins", "brief")):
            if not isinstance(origin, str) or not origin:
                errors.append("brief.origins[%d] must be a non-empty string" % index)
        if not _finite(brief.get("maxKm")) or brief["maxKm"] <= 0:
            errors.append("brief.maxKm must be a positive number")

    for index, candidate in enumerate(_list(errors, value, "candidates", "result")):
        where = "candidates[%d]" % index
        if not _is_object(candidate):
            errors.append(where + " must be an object")
            continue
        for field in ("code", "name", "origin"):
            _text(errors, candidate, field, where)
        if not _finite(candidate.get("km")) or candidate["km"] < 0:
            errors.append(where + ".km must be a non-negative number")
        verdict = candidate.get("verdict")
        if not _is_object(verdict) or verdict.get("verdict") not in VERDICTS:
            errors.append(where + ".verdict.verdict is invalid")
        elif not isinstance(verdict.get("reasons"), list):
            errors.append(where + ".verdict.reasons must be an array")
        if not isinstance(candidate.get("selectable"), bool):
            errors.append(where + ".selectable must be a boolean")
        elif _is_object(verdict) and verdict.get("verdict") in VERDICTS \
                and candidate["selectable"] != (verdict["verdict"] == "eligible"):
            errors.append(where + ".selectable must be true exactly when the verdict is eligible")
        for i, check in enumerate(_list(errors, candidate, "constraints", where)):
            at = where + ".constraints[%d]" % i
            if not _is_object(check):
                errors.append(at + " must be an object")
                continue
            for field in ("id", "kind"):
                _text(errors, check, field, at)
            if check.get("status") not in CHECK_STATUSES:
                errors.append(at + ".status is invalid")
            if not isinstance(check.get("hard"), bool):
                errors.append(at + ".hard must be a boolean")
        badge = candidate.get("evidenceBadge")
        if not _is_object(badge) or not isinstance(badge.get("status"), str) \
                or not isinstance(badge.get("label"), str):
            errors.append(where + ".evidenceBadge must carry status and label strings")
        # The explanation is present or absent, never null: the browser
        # validator (src/agent-result.mjs) skips only an undefined value.
        if "explanation" in candidate:
            _validate_explanation(errors, candidate["explanation"], candidate, where)
        availability = candidate.get("availability")
        if availability is not None:
            at = where + ".availability"
            if not _is_object(availability):
                errors.append(at + " must be an object")
            # A version this build does not understand is skipped, never rejected.
            elif availability.get("version") != AVAILABILITY_VERSION:
                availability = None
            else:
                if availability.get("level") not in AVAILABILITY_LEVELS:
                    errors.append(at + ".level is invalid")
                if availability.get("evidence") not in EVIDENCE_STATES:
                    errors.append(at + ".evidence is invalid")
                if not isinstance(availability.get("explorationOnly"), bool) or \
                        availability["explorationOnly"] != (availability.get("level") == EXPLORATION_ONLY_LEVEL):
                    errors.append(at + ".explorationOnly must be true exactly when the level is the exploration-only level")
                if not isinstance(availability.get("reasons"), list) or \
                        not all(isinstance(item, str) for item in availability["reasons"]):
                    errors.append(at + ".reasons must be an array of strings")
                service = availability.get("currentService")
                if service not in CURRENT_SERVICE_VALUES or \
                        (service == "scheduled") != (availability.get("evidence") == "scheduled"):
                    errors.append(at + ".currentService is scheduled exactly when the evidence is a valid schedule")
        for i, claim in enumerate(_list(errors, candidate, "claims", where)):
            if not _is_object(claim) or not isinstance(claim.get("id"), str) or not claim.get("id"):
                errors.append(where + ".claims[%d] must carry an id" % i)

    for index, claim in enumerate(_list(errors, value, "claims", "result")):
        where = "claims[%d]" % index
        if not _is_object(claim):
            errors.append(where + " must be an object")
            continue
        _text(errors, claim, "id", where)
        if claim.get("verdict") not in CLAIM_VERDICTS:
            errors.append(where + ".verdict is invalid")
        subject = claim.get("subject")
        if not _is_object(subject) or not isinstance(subject.get("kind"), str) \
                or not isinstance(subject.get("id"), str):
            errors.append(where + ".subject must carry kind and id")
        _text(errors, claim, "predicate", where)
        if not _is_object(claim.get("verification")) or not isinstance(claim["verification"].get("status"), str):
            errors.append(where + ".verification must carry a status")

    for index, check in enumerate(_list(errors, value, "constraintChecks", "result")):
        where = "constraintChecks[%d]" % index
        if not _is_object(check):
            errors.append(where + " must be an object")
            continue
        for field in ("candidateCode", "kind"):
            _text(errors, check, field, where)
        if check.get("status") not in CHECK_STATUSES:
            errors.append(where + ".status is invalid")

    for index, layer in enumerate(_list(errors, value, "mapLayers", "result")):
        where = "mapLayers[%d]" % index
        if not _is_object(layer):
            errors.append(where + " must be an object")
            continue
        for field in ("id", "label"):
            _text(errors, layer, field, where)
        if layer.get("semantics") not in SEMANTICS:
            errors.append(where + ".semantics is invalid")
        for i, point in enumerate(_list(errors, layer, "points", where)):
            at = where + ".points[%d]" % i
            if not _is_object(point):
                errors.append(at + " must be an object")
                continue
            for field in ("id", "label"):
                _text(errors, point, field, at)
            if not _finite(point.get("lat")) or not _finite(point.get("lon")):
                errors.append(at + " must carry finite coordinates")
            if point.get("semantics") not in SEMANTICS:
                errors.append(at + ".semantics is invalid")

    for index, action in enumerate(_list(errors, value, "suggestedActions", "result")):
        where = "suggestedActions[%d]" % index
        if not _is_object(action):
            errors.append(where + " must be an object")
            continue
        for field in ("id", "label"):
            _text(errors, action, field, where)
        if action.get("kind") not in ACTION_KINDS:
            errors.append(where + ".kind is invalid")

    for index, question in enumerate(_list(errors, value, "unresolvedQuestions", "result")):
        where = "unresolvedQuestions[%d]" % index
        if not _is_object(question):
            errors.append(where + " must be an object")
            continue
        for field in ("id", "question"):
            _text(errors, question, field, where)

    status = value.get("executionStatus")
    if not _is_object(status):
        errors.append("executionStatus must be an object")
    else:
        if status.get("state") not in EXECUTION_STATES:
            errors.append("executionStatus.state is invalid")
        _text(errors, status, "planStatus", "executionStatus")
        if not isinstance(status.get("toolCalls"), int) or isinstance(status.get("toolCalls"), bool) \
                or status["toolCalls"] < 0:
            errors.append("executionStatus.toolCalls must be a non-negative integer")
        for index, capability in enumerate(_list(errors, status, "coverage", "executionStatus")):
            if not isinstance(capability, str):
                errors.append("executionStatus.coverage[%d] must be a string" % index)
        for index, tool in enumerate(_list(errors, status, "toolResults", "executionStatus")):
            where = "executionStatus.toolResults[%d]" % index
            if not _is_object(tool):
                errors.append(where + " must be an object")
                continue
            for field in ("tool", "outcome"):
                _text(errors, tool, field, where)
        plan = status.get("plan")
        if not _is_object(plan):
            errors.append("executionStatus.plan must be an object")
        else:
            _text(errors, plan, "status", "executionStatus.plan")
            for index, step in enumerate(_list(errors, plan, "steps", "executionStatus.plan")):
                where = "executionStatus.plan.steps[%d]" % index
                if not _is_object(step):
                    errors.append(where + " must be an object")
                    continue
                for field in ("tool", "reason"):
                    _text(errors, step, field, where)
            for index, reason in enumerate(_list(errors, plan, "reasons", "executionStatus.plan")):
                if not isinstance(reason, str):
                    errors.append("executionStatus.plan.reasons[%d] must be a string" % index)

    observations = value.get("observations")
    if not _is_object(observations):
        errors.append("observations must be an object")
    else:
        if not isinstance(observations.get("available"), bool):
            errors.append("observations.available must be a boolean")
        for field in ("datasetId", "scope"):
            _text(errors, observations, field, "observations")
        if observations.get("semantics") not in SEMANTICS:
            errors.append("observations.semantics is invalid")
        if not isinstance(observations.get("originsObserved"), bool):
            errors.append("observations.originsObserved must be a boolean")
        for index, month in enumerate(_list(errors, observations, "months", "observations")):
            if not isinstance(month, str) or not re.match(r"^\d{4}-\d{2}$", month):
                errors.append("observations.months[%d] must be YYYY-MM" % index)
        if observations.get("eligibility") is not None and not _is_object(observations.get("eligibility")):
            errors.append("observations.eligibility must be an object or null")
        adaptive = observations.get("adaptive")
        if adaptive is not None:
            if not _is_object(adaptive):
                errors.append("observations.adaptive must be an object or null")
            else:
                for field in ("enabled", "widened"):
                    if not isinstance(adaptive.get(field), bool):
                        errors.append("observations.adaptive.%s must be a boolean" % field)
                _text(errors, adaptive, "stop", "observations.adaptive")
                for index, attempt in enumerate(_list(errors, adaptive, "attempts", "observations.adaptive")):
                    if not _is_object(attempt) or not isinstance(attempt.get("months"), int):
                        errors.append("observations.adaptive.attempts[%d].months must be an integer" % index)
        for index, route in enumerate(_list(errors, observations, "routes", "observations")):
            where = "observations.routes[%d]" % index
            if not _is_object(route):
                errors.append(where + " must be an object")
                continue
            for field in ("carrier", "origin", "destination"):
                _text(errors, route, field, where)

    if errors:
        raise AgentResultError(errors)
    return value


def _claim_id(prefix, code, predicate):
    slug = re.sub(r"[^a-z0-9]+", "-", str(code).lower()).strip("-") or "candidate"
    return "%s:%s:%s" % (prefix, slug, predicate)


def _badge(candidate):
    observed = candidate.get("observed") or {}
    if observed.get("targetSegments"):
        return {"status": "target_observed", "label": "目标机型/航司历史观测"}
    if observed.get("segments"):
        return {"status": "route_observed", "label": "航段历史观测"}
    return {"status": "not_covered", "label": "未覆盖"}


def build_agent_result(mission, run_id, state, brief, candidates, claims, plan, coverage,
                       steps, airports, unresolved_entities=None, unknown=None, observations=None):
    """Build and validate the object the workspace is allowed to render."""
    unknown = list(unknown or [])
    raw = observations or {}
    observations = {
        "available": bool(raw.get("available")),
        "datasetId": raw.get("datasetId") or (raw.get("dataset") or {}).get("id") or "none",
        "semantics": raw.get("semantics") or (raw.get("dataset") or {}).get("semantics") or "unknown",
        "scope": raw.get("scope") or (raw.get("dataset") or {}).get("scope") or "no observation scope loaded",
        "months": list(raw.get("months") or []),
        "originsObserved": bool(raw.get("originsObserved")),
        "eligibility": raw.get("eligibility"),
        "adaptive": raw.get("adaptive"),
        "routes": list(raw.get("routes") or []),
    }
    constraint_checks = []
    for candidate in candidates:
        candidate.setdefault("claims", [])
        candidate["selectable"] = (candidate.get("verdict") or {}).get("verdict") == "eligible"
        candidate["evidenceBadge"] = _badge(candidate)
        for check in candidate.get("constraints") or []:
            constraint_checks.append(dict(check, candidateCode=candidate["code"]))
    points = []
    for candidate in candidates:
        airport = airports.get(candidate["code"])
        if not airport:
            continue
        points.append({"id": candidate["code"], "label": candidate["name"],
                       "lat": airport[2], "lon": airport[3], "semantics": "inferred",
                       "verdict": (candidate.get("verdict") or {}).get("verdict", "unknown")})
    map_layers = [{
        "id": "research-candidates",
        "label": "研究候选",
        "kind": "point",
        "semantics": "inferred",
        "points": points,
        "emptyReason": "当前条件下没有候选" if not points else None,
    }]
    suggested = []
    for candidate in candidates[:6]:
        verdict = (candidate.get("verdict") or {}).get("verdict")
        if verdict == "eligible":
            suggested.append({"id": "select:" + candidate["code"], "kind": "select",
                              "candidateId": candidate["code"],
                              "label": "选定 " + candidate["code"]})
        elif verdict == "needs_verification":
            suggested.append({"id": "research:" + candidate["code"], "kind": "research",
                              "candidateId": candidate["code"],
                              "label": "核实 " + candidate["code"] + " 的机型与航司证据"})
    suggested.append({"id": "edit:brief", "kind": "edit", "label": "调整研究条件"})
    questions = []
    for index, entity in enumerate(unresolved_entities or []):
        questions.append({"id": "entity:%d" % index, "entityId": entity,
                          "question": "无法解析实体“%s”；请补充机场、航司或机型代码" % entity})
    for index, text in enumerate(unknown):
        questions.append({"id": "unknown:%d" % index, "question": text})
    for index, reason in enumerate(plan.get("reasons") or []):
        questions.append({"id": "plan:%d" % index, "question": "研究计划未覆盖：" + str(reason)})
    covered = sorted({capability for region in (coverage or {}).get("regions", [])
                      for capability, cell in (region.get("cells") or {}).items()
                      if cell.get("status") == "covered"})
    result = {
        "schemaVersion": AGENT_RESULT_VERSION,
        "missionId": mission["missionId"],
        "missionRevision": mission["revision"],
        "runId": run_id,
        "brief": brief,
        "candidates": candidates,
        "claims": claims,
        "constraintChecks": constraint_checks,
        "mapLayers": map_layers,
        "suggestedActions": suggested,
        "unresolvedQuestions": questions,
        "observations": observations,
        "executionStatus": {
            "state": state,
            "planStatus": plan.get("status", "unknown"),
            "toolCalls": len(steps),
            "coverage": covered,
            "plan": {"status": plan.get("status", "unknown"),
                     "steps": [{"tool": step.get("tool", ""), "reason": step.get("reason", "")}
                               for step in plan.get("steps") or []],
                     "reasons": list(plan.get("reasons") or [])},
            "toolResults": [{"tool": step.get("tool", ""), "outcome": step.get("outcome", "")}
                            for step in steps],
        },
        "summary": "已评估 %d 个候选；%d 个合格，%d 个待核实。历史观测不等于当前班表。" % (
            len(candidates),
            sum(1 for candidate in candidates if (candidate.get("verdict") or {}).get("verdict") == "eligible"),
            sum(1 for candidate in candidates if (candidate.get("verdict") or {}).get("verdict") == "needs_verification")),
    }
    return validate_agent_result(result)
