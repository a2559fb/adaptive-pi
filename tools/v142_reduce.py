"""v1.4.2/v1.4.3.1 passive event reducer.

Consumes an allow-listed local event stream and derives task opportunity
views. No provider calls, no checks, no workspace copies, no raw content output.
The observer is default-off; this module only validates and reduces events.
"""
from __future__ import annotations

import copy
import hashlib
import json
from pathlib import Path
from typing import Any

REDUCER_VERSION = "v1431-reducer-1"
SUPPORTED_EVENT_SCHEMAS = {
    "adaptive-pi-v1.4.2-events-1",
    "adaptive-pi-v1.4.3.1-events-1",
}
ASTRA = "openai-codex/gpt-6.3-astra"
FLASH = "USTC/deepseek-flash"
ALLOWED_EVENT_KEYS = {
    "schemaVersion", "runId", "taskId", "branchId", "seq", "clockDomain", "monotonicMs",
    "eventKind", "sourceRef", "completeness", "requestId", "attemptId", "inferenceSpanId",
    "provider", "model", "effort", "controlVersion", "parentAttemptId", "usage",
    "usageSource", "missingReason", "status", "toolCallId", "batchId", "tool", "executed",
    "writes", "reads", "requestId", "material", "path", "beforeDigest", "afterDigest",
    "untracked", "checkId", "criterion", "declaredRequired", "checkerDigest",
    "artifactDigest", "outcome", "executed", "complete", "restoreKnown", "canFork",
    "budgetTailKnown", "controlStable", "pendingWrites", "childrenActive", "reserved",
    "sessionId", "project", "family", "risk", "declaredChecks", "deadlineMs",
    "child", "reason", "gapReason", "session", "authorized", "target", "clockOffsetKnown",
    "source", "parentTaskId", "failureKind", "failureClass", "feedbackAvailable",
    "environmentComplete", "dependencyScopeComplete", "artifactMutatedDuringCheck",
    "firstFailureObserved", "cfCandidate", "cfRecoverable", "baselineFailed",
    "attempted", "accepted", "written", "dropped", "closeProof", "closed",
    "materialUnknown",
}


def _canonical(value: Any) -> str:
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"))


def canonical_sha256(value: Any) -> str:
    return hashlib.sha256(_canonical(value).encode("utf-8")).hexdigest()


def _safe_event(raw: dict[str, Any]) -> dict[str, Any]:
    # Explicit allowlist; content/prompt/tool-body/secret keys are never carried.
    event = {key: raw[key] for key in ALLOWED_EVENT_KEYS if key in raw}
    if isinstance(event.get("usage"), dict):
        usage = event["usage"]
        event["usage"] = {k: usage[k] for k in (
            "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens",
            "reasoningTokens", "totalTokens", "costUsd") if k in usage}
    return event


def load_events(path: Path) -> tuple[list[dict[str, Any]], list[str]]:
    events: list[dict[str, Any]] = []
    errors: list[str] = []
    for index, line in enumerate(path.read_text(encoding="utf-8", errors="replace").splitlines(), 1):
        if not line.strip():
            continue
        try:
            value = json.loads(line)
            if not isinstance(value, dict):
                raise ValueError("event is not object")
            events.append(_safe_event(value))
        except ValueError as error:
            errors.append(f"line_{index}:{error}")
    return events, errors


def _valid_usage(usage: Any) -> tuple[bool, dict[str, int] | None]:
    if not isinstance(usage, dict):
        return False, None
    keys = ("inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens")
    if usage.get("inputTokens") is None or usage.get("outputTokens") is None:
        return False, None
    values = {}
    for key in keys:
        value = usage.get(key, 0)
        if not isinstance(value, (int, float)) or isinstance(value, bool) or value < 0:
            return False, None
        values[key] = int(value)
    total = usage.get("totalTokens")
    if total is not None:
        if not isinstance(total, (int, float)) or isinstance(total, bool) or total < 0:
            return False, None
        if int(total) != values["inputTokens"] + values["outputTokens"] + values["cacheReadTokens"] + values["cacheWriteTokens"]:
            return False, None
    values["noncached"] = values["inputTokens"] + values["outputTokens"] + values["cacheWriteTokens"]
    return True, values


def _new_task(event: dict[str, Any]) -> dict[str, Any]:
    initial_model = event.get("model")
    initial_effort = event.get("effort")
    declared = event.get("declaredChecks")
    if not isinstance(declared, list):
        declared = []
    clean_declared = sorted({str(x) for x in declared if isinstance(x, str) and x})
    return {
        "id": str(event.get("taskId")), "sessionId": event.get("sessionId"),
        "runId": str(event.get("runId") or "unknown"),
        "parentTaskId": event.get("parentTaskId"),
        "source": event.get("source") if event.get("source") in {
            "archive", "mock", "replay", "prospective", "field_observation"
        } else "unknown",
        "primary_queue": bool(initial_model == ASTRA and initial_effort == "low"),
        "actual_resources": set(x for x in [initial_model] if x),
        "project": event.get("project") or "unknown",
        "family": event.get("family") or "unknown", "risk": event.get("risk") or "unknown",
        "initial_config": {"model": event.get("model"), "effort": event.get("effort")},
        "declared_checks": clean_declared,
        "deadline_ms": event.get("deadlineMs"), "open_ms": event.get("monotonicMs"),
        "terminal_ms": None, "terminal_seq": None, "outcome": "open",
        "protocol_deviations": [],
        "clock_domains": set(), "attempts": {}, "dispatch_order": [], "current_dispatch": None,
        "open_tools": set(), "open_batches": set(), "active_children": 0,
        "control_version": event.get("controlVersion", 1), "control_stable": True,
        "reserved": 0, "pending_writes": 0,
        "files": {}, "baseline_files": {}, "material": False,
        "first_material_request": None, "first_material_seq": None,
        "last_material_seq": None, "material_actions": [],
        "seen_version_keys": set(),
        "checks": {}, "undeclared_checks": {},
        "first_check_seq": None, "first_check_outcome": None,
        "first_check_snapshot": None, "first_check_boundary_seq": None,
        "check_completed_seq": None, "suite_green_seq": None,
        "suite_invalidated_seq": None, "current_green": False,
        "first_green_seq": None, "green_invalidated_seq": None,
        "green_invalidated_reason": None,
        "green_invalidations": [],
        "boundaries": [], "inferred_boundaries": [], "explicit_quiet_seen": False,
        "events": [], "seen_seqs": set(), "gaps": [], "incidents": [],
        "authorized": event.get("authorized", True),
        "untracked": False,
        "first_failure_observed": event.get("firstFailureObserved"),
        "cf_candidate": event.get("cfCandidate"),
        "cf_recoverable": event.get("cfRecoverable"),
    }


