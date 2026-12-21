"""v1.5 Phase A evidence collector and pure engineering verifier."""
from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

import v1431_collect as v1432eval

REPO = Path(__file__).resolve().parents[1]

REQUIREMENTS: dict[str, Any] = {
    "schema": "adaptive-pi-v1.5-requirements-1",
    "repair_cases": [
        "short.lines", "short.dropped", "short.sealed", "short.terminal", "short.sequence",
        "control.lines", "control.dropped", "control.sealed", "control.terminal", "control.sequence",
        "long.lines", "long.dropped", "long.sealed", "long.terminal", "long.sequence",
        "idle.not_broken", "idle.no_tasks", "host.declared_custom",
        "exec.npm test", "exec.pnpm test", "exec.yarn test", "exec.bun test",
        "exec.npm run build", "exec.npm run lint", "exec.make test", "exec../gradlew test",
        "exec.mvn test", "exec.dotnet test", "exec.echo npm test", "exec.cat test.py",
        "exec.git status", "digest.contentChanged", "digest.limitUnknown", "db.recovered",
    ],
    "legacy_suites": ["v1.4.3.2", "v1.4.3.1", "v1.4.3", "v1.4.2", "v1.4.1"],
    "capture_scenarios": ["F", "A0", "M", "S"],
    "admission_cases": [
        "daily.runtime_paths_external_safe", "daily.template_and_refusal",
        "cycle.limits_20_and_expiry", "cycle.layered_summary_feedback_idempotent",
        "observer.long_10000", "observer.overspeed_fault_visible",
        "workspace.content_and_limit", "exec.classifier_matrix",
        "sqlite.busy_timeout_and_recovery", "host.authorization_matrix",
        "host.unauthorized_zero_reads", "runs.two_processes", "runs.crash_unsealed",
    ],
    "timing_min_pairs": 30,
    "formal_gate": "not_verified",
    "allow_missing_baseline": True,
}


def _status_priority(statuses: list[str]) -> str:
    if "fail" in statuses:
        return "fail"
    if "blocked" in statuses or "not_run" in statuses:
        return "blocked"
    if statuses and all(status == "pass" for status in statuses):
        return "pass"
    return "blocked"


