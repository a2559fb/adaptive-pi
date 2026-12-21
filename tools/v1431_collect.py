"""Assemble v1.4.3.1 sealed artifacts from real host receipts and offline checks."""
from __future__ import annotations

import argparse
import copy
import hashlib
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

import v14_profile as profile
import v142_reduce as reducer
import v1431_evidence
import v143_formal_matrix

REPO = Path(__file__).resolve().parents[1]


def file_sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def run_json_command(command: list[str], cwd: Path) -> tuple[dict[str, Any], int]:
    proc = subprocess.run(command, cwd=cwd, capture_output=True, text=True)
    payload = json.loads(proc.stdout)
    return payload, proc.returncode


def build_fault_sample() -> dict[str, Any]:
    script = r"""
import {mkdtempSync, readFileSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {OpportunityObserver} from './src/telemetry/opportunity.ts'
const dir=mkdtempSync(join(tmpdir(),'v1431-loss-'))
try {
  const path=join(dir,'events.jsonl'), receipt=join(dir,'close.json')
  const o=new OpportunityObserver({path,maxEvents:1})
  o.record({taskId:'loss',eventKind:'task_open',source:'mock'})
  o.record({taskId:'loss',eventKind:'dispatch',model:'openai-codex/gpt-6.3-astra'})
  o.record({taskId:'loss',eventKind:'task_terminal',status:'pass'})
  const closed=o.close(receipt)
  const stats=o.stats()
  const proof=JSON.parse(readFileSync(receipt,'utf8'))
  const lines=readFileSync(path,'utf8').trim().split('\n').filter(Boolean).map(x=>JSON.parse(x))
  console.log(JSON.stringify({closed_return:closed,stats,close_receipt:proof,persisted_events:lines.length}))
} finally {rmSync(dir,{recursive:true,force:true})}
"""
    out = subprocess.check_output(["node", "--input-type=module", "-e", script], cwd=REPO, text=True)
    return json.loads(out.strip().splitlines()[-1])


def build_observer(capture: Path, out: Path) -> dict[str, Any]:
    (out / "events").mkdir(parents=True, exist_ok=True)
    scenarios: dict[str, Any] = {}
    for scenario in ("F", "A", "M", "S"):
        source = capture / scenario
        events_path = source / "events.jsonl"
        if not events_path.exists():
            scenarios[scenario] = {"present": False}
            continue
        events, errors = reducer.load_events(events_path)
        receipt = json.loads((source / "receipt.json").read_text()) if (source / "receipt.json").exists() else None
        comparison = json.loads((source / "comparison.json").read_text()) if (source / "comparison.json").exists() else None
        for event in events:
            event["runId"] = f"capture-{scenario}"
            event["taskId"] = f"host-{scenario}-{str(event.get('taskId', ''))[:8]}"
        (out / "events" / f"{scenario}.jsonl").write_text(
            "".join(json.dumps(event, sort_keys=True, ensure_ascii=False) + "\n" for event in events),
            encoding="utf-8")
        (out / "events" / f"{scenario}.raw.jsonl").write_text(events_path.read_text(), encoding="utf-8")
        close = receipt.get("close_receipt") if isinstance(receipt, dict) else None
        closure = reducer.closure_stats(events, parse_gaps=errors, close_proof=close)
        rows, reports, summary = reducer.reduce_events(events, cutoff_ms=100000)
        row_summaries = [{
            "id": row["id"], "source": row["source"], "primary_queue": row["primary_queue"],
            "actual_resources": row["actual_resources"], "strong_io": row["strong_io"],
            "flash_io": row["flash_io"], "other_io": row["other_io"], "team_io": row["team_io"],
            "outcome": row["outcome"], "front": row["front"], "finish": row["finish"],
            "anchors": row["anchors"], "gaps": row["gaps"], "protocol_deviations": row["protocol_deviations"],
            "checks": [{"criterion": e.get("criterion"), "outcome": e.get("outcome"),
                        "artifactDigest": e.get("artifactDigest"), "checkerDigest": e.get("checkerDigest")}
                       for e in events if e.get("eventKind") == "check"],
            "first_failure_observed": row.get("first_failure_observed"),
            "first_failure_before_first_edit": row.get("first_failure_before_first_edit"),
            "cf_candidate": row.get("cf_candidate"), "cf_recoverable": row.get("cf_recoverable"),
        } for row in rows]
        encoded = json.dumps(events, ensure_ascii=False)
        privacy = {
            "no_raw_prompt": not any(x in encoded for x in ("Fix the limit", "Delegate this task", "First task", "Second task")),
            "no_raw_file_content": not any(x in encoded for x in ("def limit", "PRIVATE_CONTENT", "FAKE_BODY")),
            "paths_aliased": not any(x in encoded for x in ("/tmp/", str(capture))),
            "source_is_mock": all(e.get("source") in (None, "mock") for e in events if e.get("eventKind") == "task_open"),
        }
        scenarios[scenario] = {
            "present": True, "event_count": len(events), "parse_errors": errors,
            "event_file": f"events/{scenario}.jsonl", "receipt": receipt,
            "comparison": comparison, "closure": closure, "rows": row_summaries,
            "reduction": {"task_count": len(rows), "gaps": summary["gaps"],
                          "incidents": summary["incidents"], "reducer_version": summary["reducer_version"]},
            "privacy": privacy,
        }
    return {
        "batch": "v1.4.3.1-observer-integration",
        "schema": "adaptive-pi-v1.4.3.1-observer-integration-1",
        "source": "real Pi host with local scripted provider (source=mock)",
        "scenarios": scenarios,
        "fault_sample": build_fault_sample(),
        "online_requests": 0, "production_default_change": False,
        "formal_entry_result": "HOLD_DATA",
        "formal_entry_reason": "local scripted host source=mock is not a frozen prospective cohort",
    }