def _record_gap(task: dict[str, Any], gap: str) -> None:
    if gap and gap not in task["gaps"]:
        task["gaps"].append(gap)


def _event_seq(event: dict[str, Any]) -> int:
    value = event.get("seq")
    return value if isinstance(value, int) and not isinstance(value, bool) else 0


def _effective_material(event: dict[str, Any]) -> bool:
    before = event.get("beforeDigest")
    after = event.get("afterDigest")
    flag = event.get("material")
    if flag is False:
        return False
    if isinstance(before, str) and isinstance(after, str):
        return before != after
    if flag is True:
        return True
    if event.get("path") and after is not None and before is None:
        return True
    return False


def _recompute_green(task: dict[str, Any]) -> bool:
    required = task["declared_checks"]
    if not required:
        task["current_green"] = False
        return False
    artifacts: set[Any] = set()
    ok = True
    for criterion in required:
        rec = task["checks"].get(criterion)
        if not rec:
            ok = False
            break
        if (rec.get("outcome") != "pass" or rec.get("executed") is not True
                or rec.get("complete") is not True or rec.get("valid") is not True
                or not rec.get("artifactDigest") or not rec.get("checkerDigest")):
            ok = False
            break
        seq = rec.get("seq")
        last_material = task.get("last_material_seq")
        if not isinstance(seq, int) or (isinstance(last_material, int) and seq <= last_material):
            ok = False
            break
        artifacts.add(rec.get("artifactDigest"))
    if ok and len(artifacts) != 1:
        ok = False
    task["current_green"] = ok
    if ok:
        if task["first_green_seq"] is None:
            task["first_green_seq"] = _event_seq(next(
                (e for e in reversed(task["events"]) if e.get("eventKind") == "check"), {}))
    return ok


def _apply_version_update(task: dict[str, Any], event: dict[str, Any]) -> bool:
    path = event.get("path")
    before = event.get("beforeDigest")
    after = event.get("afterDigest")
    tool_call = event.get("toolCallId")
    key = (tool_call, path, before, after, event.get("eventKind"))
    if tool_call and key in task["seen_version_keys"]:
        return False
    if tool_call:
        task["seen_version_keys"].add(key)
    differs = _effective_material(event)
    if not differs:
        # Identical content write-back is not a substantive version change.
        if path and isinstance(after, str):
            task["files"][str(path)] = after
        return False
    seq = _event_seq(event)
    if path:
        task["files"][str(path)] = after
    task["material"] = True
    if task["first_material_seq"] is None or seq < task["first_material_seq"]:
        task["first_material_seq"] = seq
        task["first_material_request"] = event.get("requestId")
    if task["last_material_seq"] is None or seq > task["last_material_seq"]:
        task["last_material_seq"] = seq
    task["material_actions"].append({
        "seq": seq, "path": path, "beforeDigest": before, "afterDigest": after,
        "toolCallId": tool_call, "eventKind": event.get("eventKind"),
        "requestId": event.get("requestId"),
    })
    if task["first_green_seq"] is not None and seq > task["first_green_seq"]:
        if seq not in task["green_invalidations"]:
            task["green_invalidations"].append(seq)
        if task["green_invalidated_seq"] is None or seq < task["green_invalidated_seq"]:
            task["green_invalidated_seq"] = seq
            task["green_invalidated_reason"] = "material_change"
        task["suite_invalidated_seq"] = seq
    _recompute_green(task)
    if not task["current_green"] and task["first_green_seq"] is not None:
        if seq not in task["green_invalidations"]:
            task["green_invalidations"].append(seq)
        if task["green_invalidated_seq"] is None:
            task["green_invalidated_seq"] = seq
            task["green_invalidated_reason"] = "green_invalidated_after_material_change"
    return True


def _normalize_model_set(items: list[str] | set[str] | tuple[str, ...] | None, default: set[str]) -> set[str]:
    if items is None:
        return {x.lower() for x in default if isinstance(x, str) and x.strip()}
    return {x.strip().lower() for x in items if isinstance(x, str) and x.strip()}


def _usage_snapshot(
    task: dict[str, Any],
    seq: int | None = None,
    *,
    strong_resources: set[str] | None = None,
    flash_resources: set[str] | None = None,
) -> tuple[bool, dict[str, int]]:
    known = True
    totals = {"strong": 0, "flash": 0, "other": 0}
    for attempt_id in task["dispatch_order"]:
        attempt = task["attempts"][attempt_id]
        if seq is not None and (attempt.get("dispatch_seq") or 0) > seq:
            continue
        if not attempt.get("settled") or attempt.get("usage") is None:
            known = False
            continue
        totals[_resource_bucket(attempt.get("model"), strong_resources=strong_resources, flash_resources=flash_resources)] += int(attempt["usage"]["noncached"])
    return known, totals


def _resource_bucket(
    model: str | None,
    *,
    strong_resources: set[str] | None = None,
    flash_resources: set[str] | None = None,
) -> str:
    if not isinstance(model, str) or not model:
        return "other"
    low = model.lower()
    strong_set = strong_resources if strong_resources is not None else {ASTRA.lower()}
    flash_set = flash_resources if flash_resources is not None else {FLASH.lower()}
    if low in strong_set:
        return "strong"
    if low in flash_set:
        return "flash"
    return "other"


