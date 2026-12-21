"""v1.4.2 PR-2 re-audit of sealed 047-D data and explicitly authorized local traces.

Public summary alone is never enough to infer per-request categories, G, or
outbound failure feedback. Missing fields are kept explicit.
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import json
from pathlib import Path
from typing import Any

import audit_047d as audit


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


def _raw_events(path: Path) -> list[dict[str, Any]]:
    events = []
    for event in _lines(path):
        kind = event.get("type")
        md = event.get("metadata") or {}
        if kind == "root_request" and event.get("status") == "started":
            events.append({"kind": "dispatching", "at": event.get("startedAt"), "source_ref": f"trace:{event.get('spanId')}"})
        elif kind == "root_inference" and event.get("status") != "running":
            events.append({"kind": "delivery" if md.get("stopReason") == "stop" else "settlement",
                           "at": event.get("endedAt"), "status": event.get("status"),
                           "source_ref": f"trace:{event.get('spanId')}"})
        elif kind == "action":
            tool = md.get("toolName")
            if tool in ("edit", "write") or any(isinstance(w, dict) and w.get("kind") == "file" for w in (md.get("writes") or [])):
                events.append({"kind": "material_edit", "at": event.get("startedAt"),
                               "tool": tool, "status": event.get("status"),
                               "source_ref": f"action:{md.get('toolCallId') or md.get('actionId')}"})
            if tool in ("public_ci",) or any(str(r).startswith("check:") for r in (md.get("evidenceRefs") or [])):
                events.append({"kind": "public_check_action", "at": event.get("startedAt"),
                               "status": event.get("status"), "exit_code": md.get("exitCode"),
                               "source_ref": f"action:{md.get('toolCallId') or md.get('actionId')}"})
        elif kind == "evaluation":
            if md.get("criterionRef") or md.get("checkSource"):
                events.append({"kind": "public_check_result", "at": event.get("startedAt"),
                               "outcome": md.get("outcome"), "status": event.get("status"),
                               "criterion": md.get("criterionRef"),
                               "artifact_digest": md.get("artifactDigest"),
                               "checker_digest": md.get("checkerDigest"),
                               "source_ref": f"evaluation:{md.get('evaluationId')}"})
    return events


def _timeline_for(task: str, condition: str, rounds: Path, prefix_outcome: dict[str, Any]) -> dict[str, Any]:
    prefix_trace = rounds / "prefixes" / task / "trace.jsonl"
    branch_dir = next(iter(sorted((rounds / "cells").glob(f"*-{task}-{condition}"))), Path())
    branch_trace = branch_dir / "trace.jsonl"
    prefix_events = _raw_events(prefix_trace)
    branch_events = _raw_events(branch_trace)
    host = prefix_outcome.get("host") or {}
    freeze_ms = host.get("ended_ms") or (prefix_outcome.get("host") or {}).get("intake_ms")
    events = []
    for event in prefix_events:
        item = dict(event)
        item["origin"] = "prefix"
        if isinstance(event.get("at"), (int, float)) and isinstance(freeze_ms, (int, float)):
            item["relation_to_freeze"] = "before_freeze" if event["at"] < freeze_ms else "at_or_after_freeze"
        else:
            item["relation_to_freeze"] = "unknown"
        events.append(item)
    events.append({"kind": "freeze", "at": freeze_ms,
                   "source_ref": "prefix-host-result:ended_ms",
                   "prefix_hash": (prefix_outcome.get("host") or {}).get("snapshot") and
                   (prefix_outcome.get("host") or {}).get("snapshot", {}).get("prefix_hash"),
                   "relation_to_freeze": "freeze"})
    for event in branch_events:
        item = dict(event)
        item["origin"] = "branch"
        item["relation_to_freeze"] = "after_freeze" if freeze_ms is not None else "unknown"
        events.append(item)
    events.sort(key=lambda e: (e.get("at") if isinstance(e.get("at"), (int, float)) else -1))
    checks = [e for e in events if e.get("kind") == "public_check_result"]
    failed_checks = [e for e in checks if str(e.get("outcome") or e.get("status")).lower() in ("fail", "failed")]
    passed_checks = [e for e in checks if str(e.get("outcome") or e.get("status")).lower() in ("pass", "passed", "completed")]
    # No declared required-suite manifest is stored in the old trace, so G stays unknown.
    return {
        "task": task, "condition": condition,
        "prefix_hash": ((prefix_outcome.get("host") or {}).get("snapshot") or {}).get("prefix_hash"),
        "freeze_ms": freeze_ms,
        "events": events,
        "checks": {
            "first_check": checks[0] if checks else None,
            "passed_checks": len(passed_checks), "failed_checks": len(failed_checks),
            "g_status": "unknown",
            "g_reason": "declared_required_suite_manifest_not_present_in_archived_trace",
            "c_not_moved": True,
        },
        "modifications_after_freeze": sum(1 for e in events if e.get("kind") == "material_edit"
                                          and e.get("relation_to_freeze") == "after_freeze"),
        "hidden_outcome_sidecar": "not_in_trace",
        "unresolved": ["exact semantic requirement coverage", "whether passed public check was a declared full suite",
                       "request payload bytes / serialization cost"],
    }


def reaudit(summary: Path, rounds: Path, out_dir: Path) -> dict[str, Any]:
    audit_data, suffix_rows, pair_rows = audit.audit_local(summary, rounds)
    audit.write_outputs(out_dir, audit_data, suffix_rows, pair_rows)
    # Request-level audit with clock anomalies and explicit missing fields.
    fields = ["task", "condition", "request_index", "attempt_id", "inference_span_hash", "resource",
              "control_version", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens",
              "noncached_io", "usage_source", "time_source", "started_at", "ended_at", "duration_ms",
              "clock_status", "missing_usage", "missing_reason", "category", "action_kinds"]
    with (out_dir / "request-audit.csv").open("w", newline="", encoding="utf-8") as handle:
        writer = csv.DictWriter(handle, fieldnames=fields)
        writer.writeheader()
        for row in suffix_rows:
            writer.writerow({k: row.get(k) for k in fields})
    # First-request decomposition using local trace components.
    triggered = {}
    for pair in pair_rows:
        if pair.get("triggered"):
            triggered[pair["task"]] = pair
    first_breakdown = []
    delta_totals = {"uncached_input": 0, "output": 0, "cache_write": 0, "first_total": 0}
    for task, pair in sorted(triggered.items()):
        firsts = {}
        for condition in ("D-A", "D-F"):
            row = next((r for r in suffix_rows if r["task"] == task and r["condition"] == condition
                        and r["request_index"] == 1), None)
            if not row:
                firsts[condition] = None
                continue
            firsts[condition] = {
                "input_tokens": row.get("input_tokens"), "output_tokens": row.get("output_tokens"),
                "cache_write_tokens": row.get("cache_write_tokens"), "cache_read_tokens": row.get("cache_read_tokens"),
                "noncached_io": row.get("noncached_io"), "missing_usage": row.get("missing_usage"),
                "attempt_id": row.get("attempt_id"), "usage_source": row.get("usage_source"),
            }
        a = firsts.get("D-A") or {}
        f = firsts.get("D-F") or {}
        if None in (a.get("noncached_io"), f.get("noncached_io")):
            entry = {"task": task, "first": firsts, "delta": None, "reason": "missing_first_request_usage"}
        else:
            delta_input = (f.get("input_tokens") or 0) - (a.get("input_tokens") or 0)
            delta_output = (f.get("output_tokens") or 0) - (a.get("output_tokens") or 0)
            delta_write = (f.get("cache_write_tokens") or 0) - (a.get("cache_write_tokens") or 0)
            delta_total = f["noncached_io"] - a["noncached_io"]
            identity_ok = delta_input + delta_output + delta_write == delta_total
            entry = {
                "task": task, "first": firsts,
                "delta": {"uncached_input": delta_input, "output": delta_output,
                          "cache_write": delta_write, "first_total": delta_total,
                          "identity_holds": identity_ok,
                          "cache_read_delta": (f.get("cache_read_tokens") or 0) - (a.get("cache_read_tokens") or 0)},
                "interpretation": "Cannot separate tokenizer, provider serialization and history replay from counters alone.",
            }
            delta_totals["uncached_input"] += delta_input
            delta_totals["output"] += delta_output
            delta_totals["cache_write"] += delta_write
            delta_totals["first_total"] += delta_total
        first_breakdown.append(entry)
    later_delta = 0
    for pair in triggered.values():
        if isinstance(pair.get("suffix_A_strong_io"), int) and isinstance(pair.get("suffix_F_flash_io"), int):
            # First request subtracted via known first breakdown.
            pass
    if triggered:
        # later delta = total suffix delta - first delta; compute from rows.
        total_first = delta_totals["first_total"]
        total_suffix_a = sum(p.get("suffix_A_strong_io") or 0 for p in triggered.values())
        total_suffix_f = sum(p.get("suffix_F_flash_io") or 0 for p in triggered.values())
        later_delta = (total_suffix_f - total_suffix_a) - total_first
    (out_dir / "first-request-breakdown.json").write_text(json.dumps({
        "batch": "047-D", "source": "local_trace_audit",
        "rows": first_breakdown, "totals": {**delta_totals, "later_delta": later_delta,
                                            "unified_delta": delta_totals["first_total"] + later_delta},
        "unknowns": ["actual outbound payload bytes", "semantic history duplication",
                     "tokenizer equivalence across Astra and Flash", "provider cache reset attribution"],
    }, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    # Evidence timeline for the four triggered branches + workqueue sidecar.
    timeline_rows = []
    for task in sorted(triggered):
        prefix_outcome_path = rounds / "prefixes" / task / "prefix-outcome.json"
        prefix_outcome = json.loads(prefix_outcome_path.read_text(encoding="utf-8")) if prefix_outcome_path.exists() else {}
        for condition in ("D-A", "D-F"):
            timeline_rows.append(_timeline_for(task, condition, rounds, prefix_outcome))
    wq_prefix = rounds / "prefixes" / "new_multimodule_2" / "prefix-outcome.json"
    wq_outcome = json.loads(wq_prefix.read_text(encoding="utf-8")) if wq_prefix.exists() else {}
    wq_timeline = _timeline_for("new_multimodule_2", "untiggered_common", rounds, wq_outcome)
    wq_timeline["g_reason"] = "public check observed but declared required suite not present in archived trace"
    timeline_rows.append(wq_timeline)
    (out_dir / "evidence-timeline.jsonl").write_text(
        "".join(json.dumps(row, sort_keys=True, ensure_ascii=False) + "\n" for row in timeline_rows), encoding="utf-8")
    # Markdown report with explicit evidence levels and errata.
    clock_counts = {
        "negative": sum(1 for r in suffix_rows if isinstance(r.get("duration_ms"), (int, float)) and r["duration_ms"] < 0),
        "zero": sum(1 for r in suffix_rows if isinstance(r.get("duration_ms"), (int, float)) and r["duration_ms"] == 0),
        "positive": sum(1 for r in suffix_rows if isinstance(r.get("duration_ms"), (int, float)) and r["duration_ms"] > 0),
    }
    report = [
        "# v1.4.2 PR-2 · 047-D 重新核算", "",
        f"公开汇总核对：路径 A 强 I+O {audit_data.get('path_A_strong_io')}，路径 F 强 I+O {audit_data.get('path_F_strong_io')}，"
        f"F Flash {audit_data.get('path_F_flash_io')}，触发配对 {audit_data.get('triggered_pairs')}，"
        f"物理汇总引用 {audit_data.get('physical_usage')}（公开模式未独立去重）。", "",
        "## 首请求分解（本地只读 trace）", "",
        f"- 合计 Δfirst = {delta_totals['first_total']}（uncached input {delta_totals['uncached_input']}, "
        f"output {delta_totals['output']}, cache_write {delta_totals['cache_write']}）；Δlater = {later_delta}；"
        f"统一 Δ={delta_totals['first_total'] + later_delta}。",
        "- 输入输出分解见 `first-request-breakdown.json`；没有实际出站字节能进一步分离 tokenizer、序列化和历史重放，保持 unknown。", "",
        "## 时间与证据", "",
        f"- 本地逐请求 trace 的 old-clock 指纹：negative={clock_counts['negative']}, zero={clock_counts['zero']}, positive={clock_counts['positive']}；"
        "负时长保留为 `invalid_order`，相等标 `resolution_limited`，不取绝对值或补 1ms。",
        "- 四条触发分支的 E/C/freeze/后续修改/交付偏序见 `evidence-timeline.jsonl`；旧 trace 没有声明必需套件清单，因此 G 保持 unknown，"
        "不能用隔离验收通过替代 G。",
        "- `workqueue-review.md` 已移除旧审计对题名/隐藏错误的硬编码；公开失败未进入后续请求的证据缺失时标 unknown。", "",
        "## 无法恢复项", "",
        "- 原始用户/工具正文与最终出站字节不在公开档案，未重建；",
        "- 工作树前后版本和隐藏验收细项仅在授权私有环境，公开报告只保留脱敏状态；",
        "- 失败尝试与主尝试分列，不把失败重试耗用混入成功部署路径。", "",
    ]
    (out_dir / "audit-report.md").write_text("\n".join(report) + "\n", encoding="utf-8")
    return {"audit": audit_data, "suffix_rows": len(suffix_rows), "pair_rows": pair_rows,
            "first_breakdown": first_breakdown, "timeline_rows": len(timeline_rows)}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--summary", type=Path, required=True)
    parser.add_argument("--rounds", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    result = reaudit(args.summary, args.rounds, args.out)
    print(json.dumps({"suffix_rows": result["suffix_rows"], "pair_rows": result["pair_rows"],
                      "first_breakdown": result["first_breakdown"]}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
