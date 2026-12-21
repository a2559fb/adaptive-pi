"""Passive v1.4 D0-B natural-session collector.

Reads local Pi session JSONL metadata only; never prints prompts, file contents,
paths, tool arguments or credentials. Outputs anonymized task/boundary records.
"""
from __future__ import annotations

import argparse
import collections
import datetime
import hashlib
import json
import os
import time
from pathlib import Path

STRONG = "gpt-6.3-astra"


def sha(value: str, length: int = 12) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()[:length]


def parse_session(path: Path) -> dict | None:
    try:
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
        events = [json.loads(line) for line in lines if line.strip()]
    except (OSError, ValueError):
        return None
    session_meta = next((e for e in events if e.get("type") == "session"), {})
    cwd = session_meta.get("cwd") or "unknown"
    session_id = session_meta.get("id") or path.stem
    model = None
    thinking = None
    for event in events:
        if event.get("type") == "model_change":
            model = (event.get("provider"), event.get("modelId"))
        elif event.get("type") == "thinking_level_change":
            thinking = event.get("thinkingLevel")
    messages = []
    first_user_ts = None
    for event in events:
        if event.get("type") != "message":
            continue
        msg = event.get("message") or {}
        role = msg.get("role")
        ts = event.get("timestamp")
        if role == "user" and first_user_ts is None:
            first_user_ts = ts
        if role == "assistant":
            provider = msg.get("provider")
            model_id = msg.get("model")
            thinking_level = msg.get("thinkingLevel") or msg.get("providerThinkingLevel")
            if thinking_level:
                thinking = thinking_level
            usage = msg.get("usage") or {}
            inp = usage.get("input")
            out = usage.get("output")
            cache_write = usage.get("cacheWrite") or 0
            cache_read = usage.get("cacheRead") or 0
            known = isinstance(inp, (int, float)) and isinstance(out, (int, float))
            strong_io = (int(inp) + int(out) + int(cache_write or 0)) if known and model_id == STRONG else 0
            messages.append({"role": "assistant", "ts": ts, "provider": provider, "model": model_id,
                             "thinking": thinking_level, "known_usage": known,
                             "strong_io": strong_io, "cache_read": cache_read,
                             "stop_reason": msg.get("stopReason")})
        elif role == "toolResult":
            messages.append({"role": "toolResult", "ts": ts, "tool": msg.get("toolName"),
                             "is_error": bool(msg.get("isError"))})
    if first_user_ts is None or not messages:
        return None
    assistant_models = collections.Counter(
        (m.get("provider"), m.get("model")) for m in messages if m["role"] == "assistant")
    assistant_thinking = collections.Counter(
        m.get("thinking") for m in messages if m["role"] == "assistant" and m.get("thinking"))
    all_assistants_strong = all(m.get("model") == STRONG for m in messages if m["role"] == "assistant")
    all_low = all(m.get("thinking") == "low" for m in messages if m["role"] == "assistant" and m.get("thinking"))
    initial_strong = model is not None and model[1] == STRONG and (model[0] in ("openai-codex", "openai"))
    initial_low = thinking == "low"
    primary = bool(initial_strong and initial_low and all_assistants_strong and all_low)
    if primary:
        queue = "primary"
    elif all_assistants_strong and not all_low:
        queue = "other_effort"
    elif len(assistant_models) == 1 and next(iter(assistant_models))[1] == "deepseek-flash":
        queue = "flash_only"
    else:
        queue = "mixed"
    known_all = all(m.get("known_usage") for m in messages if m["role"] == "assistant")
    total_strong_io = sum(m.get("strong_io", 0) for m in messages if m["role"] == "assistant")
    # Quiet boundary after a contiguous toolResult run, before next assistant/user event.
    def ts_ms(value):
        if not value:
            return None
        try:
            return int(datetime.datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp() * 1000)
        except ValueError:
            return None
    start_ms = ts_ms(first_user_ts)
    last_ms = max((ts_ms(m.get("ts")) or 0) for m in messages)
    boundaries = []
    material = False
    edit_seen_at = None
    for index, msg in enumerate(messages):
        if msg["role"] == "toolResult":
            if msg.get("tool") in ("edit", "write") and not msg.get("is_error"):
                material = True
                if edit_seen_at is None:
                    edit_seen_at = msg.get("ts")
            next_msg = messages[index + 1] if index + 1 < len(messages) else None
            if next_msg is not None and next_msg["role"] == "toolResult":
                continue
            ts = msg.get("ts")
            if not ts:
                continue
            end_ms = ts_ms(ts)
            elapsed = None if end_ms is None or start_ms is None else max(0, end_ms - start_ms)
            prefix_known = all(m.get("known_usage") for m in messages[:index + 1] if m["role"] == "assistant")
            prefix_io = sum(m.get("strong_io", 0) for m in messages[:index + 1] if m["role"] == "assistant")
            remaining = total_strong_io - prefix_io if known_all and prefix_known else None
            boundaries.append({"boundary_index": len(boundaries) + 1, "elapsed_ms": elapsed,
                               "persistent_material_edit": material,
                               "observed_remaining_strong_io": remaining,
                               "eligibility": "unknown" if remaining is not None else "unknown",
                               "quiet_observed": True})
    anchors = {}
    def pick_window(require_edit):
        for b in boundaries:
            if b["elapsed_ms"] is not None and 60000 <= b["elapsed_ms"] <= 90000 and (not require_edit or b["persistent_material_edit"]):
                return b["observed_remaining_strong_io"]
        return None
    t_val = pick_window(False)
    t_plus_val = pick_window(True)
    e_val = next((b["observed_remaining_strong_io"] for b in boundaries
                  if b["persistent_material_edit"]), None)
    anchors["T_plus"] = {"observed": t_val, "eligible": [0, t_plus_val] if t_plus_val is not None else None,
                         "reason": "window_quiet_boundary" if t_val is not None else "no_window_boundary"}
    anchors["E"] = {"observed": e_val, "eligible": [0, e_val] if e_val is not None else None,
                    "reason": "first_persistent_edit_boundary" if e_val is not None else "no_edit_boundary"}
    anchors["C"] = {"kind": "unknown", "reason": "public_check_boundary_unavailable", "evidence_ref": None,
                    "observed": None, "eligible": None}
    anchors["G"] = {"kind": "unknown", "reason": "declared_public_suite_unavailable", "evidence_ref": None,
                    "observed": None, "eligible": None}
    mtime = path.stat().st_mtime
    censored = (time.time() - mtime) < 120
    return {
        "id": "task-" + sha(session_id), "project": "p-" + sha(cwd, 8),
        "family": "unknown", "risk": "unknown", "primary_queue": primary, "queue": queue,
        "model": next(iter(assistant_models), [None, None])[1] if len(assistant_models) == 1 else "mixed",
        "thinking": next(iter(assistant_thinking), None) if len(assistant_thinking) == 1 else "mixed",
        "duration_ms": max(0, last_ms - start_ms) if start_ms is not None else None,
        "strong_io": total_strong_io if known_all else None,
        "strong_io_interval": [total_strong_io, total_strong_io] if known_all else None,
        "known_usage": known_all, "right_censored": censored,
        "outcome": "censored" if censored else "observed_terminal",
        "boundaries": boundaries, "anchors": anchors,
        "source": "archive",
        "coverage_notes": ["prompt_and_paths_not_exported", "worktree_digest_unavailable",
                           "public_check_id_unavailable", "per_request_timing_reconstructed_from_messages"],
    }