def _boundary_snapshot(task: dict[str, Any], event: dict[str, Any], reason: str,
                       *, qualified: bool) -> dict[str, Any]:
    seq = _event_seq(event)
    check_completed = task["first_check_seq"] is not None and seq >= task["first_check_seq"]
    return {
        "seq": event.get("seq"), "monotonicMs": event.get("monotonicMs"),
        "clockDomain": event.get("clockDomain"), "reason": reason,
        "runId": task.get("runId"), "taskId": task.get("id"),
        "branchId": event.get("branchId") or "root",
        "batchId": event.get("batchId"), "authorized": bool(task.get("authorized", True)),
        "qualified": qualified,
        "material": bool(task["material"]),
        "check_completed": check_completed,
        "suite_green": bool(task["current_green"]),
        "restore_known": event.get("restoreKnown"),
        "canFork": event.get("canFork"),
        "budget_tail_known": event.get("budgetTailKnown"),
        "control_stable": bool(task["control_stable"]),
        "untracked_side_effect": bool(task["untracked"]),
        "untracked": bool(task["untracked"]),
        "green_invalidated_reason": task.get("green_invalidated_reason"),
    }


def _boundary_matches_first_check(boundary: dict[str, Any], snapshot: dict[str, Any]) -> bool:
    if not boundary.get("qualified"):
        return False
    bseq = boundary.get("seq")
    cseq = snapshot.get("seq")
    if not isinstance(bseq, int) or not isinstance(cseq, int) or bseq <= cseq:
        return False
    batch = snapshot.get("batchId")
    if not batch or boundary.get("batchId") != batch:
        return False
    for key in ("runId", "taskId", "branchId"):
        if snapshot.get(key) is not None and boundary.get(key) != snapshot.get(key):
            return False
    if boundary.get("untracked_side_effect"):
        return False
    return True


def _record_boundary(task: dict[str, Any], event: dict[str, Any], reason: str,
                     *, qualified: bool) -> None:
    boundary = _boundary_snapshot(task, event, reason, qualified=qualified)
    task["boundaries"].append(boundary)
    snapshot = task.get("first_check_snapshot")
    if (snapshot is not None and task.get("first_check_boundary_seq") is None
            and _boundary_matches_first_check(boundary, snapshot)):
        task["first_check_boundary_seq"] = boundary.get("seq")


def _process_check(task: dict[str, Any], event: dict[str, Any]) -> None:
    criterion = str(event.get("criterion") or "")
    raw_outcome = str(event.get("outcome") or "").lower()
    if raw_outcome in ("pass", "passed"):
        outcome = "pass"
    elif raw_outcome in ("fail", "failed"):
        outcome = "fail"
    elif raw_outcome in ("partial",):
        outcome = "partial"
    else:
        outcome = "unknown"
    artifact = event.get("artifactDigest")
    checker = event.get("checkerDigest")
    executed = event.get("executed") is True
    complete = event.get("complete") is True
    environment_complete = event.get("environmentComplete") is not False
    dep_complete = event.get("dependencyScopeComplete") is not False
    mutated = event.get("artifactMutatedDuringCheck") is True
    valid = bool(executed and complete and environment_complete and dep_complete and not mutated
                 and artifact and checker and outcome in ("pass", "fail", "partial"))
    record = {
        "outcome": outcome, "checkerDigest": checker, "artifactDigest": artifact,
        "seq": event.get("seq"), "executed": executed, "complete": complete,
        "valid": valid, "declared": criterion in task["declared_checks"],
        "rawStatus": event.get("status"),
        "failureKind": event.get("failureKind"),
        "feedbackAvailable": event.get("feedbackAvailable"),
    }
    if criterion not in task["declared_checks"]:
        # Frozen declaration membership is authoritative; a forged
        # declaredRequired flag cannot activate C/G or shadow a declared check.
        task["undeclared_checks"][criterion] = record
        return
    seq = event.get("seq")
    if task.get("first_check_snapshot") is None:
        # Lock the first declared check moment immutably before any later
        # checks, repairs or failures can change the task's latest state.
        material_seq = task.get("first_material_seq")
        task["first_check_snapshot"] = {
            "runId": task.get("runId"), "taskId": task.get("id"),
            "branchId": event.get("branchId") or "root",
            "attemptId": event.get("attemptId") or event.get("requestId"),
            "requestId": event.get("requestId"),
            "batchId": event.get("batchId"),
            "criterion": criterion, "seq": seq,
            "first_material_seq_at_check": material_seq,
            "first_material_before_check": bool(
                isinstance(material_seq, int) and isinstance(seq, int) and material_seq < seq),
            "executed": executed, "outcome": outcome,
            "failureKind": event.get("failureKind"),
            "feedbackAvailable": event.get("feedbackAvailable"),
            "baselineFailed": event.get("baselineFailed"),
            "artifactDigest": artifact, "checkerDigest": checker,
            "complete": complete,
            "environmentComplete": event.get("environmentComplete"),
            "dependencyScopeComplete": event.get("dependencyScopeComplete"),
            "artifactMutatedDuringCheck": event.get("artifactMutatedDuringCheck"),
            "authorized": bool(task.get("authorized", True)),
            "first_material_seq_observed_later": False,
        }
    task["checks"][criterion] = record
    if executed:
        if task["first_check_seq"] is None:
            task["first_check_seq"] = seq
            task["first_check_outcome"] = outcome
        if task["check_completed_seq"] is None:
            task["check_completed_seq"] = seq
    was_green = task["current_green"]
    now_green = _recompute_green(task)
    if was_green and not now_green and task["first_green_seq"] is not None:
        if seq not in task["green_invalidations"]:
            task["green_invalidations"].append(seq)
        if task["green_invalidated_seq"] is None:
            task["green_invalidated_seq"] = seq
            task["green_invalidated_reason"] = (
                "check_failed" if outcome == "fail" else "green_invalidated")
    if now_green:
        task["suite_green_seq"] = task["first_green_seq"]
    elif task["first_green_seq"] is not None and not was_green:
        task["suite_invalidated_seq"] = seq


