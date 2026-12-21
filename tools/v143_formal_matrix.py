"""Offline 20-task acceptance matrix for v1.4.3 formal/main-queue gates.

All rows are synthetic toy traces. The optional `test_registration` view uses
an explicitly test-only local ledger and is never publishable as real data.
"""
from __future__ import annotations

import argparse
import copy
import json
from pathlib import Path
from typing import Any

import adaptive_pi_v143_checks as checks
import v14_profile as profile
import v142_reduce as reducer


def build(mode: str, n: int = 20, source: str | None = "prospective") -> list[dict[str, Any]]:
    events: list[dict[str, Any]] = []
    for i in range(n):
        task_events = copy.deepcopy(checks.trace(i, mode))
        if source is not None:
            for event in task_events:
                if event.get("eventKind") == "task_open":
                    event["source"] = source
        events.extend(task_events)
    return events


def evaluate(mode: str, source: str | None = "prospective") -> dict[str, Any]:
    events = build(mode, source=source)
    rows, _reports, summary = reducer.reduce_events(events, cutoff_ms=5000)
    ids = [row["id"] for row in rows]
    manifest_sha = profile.file_sha256(profile.MANIFEST)
    unregistered_cov = reducer.formal_coverage(
        rows, registered_task_ids=ids, manifest_sha256=manifest_sha,
        events=events, gaps=summary["gaps"])
    unregistered = profile.profile_tasks(rows, coverage=unregistered_cov, incidents=summary["incidents"])["decision"]
    test_cov = reducer.formal_coverage(
        rows, registered_task_ids=ids, manifest_sha256=manifest_sha,
        events=events, gaps=summary["gaps"], frozen=True, registry_reconciled=True,
        registration_ledger_id=f"v143-test-only-{mode}")
    test = profile.profile_tasks(rows, coverage=test_cov, incidents=summary["incidents"])["decision"]
    forged = dict(test_cov, decision_input_ready=True, source="prospective_registered")
    forged_decision = profile.profile_tasks(rows, coverage=forged, incidents=summary["incidents"])["decision"]
    withdrawn_cov = reducer.formal_coverage(
        rows, registered_task_ids=ids, manifest_sha256=manifest_sha,
        events=events, gaps=summary["gaps"], frozen=False, registry_reconciled=True,
        registration_ledger_id=f"v143-test-only-{mode}")
    withdrawn = profile.profile_tasks(rows, coverage=withdrawn_cov, incidents=summary["incidents"])["decision"]
    return {
        "mode": mode, "tasks": len(rows), "event_count": len(events),
        "source": rows[0]["source"] if rows else None,
        "primary_queue_tasks": sum(1 for row in rows if row.get("primary_queue")),
        "strong_io_total": sum(int(row["strong_io"] or 0) for row in rows),
        "flash_io_total": sum(int(row["flash_io"] or 0) for row in rows),
        "gaps": summary["gaps"], "test_only_registration": True,
        "unregistered": unregistered,
        "test_registration": test,
        "forged_ready_coverage_decision": forged_decision,
        "withdrawn_frozen_decision": withdrawn,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    result = {
        "batch": "v1.4.3-formal-matrix", "schema": "adaptive-pi-v1.4.3-formal-matrix-1",
        "test_only": True, "online_requests": 0, "production_default_change": False,
        "cases": {mode: evaluate(mode) for mode in ("flash", "high", "mixed", "control")},
        "unknown_source_control": evaluate("control", source=None),
    }
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(result, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    for mode, case in result["cases"].items():
        print(mode, case["strong_io_total"], case["flash_io_total"], case["primary_queue_tasks"],
              case["unregistered"]["decision"], case["test_registration"]["decision"],
              case["forged_ready_coverage_decision"]["decision"])


if __name__ == "__main__":
    main()