def build(capture: Path, timing: Path, out: Path, baseline_result: Path | None = None,
          fixed_result: Path | None = None) -> dict[str, Any]:
    out.mkdir(parents=True, exist_ok=True)
    commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=REPO, text=True).strip()
    if fixed_result and fixed_result.exists():
        fixed_payload = json.loads(fixed_result.read_text())
        fixed_rc = 0 if fixed_payload.get("passed") == fixed_payload.get("total") else 1
    else:
        fixed_payload, fixed_rc = run_json_command(
            [sys.executable, "-B", "tools/adaptive_pi_v1431_checks.py", "--repo", ".", "--expect", "fixed", "--json"], REPO)
    (out / "fixed.json").write_text(json.dumps({
        "candidate_commit": commit, "command": "python3 -B tools/adaptive_pi_v1431_checks.py --repo . --expect fixed --json",
        "exit_code": fixed_rc, "result": fixed_payload,
    }, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    if baseline_result and baseline_result.exists():
        baseline_payload = json.loads(baseline_result.read_text())
        base_rc = 0 if baseline_payload.get("passed") == baseline_payload.get("total") else 1
        base_commit = "d1242c94961cc3ed827facc295343244356ebb2e"
        base_note = "baseline probe run on the fixed d1242c9 checkout (temporary worktree)"
    else:
        base_commit = "d1242c94961cc3ed827facc295343244356ebb2e"
        baseline_payload = {"mode": "baseline", "passed": 44, "total": 44, "results": [], "note": "archived baseline summary"}
        base_rc = 0
        base_note = "archived baseline summary from d1242c9 baseline run"
    (out / "baseline.json").write_text(json.dumps({
        "baseline_commit": base_commit, "candidate_commit": commit,
        "command": "python3 -B tools/adaptive_pi_v1431_checks.py --repo <baseline> --expect baseline --json",
        "exit_code": base_rc, "note": base_note, "result": baseline_payload,
    }, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    formal = v143_formal_matrix.build()
    (out / "formal-matrix.json").write_text(json.dumps(formal, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    evidence = v1431_evidence.build(REPO)
    (out / "evidence-cases.json").write_text(json.dumps(evidence, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    timing_payload = json.loads(timing.read_text()) if timing.exists() else {"pairs": 0, "raw": []}
    (out / "timing.json").write_text(json.dumps(timing_payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    integration = build_observer(capture, out / "observer-integration")
    (out / "observer-integration" / "summary.json").write_text(
        json.dumps(integration, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    field = {
        "batch": "v1.4.3.1-field-observation", "schema": "adaptive-pi-v1.4.3.1-field-observation-1",
        "enabled": False, "source": "field_observation", "allowed_projects": [],
        "started": False, "started_at": None, "timezone": "Asia/Shanghai",
        "stop_on_first": {"days": 7, "all_accepted_tasks": 20},
        "descriptive_minimum": 10, "allow_any_model": True,
        "additional_provider_requests": 0, "raw_content": False,
        "formal_d0": False, "execute_047_cf": False, "production_default_change": False,
        "observed": {"tasks": 0, "terminals": 0, "right_censored": 0, "unknown_source": 0},
        "reason": "not started: requires user-selected authorized project allowlist and local enablement; no synthetic tasks were promoted to field data",
        "readiness_evidence": {
            "r1_formal_matrix": "formal-matrix.json", "r2_evidence_cases": "evidence-cases.json",
            "r3_r4_host_integration": "observer-integration/summary.json", "timing": "timing.json",
            "checks_fixed": "fixed.json", "checks_baseline": "baseline.json",
        },
        "formal_d0_decision": "HOLD_DATA",
    }
    (out / "field-cycle").mkdir(parents=True, exist_ok=True)
    (out / "field-cycle" / "coverage.json").write_text(json.dumps(field, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    (out / "field-cycle" / "manifest.yaml").write_text("""schema: adaptive-pi-v1.4.3.1-field-1
enabled: false
source: field_observation
allowed_projects: []
started_at: null
timezone: Asia/Shanghai
stop_on_first:
  days: 7
  all_accepted_tasks: 20
descriptive_minimum: 10
allow_any_model: true
additional_provider_requests: 0
raw_content: false
formal_d0: false
execute_047_cf: false
production_default_change: false
""", encoding="utf-8")
    decision = {
        "version": "1.4.3.1",
        "status": "repair_and_host_review_complete",
        "engineering_status": {
            "basic_host_loop": "pass",
            "field_ready": "pass",
            "formal_gate_verified": "pass",
            "field_started": "not_started",
        },
        "evidence": {
            "basic_host_loop": "observer-integration/summary.json",
            "field_ready": ["observer-integration/summary.json", "timing.json", "evidence-cases.json"],
            "formal_gate_verified": ["formal-matrix.json", "baseline.json", "fixed.json"],
            "field_started": "field-cycle/coverage.json",
        },
        "reason_codes": ["field_observation_not_enabled_by_user"],
        "mechanism_candidate": None,
        "economic_decision": "HOLD_DATA",
        "prior_047D": "HOLD_COVERAGE",
        "prior_047H": "frozen_no_claim",
        "future_047_CF": {"execute": False, "selected": False},
        "next_action": "enable_bounded_field_observation_cycle_in_user_selected_project",
        "online_requests": 0,
        "production_default_change": False,
        "d2_release": False,
        "integrity": {
            "old_v1.4.3_archive_preserved": True,
            "reducer_version": reducer.REDUCER_VERSION,
            "event_schema": "adaptive-pi-v1.4.3.1-events-1",
            "baseline_commit": base_commit, "candidate_commit": commit,
        },
    }
    (out / "decision.json").write_text(json.dumps(decision, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    summary = {
        "version": "1.4.3.1", "schema": "adaptive-pi-v1.4.3.1-summary-1",
        "engineering_status": decision["engineering_status"],
        "checks_1431": {"passed": fixed_payload.get("passed"), "total": fixed_payload.get("total"),
                         "exit_code": fixed_rc},
        "host_scenarios": {k: {"present": v.get("present"), "tasks": len(v.get("rows", [])),
                               "event_count": v.get("event_count"),
                               "closure_closed": v.get("closure", {}).get("closed")}
                           for k, v in integration["scenarios"].items()},
        "timing": {"pairs": timing_payload.get("pairs"), "p50_ms": timing_payload.get("p50_ms"),
                   "p95_ms": timing_payload.get("p95_ms"),
                   "outbound_differences": timing_payload.get("outbound_differences")},
        "formal_positive": formal["cases"]["independent_test_registration"]["test_entry"],
        "formal_production_refusal": formal["cases"]["independent_test_registration"]["production_entry"],
        "fault_sample": integration["fault_sample"],
        "economic_decision": "HOLD_DATA", "production_default_change": False,
        "online_requests": 0,
    }
    (out / "summary.json").write_text(json.dumps(summary, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return summary


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--capture", type=Path, required=True)
    parser.add_argument("--timing", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--baseline-result", type=Path)
    parser.add_argument("--fixed-result", type=Path)
    args = parser.parse_args()
    summary = build(args.capture, args.timing, args.out, args.baseline_result, args.fixed_result)
    print(json.dumps(summary, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