def evaluate_v15(evidence: dict[str, Any], requirements: dict[str, Any]) -> dict[str, Any]:
    """Pure decision function; report and decision consume this result only."""
    daily_statuses: list[str] = []
    daily_reasons: list[str] = []
    checks = evidence.get("checks") or {}
    if not checks:
        daily_statuses.append("blocked"); daily_reasons.append("checks_missing")
    elif not checks.get("valid"):
        daily_statuses.append("blocked")
        daily_reasons.extend(f"checks:{r}" for r in checks.get("reasons", ["invalid"]))
    elif checks.get("version_status") != "match":
        daily_statuses.append("blocked")
        daily_reasons.append(f"checks_version:{checks.get('version_status')}")
    elif checks.get("failed_ids"):
        daily_statuses.append("fail")
        daily_reasons.extend(f"failed_case:{cid}" for cid in checks["failed_ids"])
    else:
        missing = [c for c in requirements["repair_cases"] if c not in checks.get("case_names", [])]
        if missing:
            daily_statuses.append("blocked"); daily_reasons.append("repair_cases_missing")
            daily_reasons.extend(f"missing_case:{c}" for c in missing[:10])
        else:
            daily_statuses.append("pass")

    legacy = evidence.get("legacy") or []
    legacy_by_suite = {item.get("suite"): item for item in legacy if isinstance(item, dict)}
    for suite in requirements["legacy_suites"]:
        item = legacy_by_suite.get(suite)
        if not item:
            daily_statuses.append("blocked"); daily_reasons.append(f"legacy_missing:{suite}")
        elif not item.get("valid"):
            daily_statuses.append("blocked")
            for reason in item.get("reasons", ["invalid"]):
                daily_reasons.append(f"legacy:{suite}:{reason}")
        elif item.get("version_status") != "match":
            daily_statuses.append("blocked"); daily_reasons.append(f"legacy_version:{suite}")
        elif item.get("failed_ids"):
            daily_statuses.append("fail")
            daily_reasons.extend(f"failed_case:{suite}:{cid}" for cid in item["failed_ids"])
        else:
            daily_statuses.append("pass")

    admission = evidence.get("admission") or {}
    admission_cases = admission.get("cases") if isinstance(admission.get("cases"), dict) else {}
    for case_id in requirements["admission_cases"]:
        if case_id in ("cycle.limits_20_and_expiry", "cycle.layered_summary_feedback_idempotent",
                       "daily.template_and_refusal") and case_id not in admission_cases:
            daily_statuses.append("blocked"); daily_reasons.append(f"admission_missing:{case_id}")
        if case_id not in admission_cases:
            if case_id in ("observer.long_10000", "observer.overspeed_fault_visible",
                           "workspace.content_and_limit", "exec.classifier_matrix",
                           "sqlite.busy_timeout_and_recovery", "daily.runtime_paths_external_safe",
                           "host.authorization_matrix", "host.unauthorized_zero_reads",
                           "runs.two_processes", "runs.crash_unsealed"):
                daily_statuses.append("blocked"); daily_reasons.append(f"admission_missing:{case_id}")
            continue
        value = admission_cases[case_id]
        if value is True:
            if case_id in ("daily.runtime_paths_external_safe", "observer.long_10000",
                           "observer.overspeed_fault_visible", "workspace.content_and_limit",
                           "exec.classifier_matrix", "sqlite.busy_timeout_and_recovery",
                           "host.authorization_matrix", "host.unauthorized_zero_reads",
                           "runs.two_processes", "runs.crash_unsealed"):
                daily_statuses.append("pass")
        elif value is False:
            daily_statuses.append("fail"); daily_reasons.append(f"admission_failed:{case_id}")
        else:
            daily_statuses.append("blocked"); daily_reasons.append(f"admission_unknown:{case_id}")
    daily_status = _status_priority(daily_statuses or ["blocked"])
    if not daily_reasons and daily_status != "pass":
        daily_reasons.append("daily_runtime_incomplete")

    capture = evidence.get("capture") or {}
    timing = evidence.get("timing") or {}
    formal = evidence.get("formal_isolation") or {}
    field_statuses: list[str] = []
    field_reasons: list[str] = []
    if daily_status != "pass":
        field_statuses.append(daily_status); field_reasons.append(f"daily_runtime_ready_{daily_status}")
    if not capture or capture.get("status") != "pass":
        status = (capture or {}).get("status", "blocked")
        field_statuses.append("fail" if status == "fail" else "blocked")
        for reason in capture.get("reasons", ["capture_missing"]):
            field_reasons.append(f"capture:{reason}")
        if not capture.get("reasons"):
            field_reasons.append("capture_incomplete")
    else:
        field_statuses.append("pass")
    if not timing or timing.get("status") != "pass":
        status = (timing or {}).get("status", "blocked")
        field_statuses.append("fail" if status == "fail" else "blocked")
        for reason in timing.get("failure_reasons", []) + timing.get("blocking_reasons", []):
            field_reasons.append(f"timing:{reason}")
        if not (timing.get("failure_reasons") or timing.get("blocking_reasons")):
            field_reasons.append("timing_incomplete")
    else:
        field_statuses.append("pass")
    for case_id in requirements["admission_cases"]:
        value = admission_cases.get(case_id)
        if case_id not in admission_cases:
            field_statuses.append("blocked"); field_reasons.append(f"admission_missing:{case_id}")
        elif value is True:
            field_statuses.append("pass")
        elif value is False:
            field_statuses.append("fail"); field_reasons.append(f"admission_failed:{case_id}")
        else:
            field_statuses.append("blocked"); field_reasons.append(f"admission_unknown:{case_id}")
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
    if baseline.get("status") in (None, "missing", "not_run"):
        field_reasons.append(f"baseline:{baseline.get('status', 'not_run')}")
    elif baseline.get("status") == "provided" and baseline.get("valid") is False:
        field_statuses.append("blocked"); field_reasons.append("baseline_invalid")
    field_status = _status_priority(field_statuses or ["blocked"])
    if not field_reasons and field_status != "pass":
        field_reasons.append("field_capture_incomplete")

    feedback_ok = admission_cases.get("cycle.layered_summary_feedback_idempotent") is True
    feedback_missing = "cycle.layered_summary_feedback_idempotent" not in admission_cases
    feedback_status = "pass" if feedback_ok else ("blocked" if feedback_missing else "fail")
    feedback_reasons = [] if feedback_ok else ["feedback_admission_missing" if feedback_missing else "feedback_admission_failed"]
    field_start_payload = evidence.get("field_start") or {}
    started = (field_start_payload.get("enabled") is True
               and isinstance(field_start_payload.get("started_at"), str)
               and bool(field_start_payload.get("started_at"))
               and isinstance(field_start_payload.get("allowed_projects"), list)
               and len(field_start_payload.get("allowed_projects")) > 0)
    return {
        "schema": "adaptive-pi-v1.5-decision-status-1",
        "daily_runtime_ready": {"status": daily_status, "reasons": sorted(set(daily_reasons))},
        "field_capture_ready": {"status": field_status, "reasons": sorted(set(field_reasons))},
        "feedback_ready": {"status": feedback_status, "reasons": sorted(set(feedback_reasons))},
        "formal_gate_verified": {"status": "not_verified", "reasons": ["formal_acceptance_not_executed_this_round"]},
        "field_started": {"status": "started" if started else "not_started",
                          "reasons": [] if started else ["no_local_start_record"]},
        "requirements_schema": requirements.get("schema"),
    }


