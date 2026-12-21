"""v1.4.2 passive event reducer.

Consumes an allow-listed local event stream and derives task opportunity
views. No provider calls, no checks, no workspace copies, no raw content output.
The observer is default-off; this module only validates and reduces events.
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

REDUCER_VERSION = "v142-reducer-1"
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
        if not isinstance(total, (int, float)) or total < 0:
            return False, None
        if int(total) != values["inputTokens"] + values["outputTokens"] + values["cacheReadTokens"] + values["cacheWriteTokens"]:
            return False, None
    values["noncached"] = values["inputTokens"] + values["outputTokens"] + values["cacheWriteTokens"]
    return True, values


def _new_task(event: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": str(event.get("taskId")), "sessionId": event.get("sessionId"),
        "source": "prospective", "primary_queue": True,
        "project": event.get("project") or "unknown",
        "family": event.get("family") or "unknown", "risk": event.get("risk") or "unknown",
        "initial_config": {"model": event.get("model"), "effort": event.get("effort")},
        "declared_checks": sorted(set(event.get("declaredChecks") or [])),
        "deadline_ms": event.get("deadlineMs"), "open_ms": event.get("monotonicMs"),
        "terminal_ms": None, "outcome": "open", "protocol_deviations": [],
        "clock_domains": set(), "attempts": {}, "dispatch_order": [], "current_dispatch": None,
        "open_tools": set(), "open_batches": set(), "active_children": 0,
        "control_version": event.get("controlVersion", 1), "control_stable": True,
        "reserved": 0, "pending_writes": 0,
        "files": {}, "baseline_files": {}, "material": False,
        "first_material_request": None, "first_material_seq": None,
        "checks": {}, "check_completed_seq": None, "suite_green_seq": None,
        "suite_invalidated_seq": None, "boundaries": [], "events": [],
        "gaps": [], "incidents": [], "authorized": event.get("authorized", True),
    }


def _prefix_usage(task: dict[str, Any], seq: int | None = None) -> tuple[bool, int | None]:
    total, known = 0, True
    for attempt_id in task["dispatch_order"]:
        attempt = task["attempts"][attempt_id]
        if seq is not None and attempt.get("dispatch_seq", 0) > seq:
            continue
        if not attempt.get("settled"):
            known = False
            continue
        if attempt.get("usage") is None:
            known = False
            continue
        total += int(attempt["usage"]["noncached"])
    return known, total if known else None


def _record_boundary(task: dict[str, Any], event: dict[str, Any], reason: str) -> None:
    task["boundaries"].append({
        "seq": event.get("seq"), "monotonicMs": event.get("monotonicMs"),
        "clockDomain": event.get("clockDomain"), "reason": reason,
        "material": bool(task["material"]),
        "check_completed": task["check_completed_seq"] is not None and
        (event.get("seq") or 0) >= task["check_completed_seq"],
        "suite_green": task["suite_green_seq"] is not None and
        (event.get("seq") or 0) >= task["suite_green_seq"] and
        (task["suite_invalidated_seq"] is None or task["suite_invalidated_seq"] < task["suite_green_seq"]),
        "restore_known": event.get("restoreKnown"),
        "canFork": event.get("canFork"),
        "budget_tail_known": event.get("budgetTailKnown"),
        "control_stable": task["control_stable"],
        "untracked_side_effect": any(
            "untracked_side_effect" in (a.get("gaps") or []) for a in task["events"] if a.get("eventKind") == "action_end"),
    })


def _derive(task: dict[str, Any], users: list[dict[str, Any]]) -> tuple[dict[str, Any], dict[str, Any]]:
    attempts = task["attempts"]
    total_known = True
    total_io = 0
    missing_usage = False
    unknown_attempts = 0
    for attempt in attempts.values():
        if not attempt.get("settled"):
            total_known = False
            missing_usage = True
            unknown_attempts += 1
        elif attempt.get("usage") is None:
            total_known = False
            missing_usage = True
            unknown_attempts += 1
        else:
            total_io += int(attempt["usage"]["noncached"])
    for boundary in task["boundaries"]:
        known, prefix = _prefix_usage(task, boundary.get("seq"))
        boundary["prefix_io"] = prefix if known else None
        boundary["remaining_io"] = None if (not known or not total_known) else max(0, total_io - prefix)

    def pick_window(with_material: bool) -> dict[str, Any] | None:
        for b in task["boundaries"]:
            ms = b.get("monotonicMs")
            if isinstance(ms, (int, float)) and task["open_ms"] is not None:
                elapsed = ms - task["open_ms"]
                if 60000 <= elapsed <= 90000 and (not with_material or b.get("material")):
                    return b
        return None

    def projection(boundary: dict[str, Any] | None, *, unit_kind: str = "observed") -> dict[str, Any]:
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
    green_boundary = None
    for b in task["boundaries"]:
        if b.get("check_completed") and check_boundary is None:
            check_boundary = b
        if b.get("suite_green") and green_boundary is None:
            green_boundary = b
    terminal_known = task["terminal_ms"] is not None
    duration = (task["terminal_ms"] - task["open_ms"]) if (terminal_known and task["open_ms"] is not None
                                                    and not task["cross_clock"]) else None
    # E/C/G absence is assertable only with complete event coverage and terminal state.
    complete_events = not task["gaps"] and terminal_known
    untracked = any("untracked_side_effect" in (a.get("gaps") or [])
                    for a in task["events"] if a.get("eventKind") == "action_end")
    anchors = {
        "T": projection(window),
        "T_plus": projection(window_plus),
        "E": projection(editable[0] if editable else None),
        "C": projection(check_boundary),
        "G": projection(green_boundary),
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
    # FRONT: cumulative strong usage through the request producing first material edit.
    if task["first_material_request"] and task["first_material_seq"] is not None:
        known, prefix = _prefix_usage(task, task["first_material_seq"])
        if known:
            front = {"edited": True, "prefix_io": prefix}
        else:
            front = {"edited": True, "prefix_io": None, "gap": "missing_usage_before_first_edit"}
    elif complete_events and not untracked:
        front = {"edited": False, "prefix_io": 0}
    else:
        front = None
    # FINISH: valid G with material present and no later material change.
    if green_boundary is not None:
        if not green_boundary.get("material"):
            finish = {"eligible": False, "io": 0, "reason": "green_before_material"}
        elif any(e.get("eventKind") in ("artifact_change", "action_end") and e.get("material")
                 and (e.get("seq") or 0) > (green_boundary.get("seq") or 0) for e in task["events"]):
            finish = {"eligible": False, "io": 0, "reason": "material_change_after_green"}
        elif not total_known or green_boundary.get("remaining_io") is None:
            finish = {"eligible": True, "io": [0, green_boundary.get("remaining_io") or 0],
                      "reason": "bounded_usage_tail"}
        else:
            finish = {"eligible": True, "io": green_boundary["remaining_io"], "reason": "green_then_no_material_change"}
    elif complete_events and (not task["declared_checks"] or task["suite_invalidated_seq"] is None):
        finish = {"eligible": False, "io": 0, "reason": "verified_no_valid_green"}
    else:
        finish = {"eligible": False, "io": 0, "reason": "no_valid_green"}
    row = {
        "id": task["id"], "source": "prospective", "primary_queue": True,
        "project": task["project"], "family": task["family"], "risk": task["risk"],
        "model": task["initial_config"]["model"], "effort": task["initial_config"]["effort"],
        "duration_ms": duration, "strong_io": total_io if total_known else None,
        "strong_io_interval": [total_io, total_io] if total_known else None,
        "known_strong_lower_bound": total_io if not total_known else total_io,
        "missing_usage": missing_usage, "unknown_attempts": unknown_attempts,
        "outcome": task["outcome"], "right_censored": task["outcome"] == "censored",
        "source_ref": f"run:{task['id']}", "anchors": anchors,
        "front": front, "finish": finish,
        "protocol_deviations": task["protocol_deviations"],
        "gaps": task["gaps"], "incidents": task["incidents"],
        "event_count": len(task["events"]),
    }
    report = {
        "taskId": task["id"], "boundaries": task["boundaries"],
        "unknown_attempts": unknown_attempts, "gaps": task["gaps"],
        "incidents": task["incidents"],
    }
    return row, report


def reduce_events(events: list[dict[str, Any]], *, cutoff_ms: int | None = None,
                  parse_gaps: list[str] | None = None,
                  allowed_projects: list[str] | None = None) -> tuple[list[dict[str, Any]], list[dict[str, Any]], dict[str, Any]]:
    tasks: dict[str, dict[str, Any]] = {}
    gaps = list(parse_gaps or [])
    incidents: list[str] = []
    seq_seen: dict[tuple, set[int]] = {}
    domains: dict[str, set[str]] = {}
    last_input_seq: dict[tuple, int] = {}
    for raw in events:
        tid = str(raw.get("taskId", ""))
        dom = str(raw.get("clockDomain") or "default")
        seq = raw.get("seq")
        if isinstance(seq, int):
            key = (tid, dom)
            if key in last_input_seq and seq < last_input_seq[key]:
                gaps.append("event_out_of_order_input")
                if tid in tasks:
                    tasks[tid]["gaps"].append("event_out_of_order_input")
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
        if event.get("authorized") is False:
            gaps.append(f"unauthorized_event_skipped:{task_id}")
            continue
        if allowed_projects is not None and event.get("project") is not None and event.get("project") not in allowed_projects:
            gaps.append(f"project_not_allowed:{event.get('project')}")
            continue
        kind = event.get("eventKind")
        if kind == "gap":
            gaps.append(str(event.get("gapReason") or event.get("reason") or "observer_gap"))
            if task_id in tasks:
                tasks[task_id]["gaps"].append(str(event.get("gapReason") or "observer_gap"))
            continue
        if kind == "incident":
            incident = str(event.get("reason") or "incident")
            incidents.append(incident)
            if task_id in tasks:
                tasks[task_id]["incidents"].append(incident)
            continue
        if kind == "observer_restart":
            gaps.append("observer_restart")
            if task_id in tasks:
                tasks[task_id]["gaps"].append("observer_restart")
            continue
        if kind == "message_sensitive":
            # Redaction-only event: never copy body or secret identifiers.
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
            # Late events after restart can still open a censored/partial record.
            gaps.append(f"event_before_task_open:{task_id}:{kind}")
            continue
        domain = str(event.get("clockDomain") or "default")
        task["clock_domains"].add(domain)
        seq = event.get("seq")
        if isinstance(seq, int):
            key = (task_id, domain)
            seen = seq_seen.setdefault(key, set())
            if seq in seen:
                task["gaps"].append("duplicate_seq")
            elif seen and seq < max(seen):
                task["gaps"].append("event_out_of_order")
            seen.add(seq)
        task["events"].append(event)
        if kind == "task_terminal":
            task["terminal_ms"] = event.get("monotonicMs")
            task["outcome"] = str(event.get("status") or "terminal")
        elif kind == "dispatch":
            attempt_id = str(event.get("attemptId") or event.get("inferenceSpanId") or "")
            if not attempt_id:
                task["gaps"].append("dispatch_missing_attemptId")
                continue
            if attempt_id in task["attempts"]:
                # A retry must have a new attemptId; duplicate parent delivery is ignored.
                task["gaps"].append("duplicate_attempt_id")
                continue
            model = event.get("model")
            if task["initial_config"]["model"] and model and model != task["initial_config"]["model"]:
                deviation = f"model_deviation:{task['initial_config']['model']}:{model}"
                if deviation not in task["protocol_deviations"]:
                    task["protocol_deviations"].append(deviation)
                if "protocol_deviation" not in task["gaps"]:
                    task["gaps"].append("protocol_deviation")
            task["attempts"][attempt_id] = {
                "attemptId": attempt_id, "inferenceSpanId": event.get("inferenceSpanId"),
                "dispatch_seq": event.get("seq"), "model": model, "effort": event.get("effort"),
                "control_version": task["control_version"], "settled": False, "usage": None,
            }
            task["dispatch_order"].append(attempt_id)
            task["current_dispatch"] = attempt_id
        elif kind == "settle":
            key_id = str(event.get("attemptId") or event.get("inferenceSpanId") or "")
            attempt = task["attempts"].get(key_id)
            if attempt is None:
                # Resolve by spanId for compatibility.
                attempt = next((a for a in task["attempts"].values()
                                if event.get("inferenceSpanId") and a.get("inferenceSpanId") == event.get("inferenceSpanId")), None)
            if attempt is None:
                task["gaps"].append("settle_without_dispatch")
                continue
            if attempt.get("settled"):
                task["gaps"].append("duplicate_settle_ignored")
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
        elif kind == "action_end":
            tool_call = str(event.get("toolCallId") or "")
            task["open_tools"].discard(tool_call)
            if event.get("tool") in ("edit", "write"):
                task["pending_writes"] = max(0, task["pending_writes"] - 1)
            if event.get("child"):
                task["active_children"] = max(0, task["active_children"] - 1)
            if event.get("untracked") and event.get("material") is not False:
                task["gaps"].append("untracked_side_effect")
                task["events"][-1]["gaps"] = ["untracked_side_effect"]
            if event.get("material") is True and event.get("path"):
                task["files"][event["path"]] = event.get("afterDigest")
                if task["first_material_request"] is None:
                    task["first_material_request"] = event.get("requestId")
                    task["first_material_seq"] = event.get("seq")
                task["material"] = True
            # Quiet boundary: batch finished, no in-flight dispatch/child/pending write.
            if (not task["open_tools"] and task["current_dispatch"] is None and task["active_children"] == 0
                    and task["pending_writes"] == 0 and task["reserved"] == 0 and task["control_stable"]):
                _record_boundary(task, event, "tool_batch_settled")
        elif kind == "quiet_boundary":
            if (not task["open_tools"] and task["current_dispatch"] is None and task["active_children"] == 0
                    and task["pending_writes"] == 0 and task["reserved"] == 0 and task["control_stable"]):
                _record_boundary(task, event, str(event.get("reason") or "explicit_quiet"))
            else:
                task["gaps"].append("not_quiet_boundary")
        elif kind == "artifact_change":
            if event.get("material") is True and event.get("path"):
                task["files"][event["path"]] = event.get("afterDigest")
                task["material"] = True
                if task["first_material_request"] is None:
                    task["first_material_request"] = event.get("requestId")
                    task["first_material_seq"] = event.get("seq")
                if task["suite_green_seq"] is not None and (event.get("seq") or 0) > task["suite_green_seq"]:
                    task["suite_invalidated_seq"] = event.get("seq")
            elif event.get("path") and event.get("afterDigest") == event.get("beforeDigest"):
                # successful edit with no content change is not material
                pass
        elif kind == "check":
            criterion = str(event.get("criterion") or "")
            outcome = str(event.get("outcome") or event.get("status") or "unknown").lower()
            task["checks"][criterion] = {
                "outcome": outcome, "checkerDigest": event.get("checkerDigest"),
                "artifactDigest": event.get("artifactDigest"), "seq": event.get("seq"),
                "executed": event.get("executed"), "complete": event.get("complete"),
                "declared": bool(event.get("declaredRequired")),
            }
            if event.get("declaredRequired") or task["declared_checks"]:
                task["check_completed_seq"] = event.get("seq") if task["check_completed_seq"] is None else task["check_completed_seq"]
            required = set(task["declared_checks"])
            if required:
                latest = task["checks"]
                green = True
                for item in required:
                    rec = latest.get(item) or next((v for k, v in latest.items() if k == item), None)
                    if not rec or rec.get("outcome") not in ("pass", "passed", "completed") or rec.get("executed") is not True \
                            or rec.get("complete") is not True:
                        green = False
                        break
                if green:
                    digests = {(rec.get("artifactDigest"), rec.get("checkerDigest")) for rec in latest.values()}
                    if len(digests) == 1:
                        task["suite_green_seq"] = event.get("seq") if task["suite_green_seq"] is None else task["suite_green_seq"]
        elif kind == "revoke":
            task["authorized"] = False
            task["gaps"].append("authorization_revoked")
    rows, reports = [], []
    for task in tasks.values():
        task["cross_clock"] = len(task["clock_domains"]) > 1
        if task["cross_clock"]:
            task["gaps"].append("cross_clock_domain_without_offset")
        if cutoff_ms is not None and task["terminal_ms"] is None:
            task["outcome"] = "censored"
        elif task["terminal_ms"] is None:
            task["outcome"] = "open"
        row, report = _derive(task, [])
        # Revoked tasks are not disclosed in public output.
        if task.get("authorized") is False:
            gaps.append("revoked_task_suppressed")
            continue
        rows.append(row)
        reports.append(report)
    return rows, reports, {"gaps": sorted(set(gaps)), "incidents": sorted(set(incidents)),
                           "reducer_version": REDUCER_VERSION, "task_count": len(rows)}


def formal_coverage(rows: list[dict[str, Any]], *, registered_task_ids: list[str],
                    manifest_sha256: str, events: list[dict[str, Any]],
                    frozen: bool = True, registry_reconciled: bool = True,
                    gaps: list[str] | None = None) -> dict[str, Any]:
    tasks_digest = canonical_sha256(rows)
    ready = bool(frozen and registry_reconciled
                 and sorted(map(str, registered_task_ids)) == sorted(str(r.get("id")) for r in rows)
                 and not (gaps or []))
    return {
        "schema": "adaptive-pi-v1.4.2-formal-coverage",
        "source": "prospective_registered" if ready else "prospective_unready",
        "decision_input_ready": ready,
        "frozen": frozen, "registry_reconciled": registry_reconciled,
        "registered_task_ids": list(registered_task_ids),
        "manifest_sha256": manifest_sha256,
        "input_sha256": tasks_digest,
        "events_sha256": canonical_sha256(events),
        "reducer_version": REDUCER_VERSION,
        "gaps": list(gaps or []),
    }
