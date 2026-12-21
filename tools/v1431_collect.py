"""Adaptive Pi v1.4.3.2 evidence collector and pure engineering verifier.

Collection reads only existing artifacts; it never runs test scripts. Missing
or contradictory evidence must become blocked/fail rather than synthesizing a
passing status. The old v1.4.3.1 entry point delegates to the same evaluation.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

import v14_profile as profile
import v142_reduce as reducer

REPO = Path(__file__).resolve().parents[1]

REPAIR_CASE_NAMES = [
    "collector.basic_host_loop_not_pass", "collector.field_ready_not_pass",
    "collector.formal_gate_verified_not_pass", "collector.no_fallback_success",
    "cf.A0", "cf.prefix", "cf.repaired", "cf.environment_then_impl", "cf.environment",
    "cf.missing_checker", "cf.baseline_failed", "cf.missing_baseline", "cf.invalidated",
    "cf.no_exec", "cf.first_pass", "cf.no_feedback",
    "restore.prior_restore", "restore.matched_restore", "restore.denied_restore",
    "restore.late_restore", "run.initial", "run.no_false_close", "run.preserve_original",
    "host.two_tasks", "host.late", "host.denied", "host.midchange",
]

REQUIREMENTS: dict[str, Any] = {
    "schema": "adaptive-pi-v1.4.3.2-requirements-1",
    "capture_scenarios": ["F", "A0", "M", "S"],
    "repair_cases": REPAIR_CASE_NAMES,
    "admission_cases": [
        "cf_prefix_invariant", "cf_first_check_locked", "cf_restore_boundary_locked",
        "run.two_processes", "run.restart_summary_idempotent", "run.crash_unsealed",
        "run.repeated_close", "host.scope_matrix", "host.unauthorized_zero_reads",
    ],
    "evidence_cases": ["pass_two_checkers", "single_fail", "duplicate_fail", "missing_digest",
                       "edit_after_green_before_boundary", "noop_writeback", "quiet_before_green",
                       "no_snapshot", "pending_settle", "serial_tools_batch", "edit_after_boundary"],
    "allowed_missing": ["baseline"],
    "formal_gate_status": "not_verified",
    "minimum_timing_pairs": 30,
}


def canonical_json(value: Any) -> str:
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"))


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _priority_status(statuses: list[str]) -> str:
    if "fail" in statuses:
        return "fail"
    if "blocked" in statuses or "not_run" in statuses:
        return "blocked"
    if statuses and all(s == "pass" for s in statuses):
        return "pass"
    return "blocked"


def evaluate_engineering(evidence: dict[str, Any], requirements: dict[str, Any]) -> dict[str, Any]:
    """Pure verifier: consume validated evidence sections and frozen requirements."""
    capture = evidence.get("capture") or {}
    timing = evidence.get("timing") or {}
    regressions = evidence.get("regressions") or []
    admission = evidence.get("admission") or {}
    evidence_cases = evidence.get("evidence_cases") or {}
    formal = evidence.get("formal_isolation") or {}
    field_start = evidence.get("field_start") or {}

    basic_statuses: list[str] = []
    basic_reasons: list[str] = []
    scenarios = capture.get("scenarios") if isinstance(capture.get("scenarios"), dict) else {}
    if not capture:
        basic_statuses.append("blocked"); basic_reasons.append("capture_missing")
    else:
        for scenario in requirements.get("capture_scenarios", []):
            item = scenarios.get(scenario)
            if not isinstance(item, dict) or not item.get("present"):
                basic_statuses.append("blocked")
                basic_reasons.append(f"missing_capture:{scenario}")
                continue
            for reason in item.get("blocking_reasons", []):
                basic_statuses.append("blocked"); basic_reasons.append(f"{scenario}:{reason}")
            for reason in item.get("failure_reasons", []):
                basic_statuses.append("fail"); basic_reasons.append(f"{scenario}:{reason}")
            if not item.get("blocking_reasons") and not item.get("failure_reasons"):
                basic_statuses.append("pass")
        if not scenarios:
            basic_statuses.append("blocked"); basic_reasons.append("capture_missing")
    basic_status = _priority_status(basic_statuses or ["blocked"])
    if not basic_reasons and basic_status != "pass":
        basic_reasons.append("basic_host_loop_incomplete")

    field_statuses: list[str] = []
    field_reasons: list[str] = []
    if basic_status != "pass":
        field_statuses.append(basic_status)
        field_reasons.append(f"basic_host_loop_{basic_status}")

    # Regression evidence: validate every provided result, require failures to
    # be explicit fails and preserve failed case IDs.
    if not isinstance(regressions, list) or not regressions:
        field_statuses.append("blocked"); field_reasons.append("regression_results_missing")
    else:
        seen_required: set[str] = set()
        for result in regressions:
            if not isinstance(result, dict):
                field_statuses.append("blocked"); field_reasons.append("regression_result_invalid")
                continue
            if not result.get("valid"):
                field_statuses.append("blocked")
                for reason in result.get("reasons", ["regression_invalid"]):
                    field_reasons.append(f"regression:{reason}")
                continue
            failed = result.get("failed_ids", [])
            if failed:
                field_statuses.append("fail")
                field_reasons.extend(f"failed_case:{case_id}" for case_id in failed)
            else:
                field_statuses.append("pass")
            seen_required.update(result.get("case_names", []))
            # Candidate provenance is mandatory for positive claims.
            if result.get("version_status") != "match":
                field_statuses.append("blocked")
                field_reasons.append(f"regression_version:{result.get('version_status')}")
        repair_seen: set[str] = set()
        for result in regressions:
            if isinstance(result, dict) and result.get("kind") == "repair":
                repair_seen.update(result.get("case_names", []))
        missing_cases = [c for c in requirements.get("repair_cases", []) if c not in repair_seen]
        if missing_cases:
            field_statuses.append("blocked")
            field_reasons.append("required_repair_cases_missing")
            for case_id in missing_cases[:10]:
                field_reasons.append(f"missing_required_case:{case_id}")

    # Timing evidence.
    if not timing:
        field_statuses.append("blocked"); field_reasons.append("timing_missing")
    else:
        tstatus = timing.get("status")
        if tstatus == "fail":
            field_statuses.append("fail")
            for reason in timing.get("failure_reasons", []):
                field_reasons.append(f"timing:{reason}")
        elif tstatus == "pass":
            field_statuses.append("pass")
        else:
            field_statuses.append("blocked")
            for reason in timing.get("blocking_reasons", ["timing_incomplete"]):
                field_reasons.append(f"timing:{reason}")

    # Independent admission matrix (CF prefix, cross-process sealing, P4 auth).
    if not admission:
        field_statuses.append("blocked"); field_reasons.append("admission_missing")
    else:
        cases = admission.get("cases") if isinstance(admission.get("cases"), dict) else {}
        if not cases:
            field_statuses.append("blocked"); field_reasons.append("admission_cases_missing")
        else:
            for case_id in requirements.get("admission_cases", []):
                if case_id not in cases:
                    field_statuses.append("blocked"); field_reasons.append(f"admission_missing:{case_id}")
                elif cases[case_id] is True:
                    field_statuses.append("pass")
                elif cases[case_id] is False:
                    field_statuses.append("fail"); field_reasons.append(f"admission_failed:{case_id}")
                else:
                    field_statuses.append("blocked"); field_reasons.append(f"admission_unknown:{case_id}")

    # Shared evidence/TS-Python cases.
    if not evidence_cases:
        field_statuses.append("blocked"); field_reasons.append("evidence_cases_missing")
    else:
        ec_status = evidence_cases.get("status")
        if ec_status == "pass":
            field_statuses.append("pass")
        elif ec_status == "fail":
            field_statuses.append("fail")
            field_reasons.extend(f"evidence_case:{r}" for r in evidence_cases.get("failure_reasons", []))
        else:
            field_statuses.append("blocked")
            field_reasons.extend(f"evidence_case:{r}" for r in evidence_cases.get("blocking_reasons", ["invalid"]))

    # Existing formal-source isolation remains enforced even though this round
    # does not verify a production formal gate.
    if not formal:
        field_statuses.append("blocked"); field_reasons.append("formal_isolation_missing")
    elif formal.get("status") == "pass":
        field_statuses.append("pass")
    elif formal.get("status") == "fail":
        field_statuses.append("fail")
        field_reasons.extend(f"formal_isolation:{r}" for r in formal.get("failure_reasons", []))
    else:
        field_statuses.append("blocked")
        field_reasons.extend(f"formal_isolation:{r}" for r in formal.get("blocking_reasons", ["invalid"]))

    baseline = evidence.get("baseline") or {}
    if baseline.get("status") in (None, "missing", "not_run", "blocked", "fail"):
        # Historical reproduction absence is recorded but does not block the
        # descriptive field cycle once independent target evidence is complete.
        field_reasons.append(f"baseline:{baseline.get('status', 'not_run')}")

    field_status = _priority_status(field_statuses or ["blocked"])
    if not field_reasons and field_status != "pass":
        field_reasons.append("field_ready_incomplete")
    formal_gate = {
        "status": "not_verified",
        "reasons": ["formal_acceptance_not_executed_this_round"],
        "references": ["formal-matrix.json"],
    }
    enabled = field_start.get("enabled") is True and isinstance(field_start.get("started_at"), str) \
        and bool(field_start.get("started_at")) and isinstance(field_start.get("allowed_projects"), list) \
        and len(field_start.get("allowed_projects")) > 0
    field_started = "started" if enabled else "not_started"
    return {
        "schema": "adaptive-pi-v1.4.3.2-engineering-status-1",
        "basic_host_loop": {
            "status": basic_status,
            "reasons": sorted(set(basic_reasons)),
            "references": ["observer-integration/summary.json"],
        },
        "field_ready": {
            "status": field_status,
            "reasons": sorted(set(field_reasons)),
            "references": ["fixed.json", "timing.json", "evidence-cases.json", "admission.json",
                            "observer-integration/summary.json"],
        },
        "formal_gate_verified": formal_gate,
        "field_started": {"status": field_started, "reasons": [] if enabled else ["no_explicit_start_record"]},
        "requirements_schema": requirements.get("schema"),
    }


def _load_json(path: Path | None) -> tuple[Any, str | None]:
    if path is None:
        return None, "missing"
    try:
        return json.loads(path.read_text(encoding="utf-8")), None
    except Exception as error:  # noqa: BLE001
        return None, f"invalid_json:{type(error).__name__}"


def validate_regression_result(path: Path | None, *, kind: str = "repair",
                               candidate_commit: str | None = None) -> dict[str, Any]:
    if path is None or not path.exists():
        return {"valid": False, "kind": kind, "reasons": ["file_missing"], "failed_ids": [],
                "case_names": [], "version_status": "unknown"}
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except Exception as error:  # noqa: BLE001
        return {"valid": False, "kind": kind, "reasons": [f"invalid_json:{type(error).__name__}"],
                "failed_ids": [], "case_names": [], "version_status": "unknown"}
    wrapper = raw if isinstance(raw, dict) else {}
    payload = wrapper.get("result") if isinstance(wrapper.get("result"), dict) else wrapper
    reasons: list[str] = []
    candidate_meta = wrapper.get("candidate_commit") or payload.get("candidate_commit")
    source_sha_meta = wrapper.get("test_script_sha256") or payload.get("test_script_sha256")
    version_status = "unknown"
    if candidate_commit and candidate_meta:
        version_status = "match" if candidate_meta == candidate_commit else "candidate_commit_mismatch"
    if version_status == "candidate_commit_mismatch":
        reasons.append("candidate_commit_mismatch")
    if source_sha_meta:
        script = REPO / "tools/adaptive_pi_v1432_checks.py"
        expected = sha256_file(script) if script.exists() else None
        if expected and source_sha_meta != expected:
            reasons.append("test_script_digest_mismatch")
            version_status = "test_script_digest_mismatch"
    if payload.get("mode") != "fixed":
        reasons.append("result_mode_not_fixed")
    passed = payload.get("passed")
    total = payload.get("total")
    results = payload.get("results")
    if not isinstance(passed, int) or isinstance(passed, bool) or not isinstance(total, int) or isinstance(total, bool):
        reasons.append("invalid_pass_total")
        passed = 0; total = 0
    if not isinstance(results, list) or not results:
        reasons.append("empty_or_missing_results")
        results = []
    names: list[str] = []
    ok_count = 0
    failed_ids: list[str] = []
    for index, item in enumerate(results):
        if not isinstance(item, dict):
            reasons.append(f"invalid_result_row:{index}")
            continue
        name = item.get("name")
        ok = item.get("ok")
        if not isinstance(name, str) or not name:
            reasons.append(f"missing_case_id:{index}")
            continue
        if not isinstance(ok, bool):
            reasons.append(f"invalid_ok:{name}")
            continue
        names.append(name)
        ok_count += int(ok)
        if not ok:
            failed_ids.append(name)
    if len(names) != len(set(names)):
        reasons.append("duplicate_case_id")
    if results and total != len(results):
        reasons.append("total_row_count_mismatch")
    if results and passed != ok_count:
        reasons.append("passed_ok_count_mismatch")
    valid = not reasons
    return {
        "valid": valid, "kind": kind, "reasons": sorted(set(reasons)),
        "passed": passed, "total": total, "results": results,
        "case_names": names, "failed_ids": sorted(set(failed_ids)),
        "version_status": version_status if "test_script_digest_mismatch" not in reasons else "test_script_digest_mismatch",
        "candidate_commit": candidate_meta, "test_script_sha256": source_sha_meta,
    }


def _find_scenario_dir(capture: Path, scenario: str) -> Path | None:
    candidates = [scenario]
    if scenario == "A0":
        candidates.append("A")
    for name in candidates:
        path = capture / name
        if path.is_dir():
            return path
    return None


def validate_capture(capture: Path | None) -> dict[str, Any]:
    result: dict[str, Any] = {
        "schema": "adaptive-pi-v1.4.3.2-capture-validation-1",
        "capture_dir": str(capture) if capture else None,
        "scenarios": {}, "reasons": [],
    }
    if capture is None or not capture.is_dir():
        result["status"] = "blocked"
        result["reasons"] = ["capture_dir_missing"]
        return result
    scenario_statuses: list[str] = []
    for scenario in REQUIREMENTS["capture_scenarios"]:
        entry: dict[str, Any] = {
            "present": False, "blocking_reasons": [], "failure_reasons": [],
            "event_count": 0, "rows": [], "privacy": {},
        }
        scenario_dir = _find_scenario_dir(capture, scenario)
        if scenario_dir is None:
            entry["blocking_reasons"].append("capture_missing")
            result["scenarios"][scenario] = entry
            scenario_statuses.append("blocked")
            continue
        entry["present"] = True
        events_path = scenario_dir / "events.jsonl"
        receipt_path = scenario_dir / "receipt.json"
        comparison_path = scenario_dir / "comparison.json"
        if not events_path.is_file():
            entry["blocking_reasons"].append("events_missing")
        if not receipt_path.is_file():
            entry["blocking_reasons"].append("receipt_missing")
        raw_events = events_path.read_bytes() if events_path.is_file() else b""
        events_sha = hashlib.sha256(raw_events).hexdigest() if raw_events else ""
        events, parse_errors = reducer.load_events(events_path) if events_path.is_file() else ([], ["events_missing"])
        if parse_errors:
            entry["blocking_reasons"].append("events_unparseable")
        receipt, receipt_error = _load_json(receipt_path if receipt_path.is_file() else None)
        close = receipt.get("close_receipt") if isinstance(receipt, dict) else None
        if receipt_error:
            entry["blocking_reasons"].append(receipt_error)
        elif not isinstance(close, dict):
            entry["blocking_reasons"].append("close_receipt_missing")
        else:
            for key in ("closed", "event_count", "events_sha256", "attempted", "accepted",
                        "written", "dropped", "errors", "pending"):
                if key not in close:
                    entry["blocking_reasons"].append(f"close_receipt_missing:{key}")
            if close.get("closed") is not True:
                entry["failure_reasons"].append("close_not_closed")
            if close.get("event_count") != len(events):
                entry["failure_reasons"].append("close_event_count_mismatch")
            if close.get("events_sha256") != events_sha:
                entry["failure_reasons"].append("close_events_digest_mismatch")
            for count_key in ("attempted", "accepted", "written", "dropped", "errors", "pending"):
                val = close.get(count_key)
                if not isinstance(val, int) or isinstance(val, bool) or val < 0:
                    entry["blocking_reasons"].append(f"close_receipt_invalid:{count_key}")
            if isinstance(close.get("dropped"), int) and close["dropped"] != 0:
                entry["failure_reasons"].append("observer_dropped")
            if isinstance(close.get("errors"), int) and close["errors"] != 0:
                entry["failure_reasons"].append("observer_errors")
            if isinstance(close.get("attempted"), int) and isinstance(close.get("accepted"), int) \
                    and isinstance(close.get("written"), int) and isinstance(close.get("pending"), int):
                if not (close["attempted"] == close["accepted"] == close["written"] == len(events)
                        and close["pending"] == 0):
                    entry["failure_reasons"].append("close_counts_mismatch")
        closure = reducer.closure_stats(events, parse_gaps=parse_errors, close_proof=close if isinstance(close, dict) else None)
        if closure["sequence_holes"]:
            entry["failure_reasons"].append("sequence_hole")
        comparison, comparison_error = _load_json(comparison_path if comparison_path.is_file() else None)
        if comparison_error:
            entry["blocking_reasons"].append("comparison_missing" if comparison_error == "missing" else comparison_error)
        elif isinstance(comparison, dict):
            for key in ("requests_equal", "text_equal", "file_equal"):
                if comparison.get(key) is not True:
                    entry["failure_reasons"].append(f"comparison_{key}")
            for key in ("off_request_count", "on_request_count", "on_close_dropped", "on_close_errors"):
                if not isinstance(comparison.get(key), int) or isinstance(comparison.get(key), bool):
                    entry["blocking_reasons"].append(f"comparison_missing:{key}")
            if comparison.get("off_request_count") != comparison.get("on_request_count"):
                entry["failure_reasons"].append("comparison_request_count_mismatch")
            if comparison.get("on_close_dropped") not in (0, None):
                entry["failure_reasons"].append("comparison_dropped")
            if comparison.get("on_close_errors") not in (0, None):
                entry["failure_reasons"].append("comparison_errors")
            if comparison.get("on_close_closed") is not True:
                entry["failure_reasons"].append("comparison_close_not_closed")
            for key in ("privacy_raw_prompt_absent", "privacy_raw_content_absent"):
                if comparison.get(key) is not True:
                    entry["failure_reasons"].append(f"comparison_{key}")
        rows, _reports, summary = reducer.reduce_events(events, cutoff_ms=100000) if events else ([], [], {"gaps": []})
        entry["event_count"] = len(events)
        entry["rows"] = [{
            "id": row["id"], "source": row["source"], "primary_queue": row["primary_queue"],
            "strong_io": row["strong_io"], "flash_io": row["flash_io"],
            "outcome": row["outcome"], "finish": row["finish"],
            "protocol_deviations": row["protocol_deviations"], "gaps": row["gaps"],
            "first_failure_observed": row.get("first_failure_observed"),
            "first_failure_before_first_edit": row.get("first_failure_before_first_edit"),
            "cf_candidate": row.get("cf_candidate"), "cf_recoverable": row.get("cf_recoverable"),
        } for row in rows]
        encoded = json.dumps(events, ensure_ascii=False)
        entry["privacy"] = {
            "raw_prompt_absent": not any(token in encoded for token in (
                "Fix the limit", "Delegate this task", "First task", "Second task")),
            "raw_content_absent": not any(token in encoded for token in ("def limit", "PRIVATE_CONTENT", "FAKE_BODY")),
            "raw_path_absent": not any(token in encoded for token in ("/tmp/", str(capture))),
            "forbidden_keys_absent": not any(key in encoded for key in ('"prompt"', '"content":"', '"secret"')),
        }
        for key, ok in entry["privacy"].items():
            if ok is not True:
                entry["failure_reasons"].append(f"privacy_{key}")
        if not entry["blocking_reasons"] and not entry["failure_reasons"]:
            if scenario == "F":
                if len(rows) != 1:
                    entry["failure_reasons"].append("F_task_count")
                else:
                    row = rows[0]
                    if row["strong_io"] != 0:
                        entry["failure_reasons"].append("F_strong_io_nonzero")
                    if row["flash_io"] != 36:
                        entry["failure_reasons"].append("F_flash_io_not_36")
                    if row["primary_queue"] is not False:
                        entry["failure_reasons"].append("F_entered_primary_queue")
                    if row["actual_resources"] != ["USTC/deepseek-flash"]:
                        entry["failure_reasons"].append("F_resource_mismatch")
            elif scenario == "A0":
                checks = [e for e in events if e.get("eventKind") == "check"]
                outcomes = [e.get("outcome") for e in checks]
                if len(rows) != 1:
                    entry["failure_reasons"].append("A0_task_count")
                else:
                    row = rows[0]
                    if row["strong_io"] != 60 or row["flash_io"] != 0:
                        entry["failure_reasons"].append("A0_resource_mismatch")
                    if outcomes[:2] != ["fail", "pass"]:
                        entry["failure_reasons"].append("A0_check_sequence_mismatch")
                    if row["first_failure_observed"] != "yes" or row["first_failure_before_first_edit"] is not True:
                        entry["failure_reasons"].append("A0_first_failure_fact_mismatch")
                    if row["cf_candidate"] != "no":
                        entry["failure_reasons"].append("A0_cf_should_be_no")
                    finish = row.get("finish") or {}
                    if not (finish.get("eligible") is True and finish.get("io") == 12):
                        entry["failure_reasons"].append("A0_finish_not_12")
            elif scenario == "M":
                if len(rows) != 1:
                    entry["failure_reasons"].append("M_task_count")
                else:
                    row = rows[0]
                    if row["strong_io"] != 12 or row["flash_io"] != 12:
                        entry["failure_reasons"].append("M_resource_mismatch")
                    if not any(str(d).startswith("model_deviation") for d in row["protocol_deviations"]):
                        entry["failure_reasons"].append("M_deviation_missing")
                    if row["primary_queue"] is not True:
                        entry["failure_reasons"].append("M_primary_registration_lost")
            elif scenario == "S":
                ids = [row["id"] for row in rows]
                if len(rows) != 2 or len(set(ids)) != 2:
                    entry["failure_reasons"].append("S_task_count_or_identity")
                outcomes = [row["outcome"] for row in rows]
                if sorted(outcomes) != ["cancelled", "pass"]:
                    entry["failure_reasons"].append("S_outcomes_mismatch")
                terminals = [e for e in events if e.get("eventKind") == "task_terminal"]
                if len(terminals) != 2:
                    entry["failure_reasons"].append("S_terminal_count_mismatch")
        status = "pass"
        if entry["blocking_reasons"]:
            status = "blocked"
        if entry["failure_reasons"] or status == "fail":
            status = "fail" if entry["failure_reasons"] else status
        entry["status"] = status
        result["scenarios"][scenario] = entry
        scenario_statuses.append(status)
    result["status"] = _priority_status(scenario_statuses or ["blocked"])
    result["reasons"] = sorted({
        f"{scenario}:{reason}"
        for scenario, item in result["scenarios"].items()
        for reason in item.get("blocking_reasons", []) + item.get("failure_reasons", [])
    })
    return result


def validate_timing(timing: Path | None) -> dict[str, Any]:
    payload, error = _load_json(timing if timing and timing.exists() else None)
    if error:
        return {"status": "blocked", "blocking_reasons": ["timing_missing" if error == "missing" else error],
                "failure_reasons": []}
    raw = payload.get("raw") if isinstance(payload, dict) else None
    blocking: list[str] = []
    failing: list[str] = []
    if not isinstance(raw, list):
        return {"status": "blocked", "blocking_reasons": ["timing_raw_missing"], "failure_reasons": []}
    minimum = int(REQUIREMENTS.get("minimum_timing_pairs", 30))
    if len(raw) < minimum:
        blocking.append(f"timing_pairs_below_{minimum}")
    deltas: list[float] = []
    for index, item in enumerate(raw, 1):
        sample_id = f"pair_{item.get('pair', index) if isinstance(item, dict) else index}"
        if not isinstance(item, dict):
            blocking.append(f"{sample_id}:invalid_row"); continue
        for key in ("off_ms", "on_ms", "delta_ms", "on_dropped", "on_errors", "on_event_bytes"):
            value = item.get(key)
            if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value):
                blocking.append(f"{sample_id}:missing_{key}")
        if all(isinstance(item.get(k), (int, float)) and not isinstance(item.get(k), bool)
               for k in ("off_ms", "on_ms", "delta_ms")):
            deltas.append(float(item["delta_ms"]))
        for key in ("same_requests", "same_text", "same_file"):
            if item.get(key) is not True:
                failing.append(f"{sample_id}:{key}")
        if isinstance(item.get("on_dropped"), (int, float)) and item["on_dropped"] != 0:
            failing.append(f"{sample_id}:dropped")
        if isinstance(item.get("on_errors"), (int, float)) and item["on_errors"] != 0:
            failing.append(f"{sample_id}:errors")
    status = "pass"
    if blocking:
        status = "blocked"
    if failing:
        status = "fail"
    summary: dict[str, Any] = {}
    if deltas:
        ordered = sorted(deltas)
        median = (ordered[(len(ordered) - 1) // 2] + ordered[len(ordered) // 2]) / 2
        rank = min(len(ordered) - 1, max(0, math.ceil(0.95 * len(ordered)) - 1))
        summary = {
            "pairs": len(raw), "valid_delta_samples": len(deltas),
            "delta_median_ms": round(median, 3), "delta_p95_nearest_rank_ms": round(ordered[rank], 3),
            "note": "on - off delta across all provided pairs; scope limited to the measured local scenario",
        }
    return {
        "status": status, "blocking_reasons": sorted(set(blocking)),
        "failure_reasons": sorted(set(failing)), "summary": summary,
    }


def validate_evidence_cases(path: Path | None) -> dict[str, Any]:
    payload, error = _load_json(path if path and path.exists() else None)
    if error:
        return {"status": "blocked", "blocking_reasons": ["evidence_cases_missing" if error == "missing" else error],
                "failure_reasons": []}
    cases = payload.get("cases") if isinstance(payload, dict) else None
    if not isinstance(cases, dict):
        return {"status": "blocked", "blocking_reasons": ["evidence_cases_invalid"], "failure_reasons": []}
    blocking: list[str] = []
    failing: list[str] = []
    for case in REQUIREMENTS["evidence_cases"]:
        if case not in cases:
            blocking.append(f"missing:{case}")
            continue
        item = cases[case]
        finish = item.get("finish") if isinstance(item, dict) else None
        if not isinstance(finish, dict):
            blocking.append(f"missing_finish:{case}")
            continue
        positive = bool(finish.get("eligible") and isinstance(finish.get("io"), (int, float)) and finish["io"] > 0)
        if case in ("pass_two_checkers", "noop_writeback"):
            if not positive:
                failing.append(f"expected_positive:{case}")
        else:
            if positive:
                failing.append(f"expected_no_deterministic_finish:{case}")
    legacy = payload.get("legacy_A_reserved_sensitivity") if isinstance(payload, dict) else None
    if not isinstance(legacy, dict) or legacy.get("reserved_deterministic_eligibility_lost") is not True:
        failing.append("legacy_A_reserved_sensitivity")
    ts = payload.get("ts_evidence") if isinstance(payload, dict) else None
    expected_ts = {"pass_two_checkers": "current", "single_fail": "changed",
                   "missing_digest": "unknown", "edit_after_green_before_boundary": "changed",
                   "undeclared_ignored": "current"}
    if not isinstance(ts, dict):
        blocking.append("ts_evidence_missing")
    else:
        for case, wanted in expected_ts.items():
            got = (ts.get(case) or {}).get("status") if isinstance(ts.get(case), dict) else None
            if got != wanted:
                failing.append(f"ts_state:{case}")
    status = "pass"
    if blocking:
        status = "blocked"
    if failing:
        status = "fail"
    return {"status": status, "blocking_reasons": blocking, "failure_reasons": failing}


def validate_formal_isolation(path: Path | None) -> dict[str, Any]:
    payload, error = _load_json(path if path and path.exists() else None)
    if error:
        return {"status": "blocked", "blocking_reasons": ["formal_isolation_missing" if error == "missing" else error],
                "failure_reasons": []}
    cases = payload.get("cases") if isinstance(payload, dict) else None
    if not isinstance(cases, dict):
        return {"status": "blocked", "blocking_reasons": ["formal_isolation_invalid"], "failure_reasons": []}
    blocking: list[str] = []
    failing: list[str] = []
    try:
        reg = cases["independent_test_registration"]
        if (reg.get("test_entry") or {}).get("decision") != "FINISH" \
                or (reg.get("test_entry") or {}).get("test_only") is not True:
            failing.append("test_positive_missing")
        prod = reg.get("production_entry") or {}
        if prod.get("decision") != "HOLD_DATA" or prod.get("reason") != "test_batch_rejected_by_production":
            failing.append("production_did_not_refuse_test_batch")
        if (reg.get("cli_production_entry") or {}).get("matches_direct") is not True:
            failing.append("cli_direct_mismatch")
        for name, item in (cases.get("credential_damage") or {}).items():
            if not isinstance(item, dict) or item.get("decision") != "HOLD_DATA":
                failing.append(f"damage_not_held:{name}")
        for name, item in (cases.get("unsuitable_formal_batches") or {}).items():
            if not isinstance(item, dict) or item.get("decision") != "HOLD_DATA":
                failing.append(f"unsuitable_not_held:{name}")
    except Exception:  # noqa: BLE001
        blocking.append("formal_isolation_fields_missing")
    status = "pass"
    if blocking:
        status = "blocked"
    if failing:
        status = "fail"
    return {"status": status, "blocking_reasons": blocking, "failure_reasons": failing}


def validate_admission(path: Path | None) -> dict[str, Any]:
    payload, error = _load_json(path if path and path.exists() else None)
    if error:
        return {"status": "blocked", "blocking_reasons": ["admission_missing" if error == "missing" else error],
                "failure_reasons": []}
    cases = payload.get("cases") if isinstance(payload, dict) else None
    if not isinstance(cases, dict) or not cases:
        return {"status": "blocked", "blocking_reasons": ["admission_invalid"], "failure_reasons": []}
    return {"status": "pass", "blocking_reasons": [], "failure_reasons": [],
            "cases": cases, "test_only": payload.get("test_only") is True}


def build_observer(capture: Path, out: Path) -> dict[str, Any]:
    """Validate captured host evidence and write a receipt-derived summary."""
    validation = validate_capture(capture)
    out.mkdir(parents=True, exist_ok=True)
    (out / "events").mkdir(parents=True, exist_ok=True)
    if capture.is_dir():
        for scenario in REQUIREMENTS["capture_scenarios"]:
            source = _find_scenario_dir(capture, scenario)
            if source:
                for name in ("events.jsonl", "receipt.json", "comparison.json"):
                    if (source / name).is_file():
                        shutil.copy2(source / name, out / "events" / f"{scenario}.{name}")
    summary = {
        "batch": "v1.4.3.2-observer-integration",
        "schema": "adaptive-pi-v1.4.3.2-observer-integration-1",
        "status": validation["status"], "reasons": validation["reasons"],
        "scenarios": validation["scenarios"],
        "online_requests": 0, "production_default_change": False,
        "formal_entry_result": "HOLD_DATA",
    }
    (out / "summary.json").write_text(json.dumps(summary, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return summary


def _write_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def build(capture: Path, timing: Path, out: Path, baseline_result: Path | None = None,
          fixed_result: Path | None = None, *, formal_result: Path | None = None,
          evidence_result: Path | None = None, admission_result: Path | None = None,
          field_start: Path | None = None, legacy_result: Path | None = None,
          requirements: dict[str, Any] | None = None) -> dict[str, Any]:
    reqs = requirements or REQUIREMENTS
    out.mkdir(parents=True, exist_ok=True)
    try:
        candidate_commit = subprocess.check_output(
            ["git", "rev-parse", "HEAD"], cwd=REPO, text=True, stderr=subprocess.DEVNULL).strip()
    except Exception:  # noqa: BLE001
        candidate_commit = None
    # Fixed/repair regression evidence (never run scripts from inside build).
    regression_specs: list[tuple[Path | None, str]] = []
    if fixed_result is not None:
        regression_specs.append((fixed_result, "repair"))
    if legacy_result is not None:
        regression_specs.append((legacy_result, "legacy"))
    regressions = [validate_regression_result(path, kind=kind, candidate_commit=candidate_commit)
                   for path, kind in regression_specs]
    # If the repair result contains the full frozen repair case set, it counts
    # as the repair source. A legacy result supplies its own names.
    if fixed_result is not None:
        fixed_validation = regressions[0] if regressions else validate_regression_result(None, kind="repair")
        wrapper: dict[str, Any] = {
            "candidate_commit": candidate_commit,
            "command": "external adaptive_pi_v1432_checks.py --expect fixed --json",
            "exit_code": 0 if fixed_validation.get("valid") and not fixed_validation.get("failed_ids") else 1,
            "result": fixed_validation,
        }
        _write_json(out / "fixed.json", wrapper)
    else:
        _write_json(out / "fixed.json", {
            "candidate_commit": candidate_commit, "status": "not_run",
            "result": None, "reason": "fixed_result_not_provided",
        })
    if legacy_result is not None:
        _write_json(out / "legacy-regression.json", regressions[-1] if regressions else {})
    # Baseline never gets a synthesized 44/44 fallback.
    if baseline_result is not None and baseline_result.exists():
        base_payload, base_error = _load_json(baseline_result)
        base_raw = base_payload if isinstance(base_payload, dict) else {}
        base_inner = base_raw.get("result") if isinstance(base_raw.get("result"), dict) else base_raw
        baseline_info = {
            "status": "provided" if base_error is None else "invalid",
            "baseline_commit": base_raw.get("baseline_commit") or base_raw.get("commit"),
            "candidate_commit": candidate_commit,
            "command": base_raw.get("command"),
            "exit_code": base_raw.get("exit_code"),
            "result": base_inner if base_error is None else None,
            "error": base_error,
        }
    else:
        baseline_info = {
            "status": "not_run", "baseline_commit": "d1242c94961cc3ed827facc295343244356ebb2e",
            "candidate_commit": candidate_commit, "result": None,
            "reason": "original baseline result not provided; no fallback success synthesized",
        }
    _write_json(out / "baseline.json", baseline_info)
    capture_validation = validate_capture(capture)
    build_observer(capture, out / "observer-integration")
    timing_validation = validate_timing(timing)
    _write_json(out / "timing-validation.json", timing_validation)
    if timing.exists():
        shutil.copy2(timing, out / "timing.json")
    else:
        _write_json(out / "timing.json", timing_validation)
    evidence_validation = validate_evidence_cases(evidence_result)
    if evidence_result is not None and evidence_result.exists():
        try:
            _write_json(out / "evidence-cases.json", json.loads(evidence_result.read_text(encoding="utf-8")))
        except Exception:  # noqa: BLE001
            pass
    formal_validation = validate_formal_isolation(formal_result)
    if formal_result is not None and formal_result.exists():
        try:
            _write_json(out / "formal-matrix.json", json.loads(formal_result.read_text(encoding="utf-8")))
        except Exception:  # noqa: BLE001
            pass
    admission_validation = validate_admission(admission_result)
    if admission_result is not None and admission_result.exists():
        try:
            _write_json(out / "admission.json", json.loads(admission_result.read_text(encoding="utf-8")))
        except Exception:  # noqa: BLE001
            pass
    field_start_payload, field_error = _load_json(field_start if field_start and field_start.exists() else None)
    field_start_info = field_start_payload if isinstance(field_start_payload, dict) else {"enabled": False}
    evidence = {
        "capture": capture_validation,
        "timing": timing_validation,
        "regressions": regressions,
        "admission": admission_validation,
        "evidence_cases": evidence_validation,
        "formal_isolation": formal_validation,
        "baseline": baseline_info,
        "field_start": field_start_info,
    }
    evaluated = evaluate_engineering(evidence, reqs)
    decision = {
        "version": "1.4.3.2",
        "schema": "adaptive-pi-v1.4.3.2-decision-1",
        "status": "engineering_review",
        "engineering_status": {
            "basic_host_loop": evaluated["basic_host_loop"]["status"],
            "field_ready": evaluated["field_ready"]["status"],
            "formal_gate_verified": evaluated["formal_gate_verified"]["status"],
            "field_started": evaluated["field_started"]["status"],
        },
        "status_details": evaluated,
        "evidence": {
            "basic_host_loop": "observer-integration/summary.json",
            "field_ready": ["fixed.json", "legacy-regression.json", "timing.json",
                            "evidence-cases.json", "admission.json",
                            "observer-integration/summary.json"],
            "formal_gate_verified": "formal-matrix.json",
            "field_started": "field-start.json",
            "baseline": "baseline.json",
        },
        "reason_codes": sorted(set(
            evaluated["basic_host_loop"]["reasons"] + evaluated["field_ready"]["reasons"]
            + evaluated["formal_gate_verified"]["reasons"] + evaluated["field_started"]["reasons"]
        )),
        "mechanism_candidate": None,
        "economic_decision": "HOLD_DATA",
        "prior_047D": "HOLD_COVERAGE",
        "prior_047H": "frozen_no_claim",
        "future_047_CF": {"selected": False, "execute": False},
        "next_action": (
            "enable_bounded_field_observation_cycle_in_user_selected_project"
            if evaluated["field_ready"]["status"] == "pass"
            and evaluated["basic_host_loop"]["status"] == "pass"
            and evaluated["formal_gate_verified"]["status"] == "not_verified"
            else "repair_first_blocking_evidence_gap"
        ),
        "online_requests": 0,
        "production_default_change": False,
        "d2_release": False,
        "candidate_commit": candidate_commit,
        "integrity": {
            "old_v1.4.3_1_archive_preserved": True,
            "reducer_version": reducer.REDUCER_VERSION,
            "event_schema": "adaptive-pi-v1.4.3.1-events-1",
            "candidate_commit": candidate_commit,
        },
    }
    _write_json(out / "decision.json", decision)
    summary = {
        "version": "1.4.3.2", "schema": "adaptive-pi-v1.4.3.2-summary-1",
        "engineering_status": decision["engineering_status"],
        "reason_codes": decision["reason_codes"],
        "capture_status": capture_validation["status"],
        "timing_status": timing_validation["status"],
        "evidence_status": evidence_validation["status"],
        "formal_isolation_status": formal_validation["status"],
        "admission_status": admission_validation["status"],
        "regression_summary": [
            {"kind": r.get("kind"), "valid": r.get("valid"), "passed": r.get("passed"),
             "total": r.get("total"), "failed_ids": r.get("failed_ids", []),
             "version_status": r.get("version_status")}
            for r in regressions
        ],
        "baseline_status": baseline_info["status"],
        "candidate_commit": candidate_commit,
        "economic_decision": "HOLD_DATA",
        "online_requests": 0,
        "production_default_change": False,
    }
    _write_json(out / "summary.json", summary)
    return summary


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--capture", type=Path, required=True)
    parser.add_argument("--timing", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--fixed-result", type=Path)
    parser.add_argument("--legacy-result", type=Path)
    parser.add_argument("--baseline-result", type=Path)
    parser.add_argument("--formal-result", type=Path)
    parser.add_argument("--evidence-result", type=Path)
    parser.add_argument("--admission-result", type=Path)
    parser.add_argument("--field-start", type=Path)
    args = parser.parse_args()
    try:
        summary = build(
            args.capture, args.timing, args.out, baseline_result=args.baseline_result,
            fixed_result=args.fixed_result, formal_result=args.formal_result,
            evidence_result=args.evidence_result, admission_result=args.admission_result,
            field_start=args.field_start, legacy_result=args.legacy_result)
    except Exception as error:  # noqa: BLE001
        print(f"collector execution error: {type(error).__name__}: {error}", file=sys.stderr)
        return 2
    print(json.dumps(summary, indent=2, ensure_ascii=False))
    return 0 if (summary["engineering_status"]["basic_host_loop"] == "pass"
                 and summary["engineering_status"]["field_ready"] == "pass") else 1


if __name__ == "__main__":
    raise SystemExit(main())