def _load(path: Path | None) -> tuple[Any, str | None]:
    if path is None:
        return None, "missing"
    try:
        return json.loads(path.read_text(encoding="utf-8")), None
    except Exception as error:  # noqa: BLE001
        return None, f"invalid_json:{type(error).__name__}"


def validate_result(path: Path | None, *, script: Path, candidate_commit: str | None,
                    suite: str, require_script_digest: bool = True) -> dict[str, Any]:
    payload, error = _load(path if path and path.exists() else None)
    if error:
        return {"suite": suite, "valid": False, "reasons": [error], "failed_ids": [],
                "case_names": [], "version_status": "unknown"}
    wrapper = payload if isinstance(payload, dict) else {}
    inner = wrapper.get("result") if isinstance(wrapper.get("result"), dict) else wrapper
    reasons: list[str] = []
    meta_commit = wrapper.get("candidate_commit") or inner.get("candidate_commit")
    version_status = "match" if meta_commit and candidate_commit and meta_commit == candidate_commit else "unknown"
    if meta_commit and candidate_commit and meta_commit != candidate_commit:
        version_status = "candidate_commit_mismatch"; reasons.append("candidate_commit_mismatch")
    script_sha = wrapper.get("test_script_sha256") or inner.get("test_script_sha256")
    if require_script_digest:
        expected = hashlib.sha256(script.read_bytes()).hexdigest() if script.exists() else None
        if not script_sha:
            reasons.append("test_script_digest_missing"); version_status = "test_script_digest_missing"
        elif expected and script_sha != expected:
            reasons.append("test_script_digest_mismatch"); version_status = "test_script_digest_mismatch"
    if inner.get("mode") != "fixed":
        reasons.append("result_mode_not_fixed")
    passed, total, results = inner.get("passed"), inner.get("total"), inner.get("results")
    if not isinstance(passed, int) or isinstance(passed, bool) or not isinstance(total, int) or isinstance(total, bool):
        reasons.append("invalid_pass_total"); passed, total = 0, 0
    if not isinstance(results, list) or not results:
        reasons.append("empty_or_missing_results"); results = []
    names: list[str] = []
    failed: list[str] = []
    ok_count = 0
    for i, item in enumerate(results):
        if not isinstance(item, dict) or not isinstance(item.get("name"), str) or not item.get("name"):
            reasons.append(f"missing_case_id:{i}"); continue
        if not isinstance(item.get("ok"), bool):
            reasons.append(f"invalid_ok:{item.get('name')}"); continue
        names.append(item["name"]); ok_count += int(item["ok"])
        if not item["ok"]:
            failed.append(item["name"])
    if len(names) != len(set(names)):
        reasons.append("duplicate_case_id")
    if results and total != len(results):
        reasons.append("total_row_count_mismatch")
    if results and passed != ok_count:
        reasons.append("passed_ok_count_mismatch")
    return {"suite": suite, "valid": not reasons, "reasons": sorted(set(reasons)),
            "passed": passed, "total": total, "failed_ids": sorted(set(failed)),
            "case_names": names, "version_status": version_status}