def collect(session_root: Path) -> list[dict]:
    rows = []
    if not session_root.exists():
        return rows
    for path in sorted(session_root.glob("*/*.jsonl")):
        parsed = parse_session(path)
        if parsed:
            rows.append(parsed)
    return rows


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sessions", type=Path, default=Path.home() / ".pi/agent/sessions")
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    rows = collect(args.sessions)
    args.out.mkdir(parents=True, exist_ok=True)
    primary_count = sum(1 for r in rows if r["primary_queue"])
    summary = {
        "schema": "adaptive-pi-v1.4-d0b-descriptive-v1",
        "source": "archive",
        "private_metadata_only": True,
        "sessions_scanned": len(rows),
        "primary_tasks": primary_count,
        "queues": dict(collections.Counter(r["queue"] for r in rows)),
        "right_censored": sum(1 for r in rows if r["right_censored"]),
        "decision_input_ready": False,
        "hold_reason": "archive_source_not_prospective",
        "source_limits": ["archive sessions only", "no prospective registration", "no frozen cohort manifest"],
        "missing_fields": ["worktree_digest", "checker_version", "public_check_id",
                           "per_request_usage", "quiet_boundary_confirmation"],
        "min_primary_tasks_for_decision": 20,
        "primary_task_shortfall": max(0, 20 - primary_count),
        "description_only": "archive scan cannot authorise selection regardless of primary task count",
    }
    (args.out / "secondary-tasks.jsonl").write_text(
        "".join(json.dumps(r, sort_keys=True, ensure_ascii=False) + "\n" for r in rows), encoding="utf-8")
    primary = [r for r in rows if r["primary_queue"]]
    (args.out / "tasks.jsonl").write_text(
        "".join(json.dumps(r, sort_keys=True, ensure_ascii=False) + "\n" for r in primary), encoding="utf-8")
    (args.out / "coverage.json").write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(summary, ensure_ascii=False))


if __name__ == "__main__":
    main()