def _process_action_end(task: dict[str, Any], event: dict[str, Any]) -> None:
    tool_call = str(event.get("toolCallId") or "")
    task["open_tools"].discard(tool_call)
    if event.get("tool") in ("edit", "write"):
        task["pending_writes"] = max(0, task["pending_writes"] - 1)
    if event.get("child"):
        task["active_children"] = max(0, task["active_children"] - 1)
    if event.get("materialUnknown") is True:
        _record_gap(task, "artifact_digest_unknown")
        task["untracked"] = True
    if event.get("untracked") and event.get("material") is not False:
        _record_gap(task, "untracked_side_effect")
        task["untracked"] = True
    if _apply_version_update(task, event):
        pass
    # Legacy descriptive boundary: only used when no explicit quiet boundary
    # exists in the stream. Never treated as a qualified formal host boundary.
    if (not task["open_tools"] and task["current_dispatch"] is None and task["active_children"] == 0
            and task["pending_writes"] == 0):
        task["inferred_boundaries"].append(
            _boundary_snapshot(task, event, "tool_batch_settled_inferred", qualified=False))


def reduce_events(events: list[dict[str, Any]], *, cutoff_ms: int | None = None,
                  parse_gaps: list[str] | None = None,
                  allowed_projects: list[str] | None = None,
                  strong_resources: list[str] | set[str] | tuple[str, ...] | None = None,
                  flash_resources: list[str] | set[str] | tuple[str, ...] | None = None) -> tuple[list[dict[str, Any]], list[dict[str, Any]], dict[str, Any]]:
    strong_set = _normalize_model_set(strong_resources, {ASTRA})
    flash_set = _normalize_model_set(flash_resources, {FLASH})
    tasks: dict[str, dict[str, Any]] = {}
    gaps = list(parse_gaps or [])
    incidents: list[str] = []
    seq_seen: dict[tuple, set[int]] = {}
    last_input_seq: dict[tuple, int] = {}
    for raw in events:
        tid = str(raw.get("taskId", ""))
        dom = str(raw.get("clockDomain") or "default")
        seq = raw.get("seq")
        if isinstance(seq, int):
            key = (tid, dom)
            if key in last_input_seq and seq < last_input_seq[key]:
                gaps.append("event_out_of_order_input")
            last_input_seq[key] = seq
    ordered = sorted(enumerate(events), key=lambda pair: (
        str(pair[1].get("taskId", "")), pair[1].get("clockDomain", "default"),
        pair[1].get("seq", pair[0]), pair[0]))
    for _, raw in ordered:
        event = _safe_event(raw)
        task_id = str(event.get("taskId", ""))
        if not task_id:
            gaps.append("event_missing_taskId")
            continue
        schema = event.get("schemaVersion")
        if schema is not None and schema not in SUPPORTED_EVENT_SCHEMAS:
            gaps.append(f"unsupported_event_schema:{schema}")
        if event.get("authorized") is False:
            gaps.append(f"unauthorized_event_skipped:{task_id}")
            continue
        if allowed_projects is not None and event.get("project") is not None and event.get("project") not in allowed_projects:
            gaps.append(f"project_not_allowed:{event.get('project')}")
            continue
        kind = event.get("eventKind")
        if kind == "gap":
            gap = str(event.get("gapReason") or event.get("reason") or "observer_gap")
            gaps.append(gap)
            if task_id in tasks:
                _record_gap(tasks[task_id], gap)
            continue
        if kind == "incident":
            incident = str(event.get("reason") or "incident")
            incidents.append(incident)
            if task_id in tasks:
                if incident not in tasks[task_id]["incidents"]:
                    tasks[task_id]["incidents"].append(incident)
            continue
        if kind == "observer_restart":
            gaps.append("observer_restart")
            if task_id in tasks:
                _record_gap(tasks[task_id], "observer_restart")
            continue
        if kind == "message_sensitive":
            if task_id in tasks:
                tasks[task_id]["events"].append({"eventKind": "redaction", "seq": event.get("seq")})
            continue
        task = tasks.get(task_id)
        if kind == "task_open":
            if task is not None:
                gaps.append(f"duplicate_task_open:{task_id}")
                continue
            task = _new_task(event)
            tasks[task_id] = task
        elif task is None:
            gaps.append(f"event_before_task_open:{task_id}:{kind}")
            continue
        domain = str(event.get("clockDomain") or "default")
        task["clock_domains"].add(domain)
        seq = event.get("seq")
        if isinstance(seq, int):
            key = (task_id, domain)
            seen = seq_seen.setdefault(key, set())
            if seq in seen:
                _record_gap(task, "duplicate_seq")
            elif seen and seq < max(seen):
                _record_gap(task, "event_out_of_order")
            seen.add(seq)
            task["seen_seqs"].add(seq)
        task["events"].append(event)
        if kind == "task_terminal":
            status = str(event.get("status") or "terminal")
            if task["terminal_ms"] is None:
                task["terminal_ms"] = event.get("monotonicMs")
                task["terminal_seq"] = event.get("seq")
                task["outcome"] = status
            elif status != task["outcome"]:
                _record_gap(task, "conflicting_task_terminal")
        elif kind == "dispatch":
            attempt_id = str(event.get("attemptId") or event.get("inferenceSpanId") or "")
            if not attempt_id:
                _record_gap(task, "dispatch_missing_attemptId")
                continue
            if attempt_id in task["attempts"]:
                _record_gap(task, "duplicate_attempt_id")
                continue
            model = event.get("model")
            is_child = event.get("child") is True
            if not is_child:
                if task["initial_config"]["model"] and model and model != task["initial_config"]["model"]:
                    deviation = f"model_deviation:{task['initial_config']['model']}:{model}"
                    if deviation not in task["protocol_deviations"]:
                        task["protocol_deviations"].append(deviation)
                    _record_gap(task, "protocol_deviation")
                initial_effort = task["initial_config"]["effort"]
                dispatch_effort = event.get("effort")
                if initial_effort and dispatch_effort and dispatch_effort != initial_effort:
                    deviation = f"effort_deviation:{initial_effort}:{dispatch_effort}"
                    if deviation not in task["protocol_deviations"]:
                        task["protocol_deviations"].append(deviation)
                    _record_gap(task, "protocol_deviation")
            if model:
                task["actual_resources"].add(model)
            task["attempts"][attempt_id] = {
                "attemptId": attempt_id, "inferenceSpanId": event.get("inferenceSpanId"),
                "dispatch_seq": event.get("seq"), "model": model, "effort": event.get("effort"),
                "control_version": task["control_version"], "settled": False, "usage": None,
                "child": is_child,
            }
            task["dispatch_order"].append(attempt_id)
            if not is_child:
                task["current_dispatch"] = attempt_id
        elif kind == "settle":
            key_id = str(event.get("attemptId") or event.get("inferenceSpanId") or "")
            attempt = task["attempts"].get(key_id)
            if attempt is None:
                attempt = next((a for a in task["attempts"].values()
                                if event.get("inferenceSpanId") and a.get("inferenceSpanId") == event.get("inferenceSpanId")), None)
            if attempt is None:
                _record_gap(task, "settle_without_dispatch")
                continue
            if attempt.get("settled"):
                _record_gap(task, "duplicate_settle_ignored")
                continue
            attempt["settled"] = True
            ok, usage = _valid_usage(event.get("usage"))
            if event.get("status") in ("failed", "cancelled", "timeout") and usage is None:
                ok, usage = False, None
            attempt["usage"] = usage if ok else None
            attempt["usage_source"] = event.get("usageSource")
            attempt["missing_reason"] = event.get("missingReason") or (None if ok else "missing_or_invalid_usage")
            if task["current_dispatch"] == attempt["attemptId"]:
                task["current_dispatch"] = None
        elif kind == "action_start":
            tool_call = str(event.get("toolCallId") or "")
            if tool_call:
                task["open_tools"].add(tool_call)
            task["pending_writes"] += 1 if event.get("tool") in ("edit", "write") else 0
            if event.get("child"):
                task["active_children"] += 1
            if event.get("reserved") is not None:
                task["reserved"] = int(event.get("reserved") or 0)
            if event.get("controlStable") is not None:
                task["control_stable"] = bool(event.get("controlStable"))
        elif kind == "action_end":
            _process_action_end(task, event)
        elif kind == "quiet_boundary":
            task["explicit_quiet_seen"] = True
            required_fields = ("reserved", "controlStable", "pendingWrites", "childrenActive")
            missing = any(field not in event for field in required_fields)
            reserved_raw = event.get("reserved")
            control_raw = event.get("controlStable")
            pending_raw = event.get("pendingWrites")
            children_raw = event.get("childrenActive")
            type_bad = (
                not isinstance(reserved_raw, int) or isinstance(reserved_raw, bool)
                or not isinstance(control_raw, bool)
                or not isinstance(pending_raw, int) or isinstance(pending_raw, bool)
                or not isinstance(children_raw, int) or isinstance(children_raw, bool)
            )
            reserved = int(reserved_raw) if isinstance(reserved_raw, int) and not isinstance(reserved_raw, bool) else 0
            control_stable = bool(control_raw) if isinstance(control_raw, bool) else False
            pending_writes = int(pending_raw) if isinstance(pending_raw, int) and not isinstance(pending_raw, bool) else 0
            children_active = int(children_raw) if isinstance(children_raw, int) and not isinstance(children_raw, bool) else 0
            if (missing or type_bad or reserved > 0 or not control_stable or pending_writes > 0 or children_active > 0):
                _record_gap(task, "host_boundary_unqualified")
                task["control_stable"] = control_stable
                task["reserved"] = reserved
                task["pending_writes"] = pending_writes
            elif (not task["open_tools"] and task["current_dispatch"] is None
                  and task["active_children"] == 0 and task["pending_writes"] == 0
                  and task["reserved"] == 0 and task["control_stable"]):
                _record_boundary(task, event, str(event.get("reason") or "explicit_quiet"), qualified=True)
            else:
                _record_gap(task, "host_boundary_unqualified")
        elif kind == "artifact_change":
            _apply_version_update(task, event)
        elif kind == "check":
            _process_check(task, event)
        elif kind == "revoke":
            task["authorized"] = False
            _record_gap(task, "authorization_revoked")
    rows, reports = [], []
    for task in tasks.values():
        # A quiet boundary carrying a batchId cannot be trusted if later
        # behavior proves the same assistant batch still had pending work.
        for boundary in task["boundaries"]:
            bid = boundary.get("batchId")
            if not bid or not boundary.get("qualified"):
                continue
            bseq = boundary.get("seq") or 0
            later = any(
                e.get("batchId") == bid and _event_seq(e) > bseq
                and e.get("eventKind") in ("action_start", "action_end", "check", "artifact_change")
                for e in task["events"]
            )
            if later:
                boundary["qualified"] = False
                boundary["suite_green"] = False
                boundary["invalidated_reason"] = "batch_unknown"
                _record_gap(task, "batch_unknown")
        task["cross_clock"] = len(task["clock_domains"]) > 1
        if task["cross_clock"]:
            _record_gap(task, "cross_clock_domain_without_offset")
        ints = sorted(task["seen_seqs"])
        if ints:
            if ints[0] != 1:
                _record_gap(task, "sequence_start_not_one")
            for prev, cur in zip(ints, ints[1:]):
                if cur > prev + 1:
                    _record_gap(task, "sequence_hole")
                    break
        if cutoff_ms is not None and task["terminal_ms"] is None:
            task["outcome"] = "censored"
        elif task["terminal_ms"] is None:
            task["outcome"] = "open"
        if not task["explicit_quiet_seen"] and task["inferred_boundaries"]:
            task["boundaries"].extend(task["inferred_boundaries"])
        row, report = _derive(task, [], strong_resources=strong_set, flash_resources=flash_set)
        if not task["explicit_quiet_seen"] and task["inferred_boundaries"]:
            # Descriptive legacy replay is allowed, but inferred boundaries can
            # never authorize a formal route or FINISH.
            _record_gap(task, "inferred_boundary_unqualified")
        gaps.extend(task["gaps"])
        incidents.extend(task["incidents"])
        if task.get("authorized") is False:
            gaps.append("revoked_task_suppressed")
            continue
        rows.append(row)
        reports.append(report)
    return rows, reports, {"gaps": sorted(set(gaps)), "incidents": sorted(set(incidents)),
                           "reducer_version": REDUCER_VERSION, "task_count": len(rows)}


