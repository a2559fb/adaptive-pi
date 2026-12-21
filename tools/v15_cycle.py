"""v1.5 local field-cycle control, layered summary and minimal report helpers.

This module reads/writes only explicitly supplied local cycle directories.
It never calls providers, injects model context, or changes production policy.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import v1432_cycle

SCHEMA_TEMPLATE = "adaptive-pi-field-template-v1.5-1"
SCHEMA_MANIFEST = "adaptive-pi-field-manifest-v1.5-1"


def load_yaml(path: Path) -> dict[str, Any]:
    out = subprocess.check_output(
        ["node", "-e", "console.log(JSON.stringify(require('yaml').parse(require('fs').readFileSync(0,'utf8'))))"],
        input=path.read_bytes(), cwd=Path(__file__).resolve().parents[1])
    value = json.loads(out)
    if not isinstance(value, dict):
        raise ValueError("template must be a YAML object")
    return value


def _get(data: dict[str, Any], dotted: str, default: Any = None) -> Any:
    cur: Any = data
    for part in dotted.split("."):
        if not isinstance(cur, dict) or part not in cur:
            return default
        cur = cur[part]
    return cur


def validate_template(template: dict[str, Any]) -> dict[str, Any]:
    reasons: list[str] = []
    if template.get("schema") != SCHEMA_TEMPLATE:
        reasons.append("schema_mismatch")
    if template.get("purpose") != "descriptive_only":
        reasons.append("purpose_must_be_descriptive_only")
    if template.get("enabled") is not False:
        reasons.append("template_must_be_disabled")
    if template.get("source") != "field_observation":
        reasons.append("source_must_be_field_observation")
    allow = _get(template, "scope.project_allowlist", [])
    if not isinstance(allow, list):
        reasons.append("project_allowlist_invalid")
    if _get(template, "scope.single_active_collector") is not True:
        reasons.append("single_active_collector_required")
    if _get(template, "scope.require_local_root_binding") is not True:
        reasons.append("root_binding_required")
    if _get(template, "runtime.auto_migrate_legacy") is not False:
        reasons.append("auto_migrate_must_be_false")
    if _get(template, "runtime.auto_prune_worktrees") is not False:
        reasons.append("auto_prune_must_be_false")
    if _get(template, "runtime.storage") != "user_external":
        reasons.append("storage_must_be_user_external")
    for key, wanted in (
        ("privacy.raw_content_in_research", False), ("privacy.upload", False),
        ("privacy.export_raw_runtime_trace", False), ("privacy.export_join_keys", False),
        ("privacy.exclude_revoked", True), ("feedback.inject_into_model", False),
        ("feedback.write_to_memory", False), ("feedback.auto_route", False),
        ("analysis.verified_only_primary", True), ("analysis.separate_partial", True),
        ("analysis.include_unknown_counts", True), ("analysis.formal_d0", False),
        ("analysis.execute_047_cf", False), ("analysis.production_default_change", False),
        ("analysis.d2_release", False), ("verification.auto_run_baseline", False),
        ("verification.allow_inferred_pass", False),
    ):
        if _get(template, key) is not wanted:
            reasons.append(f"policy_violation:{key}")
    if _get(template, "analysis.extra_provider_requests", 0) != 0:
        reasons.append("extra_provider_requests_nonzero")
    if _get(template, "observer.destructive_retention") is not False:
        reasons.append("destructive_retention_forbidden")
    max_tasks = _get(template, "cycle.max_accepted_tasks", 0)
    max_hours = _get(template, "cycle.max_elapsed_hours", 0)
    min_patterns = _get(template, "cycle.min_tasks_for_patterns", 0)
    if not isinstance(max_tasks, int) or max_tasks <= 0:
        reasons.append("invalid_max_accepted_tasks")
    if not isinstance(max_hours, int) or max_hours <= 0:
        reasons.append("invalid_max_elapsed_hours")
    if not isinstance(min_patterns, int) or min_patterns < 0 or min_patterns > max_tasks:
        reasons.append("invalid_min_tasks_for_patterns")
    return {
        "valid": not reasons, "reasons": sorted(set(reasons)),
        "template_enabled": template.get("enabled") is True,
        "project_allowlist": allow if isinstance(allow, list) else [],
        "cycle_limits": {"max_accepted_tasks": max_tasks, "max_elapsed_hours": max_hours,
                         "stop_on_first_limit": _get(template, "cycle.stop_on_first_limit") is True},
    }


def prepare_start(template: dict[str, Any], *, project_binding: str | None,
                  project_root: str, now: datetime | None = None,
                  cycle_dir: Path | None = None) -> dict[str, Any]:
    validation = validate_template(template)
    reasons = list(validation["reasons"])
    allow = validation["project_allowlist"]
    if not project_binding:
        reasons.append("missing_project_binding")
    elif project_binding not in allow:
        reasons.append("project_not_allowlisted")
    if not allow:
        reasons.append("empty_project_allowlist")
    if not project_root or not os.path.isabs(project_root):
        reasons.append("root_must_be_absolute")
    if cycle_dir is not None:
        if cycle_dir.exists() and (cycle_dir.is_symlink() or not cycle_dir.is_dir()):
            reasons.append("unsafe_cycle_directory")
        if cycle_dir.is_relative_to(Path(project_root).resolve()) if project_root else False:
            reasons.append("cycle_directory_inside_workspace")
        lock = cycle_dir / "collector.lock"
        if lock.exists():
            reasons.append("collector_busy")
    # Legacy single-file observer env conflicts with cycle directory mode.
    if os.environ.get("ADAPTIVE_PI_V143_OBSERVER_FILE") and os.environ.get("ADAPTIVE_PI_V1432_OBSERVER_DIR"):
        reasons.append("observer_config_conflict")
    if template.get("enabled") is True:
        reasons.append("prepared_template_must_be_disabled_before_start")
    return {
        "ready": not reasons, "state": "prepared" if not reasons else "disabled",
        "reasons": sorted(set(reasons)), "project_binding": project_binding,
        "project_root": project_root, "rationale": "explicit local start binds the current root; empty list or mismatch refuses",
    }


def start_cycle(template: dict[str, Any], *, cycle_dir: Path, cycle_id: str,
                project_binding: str, project_root: str, now: datetime | None = None,
                template_path: Path | None = None) -> dict[str, Any]:
    now = now or datetime.now(timezone.utc)
    check = prepare_start(template, project_binding=project_binding, project_root=project_root,
                          now=now, cycle_dir=cycle_dir)
    if not check["ready"]:
        return {"started": False, "state": "disabled", "reasons": check["reasons"]}
    if not cycle_id or "/" in cycle_id or ".." in cycle_id:
        return {"started": False, "state": "disabled", "reasons": ["invalid_cycle_id"]}
    cycle_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    try:
        fd = os.open(cycle_dir / "collector.lock", os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        try:
            os.write(fd, f"{os.getpid()} {now.isoformat()}\n".encode())
        finally:
            os.close(fd)
    except FileExistsError:
        return {"started": False, "state": "disabled", "reasons": ["collector_busy"]}
    limit_hours = int(_get(template, "cycle.max_elapsed_hours", 168))
    max_tasks = int(_get(template, "cycle.max_accepted_tasks", 20))
    started = now.astimezone(timezone.utc)
    deadline = started + __import__("datetime").timedelta(hours=limit_hours)
    manifest = {
        "schema": SCHEMA_MANIFEST, "cycle_id": cycle_id,
        "enabled": True, "purpose": "descriptive_only",
        "source": "field_observation",
        "project_binding": project_binding,
        "project_root": project_root,
        "cycle": {
            "started_at": started.isoformat().replace("+00:00", "Z"),
            "deadline_at": deadline.isoformat().replace("+00:00", "Z"),
            "timezone": _get(template, "cycle.timezone", "Asia/Shanghai"),
            "max_accepted_tasks": max_tasks, "max_elapsed_hours": limit_hours,
            "stop_on_first_limit": _get(template, "cycle.stop_on_first_limit") is True,
            "min_tasks_for_patterns": _get(template, "cycle.min_tasks_for_patterns", 10),
        },
        "privacy": _get(template, "privacy", {}),
        "observer": _get(template, "observer", {}),
        "feedback_enabled": _get(template, "feedback.enabled", False) is True,
        "template_sha256": hashlib.sha256(template_path.read_bytes()).hexdigest() if template_path and template_path.exists() else None,
    }
    tmp = tempfile.NamedTemporaryFile("w", dir=cycle_dir, delete=False, prefix=".manifest-", encoding="utf-8")
    try:
        json.dump(manifest, tmp, indent=2, ensure_ascii=False); tmp.write("\n"); tmp.flush()
        os.fsync(tmp.fileno())
    finally:
        tmp.close()
    os.chmod(tmp.name, 0o600)
    os.replace(tmp.name, cycle_dir / "manifest.json")
    if not (cycle_dir / "enrollment.jsonl").exists():
        (cycle_dir / "enrollment.jsonl").write_text("", encoding="utf-8")
        os.chmod(cycle_dir / "enrollment.jsonl", 0o600)
    return {"started": True, "state": "active", "manifest": manifest}


def _parse_time(value: str | None) -> datetime | None:
    if not value:
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None


def cycle_state(manifest: dict[str, Any], *, now: datetime, accepted_tasks: int) -> dict[str, Any]:
    if manifest.get("sealed_at"):
        return {"state": "sealed", "can_enroll": False, "reason": "sealed"}
    if manifest.get("stopped_at"):
        return {"state": "stopped", "can_enroll": False, "reason": "manual_stop"}
    if manifest.get("quarantined"):
        return {"state": "quarantined", "can_enroll": False, "reason": "quarantined"}
    cycle = manifest.get("cycle", {})
    started = _parse_time(cycle.get("started_at"))
    deadline = _parse_time(cycle.get("deadline_at"))
    max_tasks = int(cycle.get("max_accepted_tasks", 20))
    if started and now < started:
        return {"state": "quarantined", "can_enroll": False, "reason": "clock_regression"}
    if deadline and now >= deadline:
        return {"state": "expired", "can_enroll": False, "reason": "deadline_reached"}
    if accepted_tasks >= max_tasks:
        return {"state": "draining", "can_enroll": False, "reason": "quota_reached"}
    return {"state": "active", "can_enroll": True, "reason": "accepting"}


def enroll_task(cycle_dir: Path, *, study_task_id: str, project_binding: str,
                initial_resource: str, initial_effort: str, now: datetime | None = None,
                session_key: str = "unknown") -> dict[str, Any]:
    now = now or datetime.now(timezone.utc)
    manifest = json.loads((cycle_dir / "manifest.json").read_text(encoding="utf-8"))
    records = []
    enrollment = cycle_dir / "enrollment.jsonl"
    if enrollment.exists():
        for line in enrollment.read_text(encoding="utf-8").splitlines():
            if line.strip():
                records.append(json.loads(line))
    if any(r.get("study_task_id") == study_task_id for r in records):
        return {"enrolled": False, "duplicate": True, "state": cycle_state(manifest, now=now, accepted_tasks=len(records))}
    state = cycle_state(manifest, now=now, accepted_tasks=len(records))
    if not state["can_enroll"]:
        return {"enrolled": False, "state": state}
    if project_binding != manifest.get("project_binding"):
        return {"enrolled": False, "state": {"state": "disabled", "can_enroll": False, "reason": "project_mismatch"}}
    record = {
        "study_task_id": study_task_id, "project_id": manifest.get("project_binding"),
        "session_key": session_key, "initial_resource": initial_resource,
        "initial_effort": initial_effort, "mode": "descriptive_only",
        "enrolled_at": now.astimezone(timezone.utc).isoformat().replace("+00:00", "Z"),
    }
    with enrollment.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps(record, ensure_ascii=False) + "\n")
    os.chmod(enrollment, 0o600)
    return {"enrolled": True, "record": record,
            "state": cycle_state(manifest, now=now, accepted_tasks=len(records) + 1)}


def load_enrollment(cycle_dir: Path) -> list[dict[str, Any]]:
    path = cycle_dir / "enrollment.jsonl"
    if not path.exists():
        return []
    out = []
    for line in path.read_text(encoding="utf-8").splitlines():
        if line.strip():
            try:
                value = json.loads(line)
                if isinstance(value, dict):
                    out.append(value)
            except ValueError:
                pass
    return out


def summarize_cycle_v15(cycle_dir: Path | str, *, cutoff_ms: int | None = None) -> dict[str, Any]:
    root = Path(cycle_dir)
    manifest_path = root / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8")) if manifest_path.is_file() else {}
    enrollment = load_enrollment(root)
    run_summary = v1432_cycle.summarize_cycle(root, cutoff_ms=cutoff_ms)
    verified_rows: list[dict[str, Any]] = []
    partial_rows: list[dict[str, Any]] = []
    quarantined_count = 0
    idle_runs: list[str] = []
    unsealed_run_ids: list[str] = []
    for run in run_summary["runs"]:
        rid = run["runId"]
        if run["quarantined"]:
            quarantined_count += 1
            continue
        if run["sealed"] and run["event_count"] == 0:
            idle_runs.append(rid)
            continue
        if run["sealed"]:
            verified_rows.extend(run["rows"])
        else:
            unsealed_run_ids.append(rid)
            partial_rows.extend(run["rows"])
    enrolled_ids = {str(r.get("study_task_id")) for r in enrollment if r.get("study_task_id")}
    seen_ids = {str(row.get("taskId")) for row in verified_rows + partial_rows}
    missing_enrollment = sorted(enrolled_ids - seen_ids)
    unenrolled_rows = sorted(seen_ids - enrolled_ids)
    feedback = load_feedback(root)
    return {
        "schema": "adaptive-pi-v1.5-cycle-summary-1",
        "cycle_id": manifest.get("cycle_id"),
        "manifest_status": "present" if manifest else "missing",
        "cycle_state": manifest.get("sealed_at") and "sealed" or manifest.get("stopped_at") and "stopped"
                        or manifest.get("quarantined") and "quarantined" or "active/unknown",
        "enrollment_count": len(enrollment),
        "verified_rows": sorted(verified_rows, key=lambda r: (r.get("runId", ""), r.get("taskId", ""))),
        "partial_rows": sorted(partial_rows, key=lambda r: (r.get("runId", ""), r.get("taskId", ""))),
        "verified_row_count": len(verified_rows),
        "partial_row_count": len(partial_rows),
        "quarantined_count": quarantined_count,
        "idle_runs": sorted(idle_runs),
        "idle_run_count": len(idle_runs),
        "unsealed_runs": sorted(unsealed_run_ids),
        "missing_enrollment": missing_enrollment,
        "unenrolled_rows": unenrolled_rows,
        "run_count": run_summary["run_count"],
        "sealed_run_count": run_summary["sealed_run_count"],
        "unknown_source_count": sum(1 for row in verified_rows if row.get("source") not in ("prospective", "field_observation", "mock")),
        "feedback": feedback,
        "gaps": run_summary.get("gaps", []),
        "incidents": run_summary.get("incidents", []),
        "primary_verified_only": True,
    }


def load_feedback(cycle_dir: Path) -> dict[str, Any]:
    path = cycle_dir / "feedback" / "feedback.jsonl"
    records: list[dict[str, Any]] = []
    if path.is_file():
        for line in path.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            try:
                value = json.loads(line)
                if isinstance(value, dict):
                    records.append(value)
            except ValueError:
                continue
    revoked = {r.get("supersedes") for r in records if r.get("revoked") is True}
    effective = [r for r in records if r.get("revoked") is not True and r.get("feedbackId") not in revoked]
    counts = {verdict: sum(1 for r in effective if r.get("verdict") == verdict)
              for verdict in ("good", "partial", "failed")}
    return {
        "records": len(records), "effective": len(effective), "revoked": max(0, len(records) - len(effective)),
        "verdicts": counts, "unlabelled": sum(1 for r in effective if r.get("verdict") in (None, "unknown")),
        "injected_into_model": False, "written_to_memory": False,
    }


def render_report(summary: dict[str, Any]) -> str:
    lines = [
        "# Adaptive Pi v1.5 field cycle report",
        "",
        "## Data credibility",
        f"- cycle={summary.get('cycle_id')} state={summary.get('cycle_state')} manifest={summary.get('manifest_status')}",
        f"- enrollment={summary.get('enrollment_count')} verified_rows={summary.get('verified_row_count')} "
        f"partial_rows={summary.get('partial_row_count')} quarantined={summary.get('quarantined_count')} "
        f"idle_runs={summary.get('idle_run_count')} missing_enrollment={len(summary.get('missing_enrollment', []))}",
        f"- unsealed_runs={len(summary.get('unsealed_runs', []))} unenrolled_rows={len(summary.get('unenrolled_rows', []))}",
        "",
        "## Findings",
        "- Primary statistics include only verified sealed rows; partial/unsealed rows remain separate.",
        "- Pure Flash observations describe execution and failure types and do not estimate Astra savings.",
        f"- Feedback effective={summary.get('feedback', {}).get('effective', 0)} "
        f"unlabelled={summary.get('feedback', {}).get('unlabelled', 0)} "
        f"revoked={summary.get('feedback', {}).get('revoked', 0)}",
        "",
        "## Next step",
        "- Pause or propose one separately frozen follow-up only after inspecting missing evidence and the strongest counterexample.",
        "",
    ]
    return "\n".join(lines)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    sub = ap.add_subparsers(dest="command", required=True)
    p_validate = sub.add_parser("validate-template")
    p_validate.add_argument("template", type=Path)
    p_summary = sub.add_parser("summary")
    p_summary.add_argument("--cycle", type=Path, required=True)
    p_summary.add_argument("--out", type=Path)
    p_summary.add_argument("--report", type=Path)
    args = ap.parse_args()
    if args.command == "validate-template":
        payload = validate_template(load_yaml(args.template))
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        raise SystemExit(0 if payload["valid"] else 1)
    summary = summarize_cycle_v15(args.cycle)
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(json.dumps(summary, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    if args.report:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(render_report(summary), encoding="utf-8")
    print(json.dumps(summary, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
