"""Offline v1.4.3.1 formal-entry matrix.

Uses synthetic toy traces only. Test-only batches use an explicitly labelled
local registry and are never publishable as real prospective data.
"""
from __future__ import annotations

import argparse
import copy
import hashlib
import json
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

import adaptive_pi_v143_checks as checks
import v14_profile as profile
import v142_reduce as reducer

ASTRA = "openai-codex/gpt-6.3-astra"


def events_for(mode: str, source: str | None = "prospective") -> list[dict[str, Any]]:
    events: list[dict[str, Any]] = []
    for i in range(20):
        task_events = copy.deepcopy(checks.trace(i, mode))
        for event in task_events:
            if event.get("eventKind") == "task_open" and source is not None:
                event["source"] = source
        events.extend(task_events)
    return events


def write_batch(root: Path, events: list[dict[str, Any]], *, mode: str = "control",
                test_only: bool = True, batch_patch: dict[str, Any] | None = None) -> Path:
    root.mkdir(parents=True, exist_ok=True)
    ledger_id = "v1431-test-only-ledger"
    manifest_sha = profile.file_sha256(profile.MANIFEST)
    rows, _, _ = reducer.reduce_events(events, cutoff_ms=5000)
    registry = []
    for row in rows:
        registry.append({
            "ledger_id": ledger_id, "task_id": row["id"], "batch_id": f"test-{mode}",
            "source": row["source"], "initial_resource": row["model"],
            "initial_effort": row["effort"], "project": row["project"],
            "queue": "primary" if row["primary_queue"] else "descriptive",
            "registered_at": "2026-12-21T00:00:00Z", "manifest_sha256": manifest_sha,
        })
    # Test-only registry intentionally includes all rows (including unsuitable
    # ones) so the formal gate itself must reject flash/high/mixed/unknown.
    (root / "events.jsonl").write_text(
        "".join(json.dumps(event, sort_keys=True) + "\n" for event in events), encoding="utf-8")
    (root / "registry.jsonl").write_text(
        "".join(json.dumps(item, sort_keys=True) + "\n" for item in registry), encoding="utf-8")
    digest = lambda name: hashlib.sha256((root / name).read_bytes()).hexdigest()
    close = {"closed": True, "event_count": len(events), "dropped": 0, "errors": 0,
             "events_sha256": digest("events.jsonl"), "cutoff_ms": 5000}
    (root / "close.json").write_text(json.dumps(close, sort_keys=True) + "\n", encoding="utf-8")
    batch = {
        "schema": "adaptive-pi-v1.4.3.1-batch-1", "batch_id": f"test-{mode}",
        "manifest_sha256": manifest_sha, "allowed_projects": ["p0", "p1"],
        "allowed_resources": [ASTRA, "USTC/deepseek-flash"],
        "event_schema": "adaptive-pi-v1.4.2-events-1",
        "reducer_version": reducer.REDUCER_VERSION, "test_only": test_only,
        "registration_ledger_id": ledger_id,
        "registry_sha256": digest("registry.jsonl"), "events_sha256": digest("events.jsonl"),
        "close_sha256": digest("close.json"),
        "started_at": "2026-12-21T00:00:00Z", "ended_at": "2026-12-21T01:00:00Z",
    }
    if batch_patch:
        batch.update(batch_patch)
    (root / "batch.json").write_text(json.dumps(batch, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    return root


def summary_decision(result: dict[str, Any]) -> dict[str, Any]:
    decision = result.get("decision", {})
    return {
        "decision": decision.get("decision"),
        "reason": decision.get("reason"),
        "reason_codes": decision.get("reason_codes", result.get("reasons", [])),
        "test_only": decision.get("test_only", result.get("test_only")),
        "verification_level": decision.get("verification_level", result.get("verification_level")),
    }


def build() -> dict[str, Any]:
    control_events = events_for("control")
    rows, _, summary = reducer.reduce_events(control_events, cutoff_ms=5000)
    cov = reducer.formal_coverage(
        rows, registered_task_ids=[row["id"] for row in rows],
        manifest_sha256=profile.file_sha256(profile.MANIFEST), events=control_events,
        frozen=True, registry_reconciled=True,
        registration_ledger_id="self-asserted", gaps=summary["gaps"])
    cases: dict[str, Any] = {
        "pure_calculation": {
            "decision": profile.decide_routes(rows)["decision"],
            "strong_total": sum(row["strong_io"] for row in rows),
            "finish_total": sum(row["finish"]["io"] for row in rows),
        },
        "resource_buckets": {},
        "self_asserted_direct": {
            "decision": profile.profile_tasks(rows, coverage=cov)["decision"]["decision"],
            "reason": profile.profile_tasks(rows, coverage=cov)["decision"]["reason"],
        },
    }
    for mode in ("flash", "high", "mixed"):
        mode_events = events_for(mode)
        mode_rows, _, _ = reducer.reduce_events(mode_events, cutoff_ms=5000)
        cases["resource_buckets"][mode] = {
            "strong_io": sum(row["strong_io"] for row in mode_rows),
            "flash_io": sum(row["flash_io"] for row in mode_rows),
            "primary_queue_tasks": sum(1 for row in mode_rows if row["primary_queue"]),
        }
    with tempfile.TemporaryDirectory() as tmp:
        base = Path(tmp)
        good = write_batch(base / "control", control_events, mode="control")
        pos_test = profile.verify_formal_batch(good, mode="test")
        pos_prod = profile.verify_formal_batch(good, mode="production")
        cases["independent_test_registration"] = {
            "test_entry": summary_decision(pos_test),
            "production_entry": summary_decision(pos_prod),
        }
        # Direct vs CLI parity on the production refusal.
        cli_out = base / "cli-prod"
        subprocess.run([sys.executable, "-B", "tools/v14_profile.py", "profile",
                        "--batch-dir", str(good), "--out", str(cli_out)],
                       check=True, capture_output=True, text=True)
        cli_decision = json.loads((cli_out / "decision.json").read_text())
        cases["independent_test_registration"]["cli_production_entry"] = {
            "decision": cli_decision.get("decision"), "reason": cli_decision.get("reason"),
            "matches_direct": cli_decision.get("decision") == pos_prod["decision"]["decision"]
            and cli_decision.get("reason") == pos_prod["decision"]["reason"],
        }
        mutations = {
            "no_ledger": {"registration_ledger_id": None},
            "bad_manifest": {"manifest_sha256": "x"},
            "bad_version": {"reducer_version": "unknown"},
            "bad_schema": {"event_schema": "unknown"},
            "no_events_hash": {"events_sha256": None},
            "test_only_flag_dropped": {"test_only": False},
        }
        damage = {}
        for name, patch in mutations.items():
            mutated = write_batch(base / name, control_events, mode=f"control-{name}", batch_patch=patch)
            got = profile.verify_formal_batch(mutated, mode="test")
            damage[name] = summary_decision(got)
        cases["credential_damage"] = damage
        # Tail gap and duplicate registry entries.
        gap_events = control_events + [{
            "schemaVersion": "adaptive-pi-v1.4.2-events-1", "runId": "toy", "taskId": "t00",
            "branchId": "root", "seq": 99, "clockDomain": "mock", "monotonicMs": 99999,
            "eventKind": "gap", "gapReason": "missing_tail",
        }]
        gap_batch = write_batch(base / "tail_gap", gap_events, mode="tail_gap")
        cases["credential_damage"]["tail_gap"] = summary_decision(
            profile.verify_formal_batch(gap_batch, mode="test"))
        # Modes that are unsuitable for the formal main queue.
        unsuitable = {}
        for mode in ("flash", "high", "mixed"):
            batch = write_batch(base / f"mode-{mode}", events_for(mode), mode=mode)
            got = profile.verify_formal_batch(batch, mode="test")
            unsuitable[mode] = summary_decision(got)
        unknown_batch = write_batch(base / "unknown-source",
                                    events_for("control", source=None), mode="unknown")
        unsuitable["unknown_source"] = summary_decision(
            profile.verify_formal_batch(unknown_batch, mode="test"))
        cases["unsuitable_formal_batches"] = unsuitable
    return {
        "batch": "v1.4.3.1-formal-matrix", "schema": "adaptive-pi-v1.4.3.1-formal-matrix-1",
        "test_only": True, "online_requests": 0, "production_default_change": False,
        "cases": cases,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    result = build()
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(result, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(json.dumps(result["cases"]["independent_test_registration"], indent=2, ensure_ascii=False))
    print({k: v.get("decision") or v.get("reason") for k, v in result["cases"]["credential_damage"].items()})
    print({k: v.get("decision") for k, v in result["cases"]["unsuitable_formal_batches"].items()})


if __name__ == "__main__":
    main()