def _cf_fields(task: dict[str, Any]) -> dict[str, Any]:
    """Tri-state CF facts from the immutable first-check snapshot and its one
    matching qualified boundary. Later repairs/failures never rewrite them."""
    snapshot = task.get("first_check_snapshot")
    codes: list[str] = []
    if snapshot is None:
        return {
            "first_failure_observed": "unknown",
            "first_failure_before_first_edit": None,
            "cf_candidate": "unknown", "cf_recoverable": "unknown",
            "cf_reason_codes": ["first_check_missing"],
        }
    executed = snapshot.get("executed") is True
    outcome = snapshot.get("outcome")
    before = not snapshot.get("first_material_before_check", False)
    if not executed:
        first_observed = "unknown"; codes.append("first_check_not_executed")
    elif outcome == "fail":
        first_observed = "yes"
    elif outcome == "pass":
        first_observed = "no"; codes.append("first_check_passed")
    else:
        first_observed = "unknown"; codes.append("first_check_outcome_unknown")
    candidate = "unknown"
    if not executed:
        candidate = "unknown"
    elif outcome == "pass":
        candidate = "no"
    elif outcome != "fail":
        candidate = "unknown"
    else:
        failure_kind = snapshot.get("failureKind")
        if failure_kind in ("environment_failure", "test_script_error"):
            candidate = "no"; codes.append(str(failure_kind))
        elif snapshot.get("baselineFailed") is True:
            candidate = "no"; codes.append("baseline_failed")
        elif before:
            candidate = "no"; codes.append("failure_before_first_edit")
        elif failure_kind != "implementation_failure":
            candidate = "unknown"; codes.append("failure_kind_not_implementation")
        elif snapshot.get("baselineFailed") is not False:
            candidate = "unknown"; codes.append("baseline_unknown")
        elif not snapshot.get("artifactDigest"):
            candidate = "unknown"; codes.append("artifact_digest_missing")
        elif not snapshot.get("checkerDigest"):
            candidate = "unknown"; codes.append("checker_digest_missing")
        elif snapshot.get("complete") is not True:
            candidate = "unknown"; codes.append("check_incomplete")
        elif snapshot.get("artifactMutatedDuringCheck") is not False:
            candidate = "unknown"; codes.append("artifact_mutated_during_check")
        elif snapshot.get("environmentComplete") is not True:
            candidate = "unknown"; codes.append("environment_scope_unknown")
        elif snapshot.get("dependencyScopeComplete") is not True:
            candidate = "unknown"; codes.append("dependency_scope_unknown")
        elif snapshot.get("feedbackAvailable") is not True:
            candidate = "unknown"; codes.append("feedback_unavailable")
        elif snapshot.get("authorized") is not True:
            candidate = "unknown"; codes.append("authorization_revoked")
        else:
            candidate = "yes"
    recoverable = "unknown"
    if candidate == "no":
        recoverable = "no"
    elif candidate != "yes":
        recoverable = "unknown"
    else:
        boundary = None
        wanted = task.get("first_check_boundary_seq")
        if wanted is not None:
            boundary = next((b for b in task.get("boundaries", []) if b.get("seq") == wanted), None)
        if boundary is None or not boundary.get("qualified"):
            recoverable = "unknown"; codes.append("first_check_boundary_missing")
        elif boundary.get("untracked_side_effect"):
            recoverable = "unknown"; codes.append("untracked_boundary")
        elif boundary.get("authorized") is not True:
            recoverable = "unknown"; codes.append("boundary_authorization_unknown")
        elif boundary.get("restore_known") is True and boundary.get("canFork") is False:
            recoverable = "no"; codes.append("fork_denied")
        elif (boundary.get("restore_known") is True and boundary.get("canFork") is True
              and boundary.get("budget_tail_known") is True
              and boundary.get("control_stable") is True):
            recoverable = "yes"
        else:
            recoverable = "unknown"
            if boundary.get("restore_known") is not True:
                codes.append("restore_unknown")
            elif boundary.get("canFork") is not True:
                codes.append("fork_unknown")
            else:
                codes.append("budget_or_control_unknown")
    return {
        "first_failure_observed": first_observed,
        "first_failure_before_first_edit": before if first_observed == "yes" else None,
        "cf_candidate": candidate,
        "cf_recoverable": recoverable,
        "cf_reason_codes": codes,
    }


