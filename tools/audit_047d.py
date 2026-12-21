"""Read-only audit of v1.4 047-D public summary and optional local trace audit.

No provider calls. Public mode never reads private traces. Local mode only
reads explicitly supplied trace directories and emits bounded metadata.
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import json
from pathlib import Path
from typing import Any

ASTRA = "openai-codex/gpt-6.3-astra"
FLASH = "USTC/deepseek-flash"


def _digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def load_summary(path: Path) -> dict[str, Any]:
    data = json.loads(path.read_text(encoding="utf-8"))
    rows = data.get("rows", [])
    ix = {(r["task"], r["condition"]): r for r in rows}
    tasks = sorted({r["task"] for r in rows})
    if len(ix) != len(rows) or len(tasks) != 6:
        raise ValueError("047-D row integrity")
    return data


def audit_public(path: Path) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    data = load_summary(path)
    rows = data["rows"]
    ix = {(r["task"], r["condition"]): r for r in rows}
    tasks = sorted({r["task"] for r in rows})
    a_total = f_total = flash = n = solved = a_pass = f_pass = 0
    suffix_rows: list[dict[str, Any]] = []
    for task in tasks:
        try:
            a, f = [ix[task, k] for k in ("D-A", "D-F")]
        except KeyError as error:
            raise ValueError(f"missing 047-D row: {error}") from error
        if a["missing_usage"] or f["missing_usage"] or a["triggered"] != f["triggered"]:
            raise ValueError(task)
        if a["triggered"]:
            n += 1
            if (not a["prefix_hash"] or a["prefix_hash"] != f["prefix_hash"]
                    or a["cut_artifact_pass"] != f["cut_artifact_pass"]):
                raise ValueError(task)
            solved += int(a["cut_artifact_pass"] is True)
        elif a["usage"] != f["usage"] or a["cut_artifact_pass"] is not None or f["cut_artifact_pass"] is not None:
            raise ValueError(task)
        a_total += a["strong_io"]
        f_total += f["strong_io"]
        flash += f["flash_io"]
        a_pass += a["on_time_pass"]
        f_pass += f["on_time_pass"]
        suffix_rows.append({
            "task": task, "triggered": a["triggered"],
            "cut_artifact_pass": a.get("cut_artifact_pass"),
            "path_A_strong_io": a["strong_io"], "path_F_strong_io": f["strong_io"],
            "path_F_flash_io": f["flash_io"],
            "path_A_wall_ms": a["wall_ms"] if a["wall_ms"] is not None else a.get("prefix_elapsed_ms"),
            "path_F_wall_ms": f["wall_ms"] if f["wall_ms"] is not None else f.get("prefix_elapsed_ms"),
            "suffix_A_strong_io": None, "suffix_F_flash_io": f["flash_io"] if a["triggered"] else None,
            "suffix_A_category": "unknown_without_local_trace",
            "suffix_F_category": "unknown_without_local_trace",
        })
    public = {
        "batch": "047-D", "source": "public_summary", "summary_sha256": _digest(path),
        "rows_ok": True, "tasks": len(tasks), "triggered_pairs": n, "cut_artifact_pass_count": solved,
        "path_A_strong_io": a_total, "path_F_strong_io": f_total, "path_F_flash_io": flash,
        "A_on_time_pass": a_pass, "F_on_time_pass": f_pass,
        "physical_usage": data.get("physical_usage"),
        "suffix_audit": "unavailable in public mode without local prefix branch split",
        "path_savings": None if a_total <= 0 else round(1 - f_total / a_total, 6),
        "decision": data.get("decision"), "production_default_change": False,
    }
    return public, suffix_rows


def _lines(path: Path) -> list[dict[str, Any]]:
    if not path.exists():
        return []
    out = []
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        try:
            out.append(json.loads(line))
        except ValueError:
            pass
    return out


def _noncached(usage: dict[str, Any] | None) -> int | None:
    if not usage:
        return None
    if usage.get("inputTokens") is None or usage.get("outputTokens") is None:
        return None
    return int(usage.get("inputTokens") or 0) + int(usage.get("outputTokens") or 0) + int(usage.get("cacheWriteTokens") or 0)


def parse_trace_segments(path: Path) -> list[dict[str, Any]]:
    segments: list[dict[str, Any]] = []
    current: dict[str, Any] | None = None
    for event in _lines(path):
        kind = event.get("type")
        if kind == "root_request" and event.get("status") == "started":
            current = {"started_at": event.get("startedAt"), "resource": event.get("resourceId"),
                       "actions": [], "evaluations": [], "inference": None}
            segments.append(current)
        elif kind == "root_inference" and event.get("status") != "running":
            if current is None or current.get("inference") is not None:
                current = {"started_at": event.get("startedAt"), "resource": event.get("resourceId"),
                           "actions": [], "evaluations": [], "inference": None}
                segments.append(current)
            current["inference"] = event
        elif kind == "action" and current is not None:
            current["actions"].append(event)
        elif kind == "evaluation" and current is not None:
            current["evaluations"].append(event)
    return segments


def classify_segment(segment: dict[str, Any], seen_checks: set[tuple], last_check: dict | None) -> tuple[str, str, dict | None]:
    actions = segment.get("actions", [])
    evaluations = segment.get("evaluations", [])
    kinds: set[str] = set()
    evidence_refs: list[str] = []
    for action in actions:
        md = action.get("metadata") or {}
        tool = str(md.get("toolName") or "")
        writes = md.get("writes") or []
        refs = md.get("evidenceRefs") or []
        evidence_refs.extend(str(x) for x in refs)
        if any(isinstance(w, dict) and w.get("kind") == "file" for w in writes) or tool in ("write", "edit"):
            kinds.add("modify")
        if tool in ("public_ci",) or any(str(r).startswith("check:") for r in refs):
            kinds.add("verify")
        if tool in ("read", "grep", "find", "ls", "memory_read", "memory_search", "memory_aggregate"):
            kinds.add("read_explore")
        if md.get("missing") and "untracked_side_effects" in (md.get("missing") or []) and not (
                tool in ("public_ci",) or any(str(r).startswith("check:") for r in refs)):
            kinds.add("unknown")
    for evaluation in evaluations:
        md = evaluation.get("metadata") or {}
        identity = (md.get("criterionRef"), md.get("artifactDigest"), md.get("checkerDigest"))
        if all(identity):
            if identity in seen_checks:
                kinds.add("repeat_verify")
            else:
                kinds.add("verify_after_change" if last_check and last_check != identity else "verify")
                seen_checks.add(identity)
                last_check = identity
    if len(kinds) > 1:
        category = "mixed"
    elif kinds:
        category = next(iter(kinds))
    else:
        stop = ((segment.get("inference") or {}).get("metadata") or {}).get("stopReason")
        category = "delivery" if stop == "stop" else "unknown"
    return category, ",".join(sorted(kinds)) or "none", last_check


def audit_local(path: Path, rounds_dir: Path) -> tuple[dict[str, Any], list[dict[str, Any]], list[dict[str, Any]]]:
    public, public_rows = audit_public(path)
    data = load_summary(path)
    rows = data["rows"]
    ix = {(r["task"], r["condition"]): r for r in rows}
    suffix_rows: list[dict[str, Any]] = []
    pair_rows: list[dict[str, Any]] = []
    coverage: list[dict[str, Any]] = []
    for task in sorted({r["task"] for r in rows}):
        a, f = [ix[task, k] for k in ("D-A", "D-F")]
        if not a.get("triggered"):
            pair_rows.append({"task": task, "triggered": False, "suffix_A_strong_io": 0,
                              "suffix_F_flash_io": 0, "wall_delta_F_minus_A_ms": 0,
                              "prefix_io": None, "category_A": "untriggered_shared_path",
                              "category_F": "untriggered_shared_path"})
            continue
        prefix_outcome = rounds_dir / "prefixes" / task / "prefix-outcome.json"
        prefix = json.loads(prefix_outcome.read_text(encoding="utf-8")) if prefix_outcome.exists() else {}
        prefix_io = (prefix.get("usage") or {}).get("strong_io")
        prefix_elapsed = (prefix.get("host") or {}).get("wall_ms")
        pair = {"task": task, "triggered": True, "prefix_io": prefix_io,
                "prefix_elapsed_ms": prefix_elapsed, "cut_eval": prefix.get("cut_eval")}
        for condition, target in (("D-A", "suffix_A_strong_io"), ("D-F", "suffix_F_flash_io")):
            candidates = sorted((rounds_dir / "cells").glob(f"*-{task}-{condition}"))
            trace = candidates[0] / "trace.jsonl" if candidates else Path()
            segments = parse_trace_segments(trace)
            seen: set[tuple] = set()
            last_check = None
            category_usage: dict[str, int] = {}
            missing_any = False
            for index, segment in enumerate(segments, 1):
                category, kinds, last_check = classify_segment(segment, seen, last_check)
                inference = segment.get("inference") or {}
                usage = inference.get("usage")
                io = _noncached(usage) if isinstance(usage, dict) else None
                if io is None:
                    missing_any = True
                else:
                    category_usage[category] = category_usage.get(category, 0) + io
                md = inference.get("metadata") or {}
                started_at = segment.get("started_at")
                ended_at = inference.get("endedAt")
                if isinstance(started_at, (int, float)) and isinstance(ended_at, (int, float)):
                    clock_status = ("invalid_order" if ended_at < started_at
                                    else "resolution_limited" if ended_at == started_at else "ok")
                    duration = ended_at - started_at
                else:
                    clock_status = "unknown"
                    duration = None
                suffix_rows.append({
                    "task": task, "condition": condition, "request_index": index,
                    "resource": segment.get("resource") or inference.get("resourceId"),
                    "noncached_io": io, "category": category, "action_kinds": kinds,
                    "started_at": started_at, "ended_at": ended_at,
                    "missing_usage": io is None,
                    "attempt_id": "attempt-" + hashlib.sha256(
                        f"{task}:{condition}:{index}:{inference.get('spanId', '')}".encode()).hexdigest()[:12],
                    "inference_span_hash": hashlib.sha256(str(inference.get("spanId", "")).encode()).hexdigest()[:12],
                    "control_version": md.get("controlVersion"),
                    "usage_source": md.get("usageSource"),
                    "input_tokens": usage.get("inputTokens") if isinstance(usage, dict) else None,
                    "output_tokens": usage.get("outputTokens") if isinstance(usage, dict) else None,
                    "cache_read_tokens": usage.get("cacheReadTokens") if isinstance(usage, dict) else None,
                    "cache_write_tokens": usage.get("cacheWriteTokens") if isinstance(usage, dict) else None,
                    "duration_ms": duration, "clock_status": clock_status,
                    "time_source": "trace_root_request_start_to_inference_end",
                    "missing_reason": "missing_input_or_output" if io is None else None,
                })
            total = None if missing_any else sum(category_usage.values())
            pair[target] = total
            pair[f"category_{condition}"] = category_usage
            pair[f"trace_requests_{condition}"] = len(segments)
            coverage.append({"task": task, "condition": condition,
                             "trace_available": bool(segments), "requests": len(segments),
                             "category_usage": category_usage,
                             "categories_sum": total})
        a_wall = a["wall_ms"] if a["wall_ms"] is not None else a.get("prefix_elapsed_ms")
        f_wall = f["wall_ms"] if f["wall_ms"] is not None else f.get("prefix_elapsed_ms")
        if isinstance(a_wall, (int, float)) and isinstance(f_wall, (int, float)):
            pair["wall_delta_F_minus_A_ms"] = round(f_wall - a_wall, 3)
        pair_rows.append(pair)
    # Workqueue review uses local prefix trace when available. Classify only
    # observed facts; isolated hidden results and outbound feedback are explicit gaps.
    wq_trace = rounds_dir / "prefixes" / "new_multimodule_2" / "trace.jsonl"
    wq_segments = parse_trace_segments(wq_trace)
    wq_categories = []
    seen: set[tuple] = set()
    last_check = None
    check_attempted = False
    check_outcomes: list[str] = []
    failure_in_outbound: bool | None = None
    for segment in wq_segments:
        category, kinds, last_check = classify_segment(segment, seen, last_check)
        inference = segment.get("inference") or {}
        usage = inference.get("usage")
        io = _noncached(usage) if isinstance(usage, dict) else None
        wq_categories.append({"category": category, "kinds": kinds, "noncached_io": io,
                              "missing_usage": io is None})
        for action in segment.get("actions", []):
            md = action.get("metadata") or {}
            tool = md.get("toolName")
            if tool in ("public_ci", "bash", "powershell") or any(
                    str(r).startswith("check:") for r in (md.get("evidenceRefs") or [])):
                if tool in ("public_ci",) or any(str(r).startswith("check:") for r in (md.get("evidenceRefs") or [])):
                    check_attempted = True
                    if action.get("status") == "failed" or (md.get("exitCode") not in (None, 0)):
                        check_outcomes.append("fail")
                    elif action.get("status") == "completed":
                        check_outcomes.append("pass")
        for evaluation in segment.get("evaluations", []):
            md = evaluation.get("metadata") or {}
            if md.get("criterionRef") or md.get("checkSource"):
                check_attempted = True
                status = str(md.get("outcome") or evaluation.get("status") or "").lower()
                if status in ("fail", "failed") or md.get("exitCode") not in (None, 0):
                    check_outcomes.append("fail")
                elif status in ("pass", "passed", "completed"):
                    check_outcomes.append("pass")
        metadata = inference.get("metadata") or {}
        for key in ("outbound_contains_failed_check", "failureInOutbound", "failure_in_outbound"):
            if isinstance(metadata.get(key), bool):
                failure_in_outbound = metadata[key]
    if any(o == "fail" for o in check_outcomes):
        check_outcome = "fail"
        suite_current_green: bool | None = False
    elif check_attempted and check_outcomes and all(o == "pass" for o in check_outcomes):
        check_outcome = "pass"
        suite_current_green = None  # no declared required suite in raw trace
    else:
        check_outcome = "unknown" if check_attempted else "unknown"
        suite_current_green = None
    prefix_outcome_path = rounds_dir / "prefixes" / "new_multimodule_2" / "prefix-outcome.json"
    hidden_outcome = "unknown"
    hidden_error_available = False
    if prefix_outcome_path.exists():
        try:
            po = json.loads(prefix_outcome_path.read_text(encoding="utf-8"))
            fe = po.get("final_eval") or {}
            if isinstance(fe.get("hidden_ok"), bool):
                hidden_outcome = "pass" if fe["hidden_ok"] else "fail"
            hidden_error_available = bool(fe.get("hidden_error"))
        except ValueError:
            pass
    workqueue = {
        "task": "new_multimodule_2", "fixture": "m2-workqueue-v1",
        "normal_delivery": bool(ix[("new_multimodule_2", "D-A")].get("normal_delivery")),
        "wall_ms": ix[("new_multimodule_2", "D-A")].get("wall_ms")
        if ix[("new_multimodule_2", "D-A")].get("wall_ms") is not None
        else ix[("new_multimodule_2", "D-A")].get("prefix_elapsed_ms"),
        "strong_io": ix[("new_multimodule_2", "D-A")].get("strong_io"),
        "artifact_pass": ix[("new_multimodule_2", "D-A")].get("artifact_pass"),
        "requests": len(wq_segments), "request_categories": wq_categories,
        "check_attempted": check_attempted, "check_outcome": check_outcome,
        "suite_current_green": suite_current_green,
        "public_checks_green": suite_current_green,
        "failure_in_outbound": failure_in_outbound,
        "visible_feedback_failure": failure_in_outbound,
        "hidden_outcome": hidden_outcome,
        "hidden_error_available_private": hidden_error_available,
        "requirements_gap_evidence": (
            "isolated hidden evaluation failed; event evidence shows no public failure feedback"
            if hidden_outcome == "fail" else "hidden outcome unavailable in provided local input"),
        "review_note": None,
        "cannot_infer": ["whether the model understood a hidden requirement",
                         "whether an untracked shell change occurred",
                         "whether the public suite covered lease fencing semantics",
                         "whether a failed check reached a subsequent outbound request"],
    }
    public.update({"source": "local_trace_audit", "suffix_pairs": pair_rows,
                   "coverage": coverage, "workqueue": workqueue})
    return public, suffix_rows, pair_rows


def write_outputs(out_dir: Path, audit: dict[str, Any], suffix_rows: list[dict[str, Any]],
                  pair_rows: list[dict[str, Any]]) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "audit.json").write_text(json.dumps(audit, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    (out_dir / "coverage.json").write_text(json.dumps({
        "batch": "047-D", "source": audit.get("source"),
        "summary_sha256": audit.get("summary_sha256"),
        "public_fields": {
            "path_ledger": "observed", "physical_aggregate": "observed",
            "per_request_usage": "ambiguous_public_requires_local_trace",
            "check_green_timing": "unavailable_public",
            "workqueue_visible_signal": "unavailable_public",
        },
        "local_trace_available": audit.get("source") == "local_trace_audit",
        "suffix_pairs": pair_rows,
        "coverage": audit.get("coverage", []),
        "workqueue": audit.get("workqueue"),
    }, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    with (out_dir / "suffix-audit.csv").open("w", newline="", encoding="utf-8") as handle:
        fields = ["task", "condition", "request_index", "resource", "noncached_io", "category",
                  "action_kinds", "started_at", "ended_at", "missing_usage"]
        writer = csv.DictWriter(handle, fieldnames=fields)
        writer.writeheader()
        for row in suffix_rows:
            writer.writerow({key: row.get(key) for key in fields})
    if audit.get("source") == "local_trace_audit":
        wq = audit.get("workqueue") or {}
        hidden = wq.get("hidden_outcome")
        if hidden == "fail":
            conclusion = "公开事实未足以阻止交付，隔离验收失败；该题只作公开覆盖不足的陷阱/回归夹具，不计入独立成功样本。"
        elif hidden == "pass":
            conclusion = "隔离验收通过，但公开全绿仍需独立声明的必需套件证据。"
        else:
            conclusion = "隔离验收结果未知；不能从公开 trace 推断隐藏通过或失败。"
        text = [
            "# new_multimodule_2 / workqueue 复盘", "",
            f"- 正常交付：{wq.get('normal_delivery')}；按时/产物通过：{wq.get('artifact_pass')}；强模型 I+O：{wq.get('strong_io')}；时长：{wq.get('wall_ms')} ms。",
            f"- 请求数：{wq.get('requests')}；请求类别：{wq.get('request_categories')}。",
            f"- 公开检查：attempted={wq.get('check_attempted')}；outcome={wq.get('check_outcome')}；suite_current_green={wq.get('suite_current_green')}。",
            f"- 出站失败反馈：failure_in_outbound={wq.get('failure_in_outbound')}（无出站副本时保持 unknown）。",
            f"- 隔离验收旁表：hidden_outcome={hidden}；{wq.get('requirements_gap_evidence')}。",
            "- 不可由现有记录推断：模型是否看见隐藏要求、是否存在未追踪 Shell 修改、公开套件是否覆盖关键语义、失败检查是否进入后续请求。",
            f"- 结论：{conclusion}",
        ]
        (out_dir / "workqueue-review.md").write_text("\n".join(text) + "\n", encoding="utf-8")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=["public", "local"])
    parser.add_argument("--summary", type=Path, required=True)
    parser.add_argument("--rounds", type=Path)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    if args.mode == "public":
        audit, suffix_rows = audit_public(args.summary)
        pair_rows: list[dict[str, Any]] = []
    else:
        if not args.rounds:
            parser.error("local mode requires --rounds")
        audit, suffix_rows, pair_rows = audit_local(args.summary, args.rounds)
    write_outputs(args.out, audit, suffix_rows, pair_rows)
    print(json.dumps({
        "mode": args.mode, "tasks": audit.get("tasks"), "triggered_pairs": audit.get("triggered_pairs"),
        "path_A_strong_io": audit.get("path_A_strong_io"), "path_F_strong_io": audit.get("path_F_strong_io"),
        "path_F_flash_io": audit.get("path_F_flash_io"),
        "suffix_pairs": audit.get("suffix_pairs"),
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