def _write_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def build(capture: Path, timing: Path, out: Path, *, fixed_result: Path, baseline_result: Path | None = None,
          legacy_results: list[tuple[str, Path]] | None = None, admission_result: Path | None = None,
          formal_result: Path | None = None, field_start: Path | None = None,
          requirements: dict[str, Any] | None = None) -> dict[str, Any]:
    reqs = requirements or REQUIREMENTS
    out.mkdir(parents=True, exist_ok=True)
    try:
        candidate = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=REPO, text=True,
                                            stderr=subprocess.DEVNULL).strip()
    except Exception:  # noqa: BLE001
        candidate = None
    checks = validate_result(fixed_result, script=REPO / "tools/adaptive_pi_v15_checks.py",
                             candidate_commit=candidate, suite="v1.5", require_script_digest=True)
    _write_json(out / "fixed.json", {"candidate_commit": candidate,
        "command": "python3 -B tools/adaptive_pi_v15_checks.py --repo . --expect fixed --json",
        "exit_code": 0 if checks["valid"] and not checks["failed_ids"] else 1, "test_script_sha256":
        hashlib.sha256((REPO / "tools/adaptive_pi_v15_checks.py").read_bytes()).hexdigest(),
        "result": checks})
    legacy = []
    for suite, path in legacy_results or []:
        legacy.append(validate_result(path, script=REPO / "tools/adaptive_pi_v15_checks.py",
                                      candidate_commit=candidate, suite=suite, require_script_digest=False))
    _write_json(out / "legacy-regressions.json", legacy)
    if baseline_result and baseline_result.exists():
        base_raw, base_error = _load(baseline_result)
        inner = base_raw.get("result") if isinstance(base_raw, dict) and isinstance(base_raw.get("result"), dict) else base_raw
        base_valid = (base_error is None and isinstance(inner, dict)
                      and isinstance(inner.get("passed"), int) and isinstance(inner.get("total"), int)
                      and inner.get("passed") == inner.get("total") and isinstance(inner.get("results"), list)
                      and len(inner.get("results", [])) == inner.get("total") and inner.get("total", 0) > 0)
        baseline = {"status": "provided" if base_error is None else "invalid",
                    "baseline_commit": (base_raw or {}).get("baseline_commit") if isinstance(base_raw, dict) else None,
                    "candidate_commit": candidate, "valid": base_valid,
                    "result": inner if base_error is None else None, "error": base_error}
    else:
        baseline = {"status": "not_run", "candidate_commit": candidate, "valid": False,
                    "result": None, "reason": "baseline result not provided; no fallback success synthesized"}
    _write_json(out / "baseline.json", baseline)
    capture_validation = v1432eval.validate_capture(capture)
    _write_json(out / "privacy.json", {"capture_status": capture_validation["status"],
        "scenarios": {name: item.get("privacy") for name, item in capture_validation.get("scenarios", {}).items()}})
    v1432eval.build_observer(capture, out / "host-capture")
    shutil.copy2(out / "host-capture" / "summary.json", out / "host-capture-summary.json") if False else None
    timing_validation = v1432eval.validate_timing(timing)
    _write_json(out / "timing-validation.json", timing_validation)
    if timing.exists():
        shutil.copy2(timing, out / "timing.json")
    else:
        _write_json(out / "timing.json", timing_validation)
    admission_payload, admission_error = _load(admission_result if admission_result and admission_result.exists() else None)
    admission = admission_payload if isinstance(admission_payload, dict) else {"cases": {}, "error": admission_error}
    if admission_result and admission_result.exists():
        _write_json(out / "admission.json", admission)
    formal_validation = v1432eval.validate_formal_isolation(formal_result)
    if formal_result and formal_result.exists():
        shutil.copy2(formal_result, out / "formal-matrix.json")
    field_start_payload, _ = _load(field_start if field_start and field_start.exists() else None)
    if isinstance(field_start_payload, dict):
        _write_json(out / "field-start.json", field_start_payload)
    evidence = {
        "checks": checks, "legacy": legacy, "capture": capture_validation,
        "timing": timing_validation, "admission": admission,
        "formal_isolation": formal_validation, "baseline": baseline,
        "field_start": field_start_payload if isinstance(field_start_payload, dict) else {},
    }
    evaluated = evaluate_v15(evidence, reqs)
    decision = {
        "version": "1.5", "schema": "adaptive-pi-v1.5-decision-1",
        "engineering_status": {
            "daily_runtime_ready": evaluated["daily_runtime_ready"]["status"],
            "field_capture_ready": evaluated["field_capture_ready"]["status"],
            "feedback_ready": evaluated["feedback_ready"]["status"],
            "formal_gate_verified": evaluated["formal_gate_verified"]["status"],
            "field_started": evaluated["field_started"]["status"],
        },
        "status_details": evaluated,
        "reason_codes": sorted(set(
            evaluated["daily_runtime_ready"]["reasons"] + evaluated["field_capture_ready"]["reasons"]
            + evaluated["feedback_ready"]["reasons"] + evaluated["formal_gate_verified"]["reasons"]
            + evaluated["field_started"]["reasons"])),
        "economic_decision": "HOLD_DATA",
        "prior_047D": "HOLD_COVERAGE", "prior_047H": "frozen_no_claim",
        "future_047_CF": {"selected": False, "execute": False},
        "production_default_change": False, "d2_release": False, "online_requests": 0,
        "candidate_commit": candidate,
        "next_action": ("enable_bounded_descriptive_field_cycle_in_user_selected_project"
                        if evaluated["daily_runtime_ready"]["status"] == "pass"
                        and evaluated["field_capture_ready"]["status"] == "pass"
                        and evaluated["feedback_ready"]["status"] == "pass"
                        and evaluated["field_started"]["status"] == "not_started"
                        else "repair_first_blocking_daily_or_capture_evidence"),
    }
    _write_json(out / "decision.json", decision)
    summary = {
        "version": "1.5", "schema": "adaptive-pi-v1.5-summary-1",
        "engineering_status": decision["engineering_status"],
        "reason_codes": decision["reason_codes"],
        "checks": {"valid": checks["valid"], "passed": checks.get("passed"), "total": checks.get("total"),
                   "failed_ids": checks.get("failed_ids", []), "version_status": checks["version_status"]},
        "legacy": [{"suite": item["suite"], "valid": item["valid"], "passed": item.get("passed"),
                    "total": item.get("total"), "version_status": item.get("version_status")}
                   for item in legacy],
        "capture_status": capture_validation["status"],
        "timing_status": timing_validation["status"],
        "timing_summary": timing_validation.get("summary"),
        "admission": {"status": admission.get("cases") and "present" if admission.get("cases") else "missing",
                      "passed": sum(1 for v in (admission.get("cases") or {}).values() if v is True),
                      "total": len(admission.get("cases") or {})},
        "formal_isolation_status": formal_validation["status"],
        "baseline_status": baseline["status"],
        "candidate_commit": candidate,
        "economic_decision": "HOLD_DATA", "online_requests": 0, "production_default_change": False,
    }
    _write_json(out / "summary.json", summary)
    return summary


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--capture", type=Path, required=True)
    ap.add_argument("--timing", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--fixed-result", type=Path, required=True)
    ap.add_argument("--baseline-result", type=Path)
    ap.add_argument("--legacy", action="append", default=[], help="suite=path")
    ap.add_argument("--admission-result", type=Path, required=True)
    ap.add_argument("--formal-result", type=Path)
    ap.add_argument("--field-start", type=Path)
    args = ap.parse_args()
    legacy = []
    for item in args.legacy:
        suite, sep, path = item.partition("=")
        if not sep:
            ap.error("--legacy expects suite=path")
        legacy.append((suite, Path(path)))
    try:
        summary = build(args.capture, args.timing, args.out, fixed_result=args.fixed_result,
                        baseline_result=args.baseline_result, legacy_results=legacy,
                        admission_result=args.admission_result, formal_result=args.formal_result,
                        field_start=args.field_start)
    except Exception as error:  # noqa: BLE001
        print(f"collector execution error: {type(error).__name__}: {error}", file=sys.stderr)
        return 2
    print(json.dumps(summary, indent=2, ensure_ascii=False))
    return 0 if (summary["engineering_status"]["daily_runtime_ready"] == "pass"
                 and summary["engineering_status"]["field_capture_ready"] == "pass") else 1


if __name__ == "__main__":
    raise SystemExit(main())