def _derive(
    task: dict[str, Any],
    users: list[dict[str, Any]],
    *,
    strong_resources: set[str] | None = None,
    flash_resources: set[str] | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    attempts = task["attempts"]
    total_known = True
    missing_usage = False
    unknown_attempts = 0
    for attempt in attempts.values():
        if not attempt.get("settled") or attempt.get("usage") is None:
            total_known = False
            missing_usage = True
            unknown_attempts += 1
    known_all, resource_totals = _usage_snapshot(
        task, strong_resources=strong_resources, flash_resources=flash_resources
    )
    total_io = resource_totals["strong"] + resource_totals["flash"] + resource_totals["other"]
    for boundary in task["boundaries"]:
        known, prefix_resources = _usage_snapshot(
            task, boundary.get("seq"), strong_resources=strong_resources, flash_resources=flash_resources
        )
        strong_known, strong_total = _usage_snapshot(
            task, strong_resources=strong_resources, flash_resources=flash_resources
        )
        strong_prefix = prefix_resources["strong"]
        boundary["prefix_io"] = strong_prefix if known else None
        boundary["remaining_io"] = None if (not known or not strong_known) else max(0, strong_total["strong"] - strong_prefix)

    def pick_window(with_material: bool) -> dict[str, Any] | None:
        for b in task["boundaries"]:
            ms = b.get("monotonicMs")
            if isinstance(ms, (int, float)) and task["open_ms"] is not None:
                elapsed = ms - task["open_ms"]
                if 60000 <= elapsed <= 90000 and (not with_material or b.get("material")):
                    return b
        return None

    def projection(boundary: dict[str, Any] | None) -> dict[str, Any]:
        if boundary is None:
            return {"kind": "absent", "observed": 0, "eligible": 0, "reason": "verified_no_boundary",
                    "evidence_ref": None}
        remaining = boundary.get("remaining_io")
        if remaining is None:
            return {"kind": "unknown", "observed": None, "eligible": None,
                    "reason": "missing_usage_tail", "evidence_ref": boundary.get("reason")}
        if not boundary.get("material"):
            return {"kind": "observed", "observed": remaining, "eligible": [0, 0],
                    "reason": "pre_edit_no_handoff", "evidence_ref": f"boundary:{boundary.get('seq')}"}
        if (boundary.get("restore_known") is True and boundary.get("canFork") is True
                and boundary.get("budget_tail_known") is True and boundary.get("control_stable") is True
                and not boundary.get("untracked_side_effect")):
            eligible: Any = [remaining, remaining]
            kind = "observed"
        else:
            eligible = [0, remaining]
            kind = "bounded"
        return {"kind": kind, "observed": remaining, "eligible": eligible,
                "reason": "quiet_boundary" if kind == "observed" else "eligibility_unknown",
                "evidence_ref": f"boundary:{boundary.get('seq')}"}

    window = pick_window(False)
    window_plus = pick_window(True)
    editable = [b for b in task["boundaries"] if b.get("material")]
    check_boundary = None
    first_green_boundary = None
    post_material_green_boundary = None
    for b in task["boundaries"]:
        if b.get("check_completed") and check_boundary is None:
            check_boundary = b
        if b.get("suite_green"):
            if first_green_boundary is None:
                first_green_boundary = b
            if b.get("material") and post_material_green_boundary is None:
                post_material_green_boundary = b
    green_boundary = post_material_green_boundary or first_green_boundary
    terminal_known = task["terminal_ms"] is not None
    duration = (task["terminal_ms"] - task["open_ms"]) if (terminal_known and task["open_ms"] is not None
                                                    and not task["cross_clock"]) else None
    complete_events = not task["gaps"] and terminal_known
    untracked = bool(task.get("untracked")) or any(
        "untracked_side_effect" in (a.get("gaps") or [])
        for a in task["events"] if a.get("eventKind") == "action_end")
    anchors = {
        "T": projection(window), "T_plus": projection(window_plus),
        "E": projection(editable[0] if editable else None),
        "C": projection(check_boundary), "G": projection(green_boundary),
    }
    if window is None and complete_events and duration is not None and duration < 60000:
        anchors["T"] = {"kind": "absent", "observed": 0, "eligible": 0,
                        "reason": "completed_before_window", "evidence_ref": "task_terminal"}
        anchors["T_plus"] = {"kind": "absent", "observed": 0, "eligible": 0,
                             "reason": "completed_before_window", "evidence_ref": "task_terminal"}
    if not editable and complete_events and not untracked:
        anchors["E"] = {"kind": "absent", "observed": 0, "eligible": 0,
                        "reason": "verified_no_edit", "evidence_ref": "task_terminal"}
    if not task["declared_checks"] and complete_events:
        anchors["C"] = {"kind": "absent", "observed": 0, "eligible": 0,
                        "reason": "verified_no_check", "evidence_ref": "task_open:declaredChecks"}
        anchors["G"] = {"kind": "absent", "observed": 0, "eligible": 0,
                        "reason": "verified_no_check", "evidence_ref": "task_open:declaredChecks"}
    if untracked and not editable:
        anchors["E"] = {"kind": "unknown", "observed": None, "eligible": None,
                        "reason": "untracked_side_effect", "evidence_ref": None}
    if green_boundary is None and task["first_check_seq"] is not None and complete_events:
        # A declared check ran but no qualified green boundary exists yet.
        if task["current_green"]:
            anchors["G"] = {"kind": "unknown", "observed": None, "eligible": None,
                            "reason": "missing_qualified_green_boundary", "evidence_ref": None}
        elif task["first_green_seq"] is not None:
            anchors["G"] = {"kind": "observed", "observed": 0, "eligible": [0, 0],
                            "reason": task.get("green_invalidated_reason") or "green_invalidated",
                            "evidence_ref": f"check:{task['first_green_seq']}"}
        else:
            anchors["G"] = {"kind": "observed", "observed": 0, "eligible": [0, 0],
                            "reason": "no_valid_green", "evidence_ref": f"check:{task['first_check_seq']}"}
    if task["first_material_seq"] is not None:
        known, prefix_resources = _usage_snapshot(
            task, task["first_material_seq"], strong_resources=strong_resources, flash_resources=flash_resources
        )
        if known:
            front = {"edited": True, "prefix_io": prefix_resources["strong"]}
        else:
            front = {"edited": True, "prefix_io": None, "gap": "missing_usage_before_first_edit"}
    elif complete_events and not untracked:
        front = {"edited": False, "prefix_io": 0}
    else:
        front = None
    if not terminal_known:
        finish = {"eligible": False, "io": 0, "reason": "not_terminal"}
    elif green_boundary is not None:
        if not green_boundary.get("material"):
            finish = {"eligible": False, "io": 0, "reason": "green_before_material"}
        elif any(e.get("eventKind") in ("artifact_change", "action_end") and _effective_material(e)
                 and _event_seq(e) > (green_boundary.get("seq") or 0) for e in task["events"]):
            finish = {"eligible": False, "io": 0, "reason": "material_change_after_green"}
        elif not green_boundary.get("qualified", True):
            finish = {"eligible": False, "io": 0, "reason": "inferred_boundary_not_formal"}
        elif any(inv_seq > (green_boundary.get("seq") or 0) for inv_seq in task.get("green_invalidations", [])):
            finish = {"eligible": False, "io": 0, "reason": "green_invalidated_after_boundary"}
        elif task["current_green"] is not True:
            finish = {"eligible": False, "io": 0, "reason": "green_invalidated_after_boundary"}
        elif any(e.get("eventKind") == "action_end" and e.get("untracked") is True
                 and _event_seq(e) > (green_boundary.get("seq") or 0) for e in task["events"]):
            finish = {"eligible": False, "io": 0, "reason": "unknown_side_effect_after_green"}
        else:
            known, prefix_resources = _usage_snapshot(
                task, green_boundary.get("seq"), strong_resources=strong_resources, flash_resources=flash_resources
            )
            strong_prefix = prefix_resources["strong"]
            if not known or not total_known:
                finish = {"eligible": True, "io": [0, max(0, resource_totals["strong"] - strong_prefix)],
                          "reason": "bounded_usage_tail"}
            else:
                remaining = max(0, resource_totals["strong"] - strong_prefix)
                finish = {"eligible": True, "io": remaining, "reason": "green_then_no_material_change"}
    elif complete_events and (not task["declared_checks"] or task["first_green_seq"] is None):
        finish = {"eligible": False, "io": 0, "reason": "verified_no_valid_green"}
    else:
        finish = {"eligible": False, "io": 0, "reason": "no_valid_green"}
    row = {
        "id": task["id"], "sessionId": task["sessionId"], "runId": task["runId"],
        "parentTaskId": task.get("parentTaskId"),
        "source": task["source"], "primary_queue": bool(task["primary_queue"]),
        "project": task["project"], "family": task["family"], "risk": task["risk"],
        "model": task["initial_config"]["model"], "effort": task["initial_config"]["effort"],
        "actual_resources": sorted(task["actual_resources"]),
        "declared_checks": list(task["declared_checks"]),
        "duration_ms": duration,
        "strong_io": resource_totals["strong"] if total_known else None,
        "flash_io": resource_totals["flash"] if total_known else None,
        "other_io": resource_totals["other"] if total_known else None,
        "team_io": total_io if total_known else None,
        "strong_io_interval": [resource_totals["strong"], resource_totals["strong"]] if total_known else None,
        "known_strong_lower_bound": resource_totals["strong"],
        "known_team_lower_bound": total_io,
        "missing_usage": missing_usage, "unknown_attempts": unknown_attempts,
        "outcome": task["outcome"], "right_censored": task["outcome"] == "censored",
        "source_ref": f"run:{task['id']}", "anchors": anchors,
        "front": front, "finish": finish,
        "protocol_deviations": task["protocol_deviations"],
        "gaps": task["gaps"], "incidents": task["incidents"],
        "event_count": len(task["events"]),
        **_cf_fields(task),
    }
    report = {"taskId": task["id"], "boundaries": task["boundaries"],
              "unknown_attempts": unknown_attempts, "gaps": task["gaps"], "incidents": task["incidents"],
              "material_actions": task.get("material_actions", [])}
    return row, report


def formal_coverage(rows: list[dict[str, Any]], *, registered_task_ids: list[str],
                    manifest_sha256: str, events: list[dict[str, Any]],
                    frozen: bool = False, registry_reconciled: bool = False,
                    registration_ledger_id: str | None = None,
                    gaps: list[str] | None = None,
                    batch_manifest_sha256: str | None = None) -> dict[str, Any]:
    tasks_digest = canonical_sha256(rows)
    row_ids = [str(r.get("id")) for r in rows]
    registered = [str(x) for x in registered_task_ids]
    ready = bool(frozen is True and registry_reconciled is True
                 and isinstance(registration_ledger_id, str) and bool(registration_ledger_id.strip())
                 and sorted(registered) == sorted(row_ids)
                 and len(registered) == len(set(registered)) and len(row_ids) == len(set(row_ids))
                 and not (gaps or [])
                 and all(r.get("source") == "prospective" for r in rows)
                 and all(r.get("primary_queue") is True for r in rows)
                 and not any(r.get("protocol_deviations") for r in rows)
                 and not any(r.get("incidents") or r.get("gaps") for r in rows))
    return {
        "schema": "adaptive-pi-v1.4.3.1-formal-materials",
        "source": "prospective_registered" if ready else "prospective_unready",
        "decision_input_ready": ready,
        "frozen": frozen, "registry_reconciled": registry_reconciled,
        "registered_task_ids": list(registered),
        "manifest_sha256": manifest_sha256,
        "batch_manifest_sha256": batch_manifest_sha256,
        "input_sha256": tasks_digest,
        "events_sha256": canonical_sha256(events),
        "registration_ledger_id": registration_ledger_id,
        "reducer_version": REDUCER_VERSION,
        "gaps": list(gaps or []),
    }


def closure_stats(events: list[dict[str, Any]], *, parse_gaps: list[str] | None = None,
                  close_proof: dict[str, Any] | None = None) -> dict[str, Any]:
    """Read-only closure accounting shared by integration and formal entry."""
    by_task: dict[str, dict[str, Any]] = {}
    for event in events:
        task_id = str(event.get("taskId") or "")
        if not task_id:
            continue
        item = by_task.setdefault(task_id, {"seqs": set(), "terminal": False})
        seq = event.get("seq")
        if isinstance(seq, int) and not isinstance(seq, bool):
            item["seqs"].add(seq)
        if event.get("eventKind") == "task_terminal":
            item["terminal"] = True
    holes = []
    for task_id, item in sorted(by_task.items()):
        seqs = sorted(item["seqs"])
        if seqs and seqs[0] != 1:
            holes.append(f"{task_id}:start")
        for prev, cur in zip(seqs, seqs[1:]):
            if cur != prev + 1:
                holes.append(f"{task_id}:{prev}->{cur}")
    proof = close_proof if isinstance(close_proof, dict) else None
    closed = bool(proof and proof.get("closed") is True
                  and int(proof.get("dropped") or 0) == 0
                  and int(proof.get("errors") or 0) == 0)
    event_count_ok = bool(proof and proof.get("event_count") == len(events))
    return {
        "tasks": len(by_task), "terminals": sum(1 for i in by_task.values() if i["terminal"]),
        "sequence_holes": holes, "parse_errors": list(parse_gaps or []),
        "closed": closed, "event_count_ok": event_count_ok,
        "close_proof": proof,
    }
