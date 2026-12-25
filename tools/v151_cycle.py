"""v1.5.1 independent cycle reconciliation and minimal report.

Reads the sealed/provisional snapshot plus per-run event files and close
receipts, reuses v1432_cycle integrity checks, and refuses to turn missing or
contradictory evidence into a trustworthy zero-task report.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import sys
from pathlib import Path
from typing import Any

import v142_reduce as reducer
import v1432_cycle
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

SNAPSHOT_SCHEMA = "adaptive-pi-v1.5.1-snapshot-1"
MANIFEST_SCHEMA = "adaptive-pi-v1.5.1-manifest-1"
REPORT_SCHEMA = "adaptive-pi-v1.5.1-report-1"
ASTRA = "openai-codex/gpt-6.3-astra"
FLASH = "USTC/deepseek-flash"


class ReportError(Exception):
    def __init__(self, message: str, *, exit_code: int = 2, details: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.exit_code = exit_code
        self.details = details or {}


def canonical_json(value: Any) -> str:
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"))


def compact_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _load_json(path: Path, what: str) -> dict[str, Any]:
    if not path.is_file():
        raise ReportError(f"{what}_missing")
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except Exception as error:  # noqa: BLE001
        raise ReportError(f"{what}_unparseable:{type(error).__name__}") from error
    if not isinstance(value, dict):
        raise ReportError(f"{what}_not_object")
    return value


def _sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def validate_snapshot(snapshot: dict[str, Any]) -> None:
    if snapshot.get("schema") != SNAPSHOT_SCHEMA or snapshot.get("snapshot_version") != 1:
        raise ReportError("snapshot_schema_version_mismatch")
    required = ["cycle", "enrollments", "bindings", "feedback", "episodes", "episode_tasks"]
    for key in required:
        if not isinstance(snapshot.get(key), (dict if key == "cycle" else list)):
            raise ReportError(f"snapshot_missing:{key}")
    stored = snapshot.get("snapshot_digest")
    copy = dict(snapshot)
    copy.pop("snapshot_digest", None)
    expected = hashlib.sha256(compact_json(copy).encode("utf-8")).hexdigest()
    if stored != expected:
        raise ReportError("snapshot_digest_mismatch", details={"stored": stored, "expected": expected})


def _effective_feedback(rows: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    superseded = {r.get("supersedes") for r in rows if r.get("supersedes")}
    effective: list[dict[str, Any]] = []
    revoked_rows = 0
    for row in sorted(rows, key=lambda r: int(r.get("seq", 0))):
        if row.get("kind") == "revoke" or row.get("revoked") == 1:
            revoked_rows += 1
        if row.get("revoked") == 0 and row.get("kind") != "revoke" and row.get("feedback_id") not in superseded:
            try:
                tags = json.loads(row.get("tags_json") or "[]")
            except ValueError:
                tags = []
            effective.append({**row, "tags": tags if isinstance(tags, list) else []})
    verdicts = {v: sum(1 for r in effective if r.get("verdict") == v) for v in ("good", "partial", "failed")}
    return effective, {
        "records": len(rows), "effective_records": len(effective),
        "revoked_records": len(rows) - len(effective), "revoke_rows": revoked_rows,
        "verdicts": verdicts,
        "tags": sorted({t for r in effective for t in r.get("tags", [])}),
    }


def reconcile_cycle(
    cycle_dir: Path | str,
    *,
    strong_resources: list[str] | set[str] | tuple[str, ...] | None = None,
    cheap_resources: list[str] | set[str] | tuple[str, ...] | None = None,
) -> dict[str, Any]:
    root = Path(cycle_dir)
    manifest_path = root / "manifest.json"
    snapshot_path = root / "snapshot.json"
    manifest = _load_json(manifest_path, "manifest")
    if manifest.get("schema") != MANIFEST_SCHEMA:
        raise ReportError("manifest_schema_mismatch")
    if manifest.get("purpose") != "descriptive_only" or manifest.get("source") != "field_observation":
        raise ReportError("manifest_scope_mismatch")
    cycle_manifest = manifest.get("cycle")
    if not isinstance(cycle_manifest, dict) or not cycle_manifest.get("started_at") or not cycle_manifest.get("deadline_at"):
        raise ReportError("manifest_cycle_fields_missing")
    timezone_name = cycle_manifest.get("timezone")
    if not isinstance(timezone_name, str) or not timezone_name:
        raise ReportError("manifest_timezone_missing")
    try:
        ZoneInfo(timezone_name)
    except (ZoneInfoNotFoundError, ValueError):
        raise ReportError("manifest_timezone_invalid")
    snapshot = _load_json(snapshot_path, "snapshot")
    validate_snapshot(snapshot)
    cycle = snapshot["cycle"]
    if cycle.get("cycle_id") != manifest.get("cycle_id"):
        raise ReportError("cycle_id_mismatch")
    if cycle.get("project_binding") != manifest.get("project_binding"):
        raise ReportError("project_binding_mismatch")
    if cycle.get("manifest_digest") and cycle.get("manifest_digest") != _sha(manifest_path):
        raise ReportError("manifest_digest_mismatch")
    if cycle.get("template_sha256") != manifest.get("template_sha256"):
        raise ReportError("template_digest_mismatch")
    started = cycle.get("started_at") or cycle_manifest.get("started_at")
    deadline = cycle.get("deadline_at") or cycle_manifest.get("deadline_at")
    if not started or not deadline:
        raise ReportError("cycle_time_bounds_missing")
    try:
        from datetime import datetime
        def parse_t(value: str) -> datetime:
            return datetime.fromisoformat(value.replace("Z", "+00:00"))
        started_dt = parse_t(started)
        deadline_dt = parse_t(deadline)
    except Exception as error:  # noqa: BLE001
        raise ReportError("cycle_time_format_invalid") from error
    if deadline_dt <= started_dt:
        raise ReportError("cycle_time_bounds_invalid")
    state = str(cycle.get("state"))
    provisional = bool(snapshot.get("provisional")) or state != "sealed"
    if state == "sealed":
        sealed_at = cycle.get("sealed_at")
        if not sealed_at:
            raise ReportError("sealed_at_missing")
        if cycle.get("template_sha256") is None or not cycle.get("project_binding"):
            raise ReportError("sealed_cycle_identity_missing")

    runs_summary = v1432_cycle.summarize_cycle(root)
    runs_by_id = {run["runId"]: run for run in runs_summary["runs"]}
    enrollments = snapshot["enrollments"]
    bindings = snapshot["bindings"]
    binding_by_run: dict[str, dict[str, Any]] = {}
    duplicate_binding = False
    for item in bindings:
        rid = str(item.get("run_id"))
        if rid in binding_by_run:
            duplicate_binding = True
        binding_by_run[rid] = item
    enrolled_ids = {str(e.get("study_task_id")) for e in enrollments}
    if len(enrolled_ids) != len(enrollments):
        raise ReportError("duplicate_enrollment_task_id", exit_code=1)
    if len(enrollments) > int(cycle.get("max_tasks") or 20):
        raise ReportError("enrollment_exceeds_limit", exit_code=1)

    analysis_cfg = manifest.get("analysis") if isinstance(manifest.get("analysis"), dict) else {}
    raw_strong = strong_resources if strong_resources is not None else analysis_cfg.get("strong_resources")
    raw_cheap = cheap_resources if cheap_resources is not None else analysis_cfg.get("cheap_resources")
    strong_set = reducer._normalize_model_set(raw_strong, {ASTRA})
    flash_set = reducer._normalize_model_set(raw_cheap, {FLASH})

    # Reduce events per run locally to retain duration/outcome fields while
    # still using v1432_cycle for sealing/receipt integrity.
    run_rows: dict[str, dict[str, list[dict[str, Any]]]] = {}
    run_parse_errors: dict[str, list[str]] = {}
    for rid, run in runs_by_id.items():
        events_path = root / "runs" / rid / "events.jsonl"
        if not events_path.is_file():
            run_parse_errors[rid] = ["events_missing"]
            run_rows[rid] = {}
            continue
        events, errors = reducer.load_events(events_path)
        run_parse_errors[rid] = errors
        rows, _reports, _summary = reducer.reduce_events(
            events,
            cutoff_ms=None,
            strong_resources=strong_set,
            flash_resources=flash_set,
        )
        mapped: dict[str, list[dict[str, Any]]] = {}
        for row in rows:
            mapped.setdefault(str(row["id"]), []).append(row)
        run_rows[rid] = mapped

    verified_rows: list[dict[str, Any]] = []
    partial_rows: list[dict[str, Any]] = []
    missing_rows: list[dict[str, Any]] = []
    quarantined_enrolled: list[dict[str, Any]] = []
    orphan_rows: list[dict[str, Any]] = []
    idle_runs: list[str] = []
    blocked_reasons: list[str] = []
    bound_run_ids: set[str] = set()
    seen_verified_ids: set[str] = set()

    def add_status(target: list[dict[str, Any]], enr: dict[str, Any], reason: str, row: dict[str, Any] | None = None) -> None:
        target.append({
            "study_task_id": enr.get("study_task_id"), "ordinal": enr.get("ordinal"),
            "run_id": enr.get("run_id"), "project_id": enr.get("project_id"),
            "initial_resource": enr.get("initial_resource"), "initial_effort": enr.get("initial_effort"),
            "state": enr.get("state"), "reason": reason,
            **({"outcome": row.get("outcome") if row else None,
                "duration_ms": row.get("duration_ms") if row else None} if row else {}),
        })

    for enr in sorted(enrollments, key=lambda e: int(e.get("ordinal") or 0)):
        task_id = str(enr.get("study_task_id"))
        rid = str(enr.get("run_id") or "")
        enr_state = str(enr.get("state") or "open")
        if enr.get("source") != "field_observation" or enr.get("project_id") != cycle.get("project_binding"):
            add_status(quarantined_enrolled, enr, "source_or_project_mismatch")
            continue
        if not rid:
            add_status(missing_rows, enr, "missing_run_binding")
            continue
        bound_run_ids.add(rid)
        binding = binding_by_run.get(rid)
        run = runs_by_id.get(rid)
        if binding is None:
            add_status(quarantined_enrolled, enr, "missing_binding_row")
            continue
        if binding.get("project_id") != enr.get("project_id") or int(binding.get("generation") or -1) != int(enr.get("owner_generation") or -1):
            add_status(quarantined_enrolled, enr, "binding_identity_mismatch")
            continue
        if binding.get("relative_dir") not in (None, f"runs/{rid}"):
            add_status(quarantined_enrolled, enr, "binding_directory_escape")
            continue
        if run is None:
            add_status(missing_rows, enr, "run_missing")
            continue
        if run.get("quarantined"):
            add_status(quarantined_enrolled, enr, "run_quarantined")
            continue
        if not run.get("sealed"):
            add_status(partial_rows, enr, "run_unsealed:" + ",".join(run.get("reasons", [])))
            continue
        close_path = root / "runs" / rid / "close.json"
        expected_close_digest = binding.get("close_receipt_digest")
        if not close_path.is_file():
            add_status(partial_rows, enr, "close_receipt_file_missing")
            continue
        if not isinstance(expected_close_digest, str) or not expected_close_digest.strip():
            # v1.5.1 field data must bind the close receipt digest; a missing
            # digest can never be promoted to Verified.
            add_status(partial_rows, enr, "close_receipt_digest_missing")
            continue
        if _sha(close_path) != expected_close_digest:
            add_status(quarantined_enrolled, enr, "close_receipt_digest_mismatch")
            continue
        if run.get("event_count") == 0:
            add_status(missing_rows, enr, "enrolled_without_events")
            continue
        if run_parse_errors.get(rid):
            add_status(partial_rows, enr, "events_unparseable")
            continue
        task_rows = run_rows.get(rid, {}).get(task_id, [])
        if len(task_rows) != 1:
            add_status(quarantined_enrolled if len(task_rows) > 1 else missing_rows, enr,
                       "duplicate_task_row" if len(task_rows) > 1 else "task_row_missing")
            continue
        row = task_rows[0]
        if row.get("source") != "field_observation":
            add_status(quarantined_enrolled, enr, "untrusted_event_source", row)
            continue
        if row.get("protocol_deviations"):
            add_status(quarantined_enrolled, enr, "protocol_deviation", row)
            continue
        if enr_state in ("open", "missing", "quarantined", "partial", "cancelled", "censored"):
            add_status(partial_rows, enr, f"enrollment_state:{enr_state}", row)
            continue
        if row.get("outcome") in ("open", "censored", "cancelled"):
            add_status(partial_rows, enr, f"outcome:{row.get('outcome')}", row)
            continue
        # Complete failed results remain verified acquisition; verified means
        # the record is trustworthy, not that the task succeeded.
        verified_rows.append({
            **row, "study_task_id": task_id, "run_id": rid, "ordinal": enr.get("ordinal"),
            "initial_resource": enr.get("initial_resource"), "initial_effort": enr.get("initial_effort"),
            "enrollment_state": enr_state, "binding_generation": binding.get("generation"),
        })
        seen_verified_ids.add(task_id)

    # Orphan rows and idle runs are outside the enrollment denominator.
    for rid, run in runs_by_id.items():
        if run.get("sealed") and run.get("event_count") == 0 and rid not in bound_run_ids:
            idle_runs.append(rid)
            continue
        if rid not in bound_run_ids:
            if run.get("quarantined"):
                blocked_reasons.append(f"unbound_quarantined_run:{rid}")
                continue
            for task_id, rows in run_rows.get(rid, {}).items():
                if task_id not in enrolled_ids:
                    for row in rows:
                        orphan_rows.append({"run_id": rid, "task_id": task_id,
                                            "source": row.get("source"), "outcome": row.get("outcome"),
                                            "sealed": bool(run.get("sealed")),
                                            "reason": "unregistered_task" if row.get("source") == "field_observation" else "unregistered_or_untrusted_source"})
            continue
        for task_id, rows in run_rows.get(rid, {}).items():
            if task_id not in enrolled_ids:
                for row in rows:
                    orphan_rows.append({"run_id": rid, "task_id": task_id,
                                        "source": row.get("source"), "outcome": row.get("outcome"),
                                        "sealed": bool(run.get("sealed")), "reason": "unregistered_in_bound_run"})
    duplicate_binding_flag = duplicate_binding
    if duplicate_binding_flag:
        blocked_reasons.append("duplicate_run_binding")
    if orphan_rows:
        blocked_reasons.append("orphan_evidence_present")

    n_enrolled = len(enrollments)
    n_verified = len(verified_rows)
    n_partial = len(partial_rows)
    n_missing = len(missing_rows)
    n_quarantined = len(quarantined_enrolled)
    formula_ok = n_enrolled == n_verified + n_partial + n_missing + n_quarantined
    if not formula_ok:
        blocked_reasons.append("classification_formula_mismatch")
    if n_enrolled > 20:
        blocked_reasons.append("enrollment_exceeds_20")
    if cycle.get("owner") and state == "quarantined":
        blocked_reasons.append("cycle_quarantined")

    # Feedback effective view (daily scope is separate and never mixed in).
    all_feedback = snapshot.get("feedback", [])
    research_feedback_rows = [r for r in all_feedback if not str(r.get("scope", "")).startswith("daily:")]
    effective_feedback, feedback_summary = _effective_feedback(research_feedback_rows)
    effective_task_ids = {str(r.get("target_id")) for r in effective_feedback
                          if r.get("target_type") == "task" and r.get("verdict") in ("good", "partial", "failed")}
    covered = len({t for t in effective_task_ids if t in seen_verified_ids})
    feedback_summary.update({
        "verified_tasks_with_feedback": covered,
        "feedback_coverage": (round(covered / n_verified, 6) if n_verified > 0 else "N/A"),
        "unlabelled_verified": max(0, n_verified - covered) if n_verified > 0 else "N/A",
        "effective_feedback": effective_feedback,
        "note": "unlabelled is not satisfaction; feedback is local only and never injected into model or memory",
    })
    episodes = snapshot.get("episodes", [])
    episode_tasks = snapshot.get("episode_tasks", [])
    feedback_summary["episodes"] = [
        {"episode_id": ep.get("episode_id"), "scope": ep.get("scope"),
         "task_ids": sorted(str(t.get("study_task_id")) for t in episode_tasks if t.get("episode_id") == ep.get("episode_id")),
         "tasks": sum(1 for t in episode_tasks if t.get("episode_id") == ep.get("episode_id"))}
        for ep in episodes
    ]
    feedback_summary["episode_count"] = len(episodes)
    feedback_summary["episode_note"] = "episodes are a supplementary view and never replace enrollment denominator"

    # Resource and duration views.
    def resource_group(initial: Any) -> str:
        if isinstance(initial, str):
            low = initial.lower()
            if low in strong_set:
                return "strong"
            if low in flash_set:
                return "flash"
        return "other_or_unknown"

    resource_views: dict[str, dict[str, Any]] = {}
    for group in ("strong", "flash", "other_or_unknown", "mixed_or_unknown"):
        resource_views[group] = {"tasks": 0, "strong_io": 0, "flash_io": 0, "other_io": 0,
                                 "team_io": 0, "missing_io_tasks": 0}
    totals = {"strong_io": 0, "flash_io": 0, "other_io": 0, "team_io": 0, "missing_io_tasks": 0}
    durations = {"lt_60s": {"tasks": 0, "strong_io": 0, "missing_duration": 0},
                 "60_to_300s": {"tasks": 0, "strong_io": 0, "missing_duration": 0},
                 "gt_300s": {"tasks": 0, "strong_io": 0, "missing_duration": 0},
                 "unknown": {"tasks": 0, "strong_io": 0}}
    actual_resources_mixed = 0
    for row in verified_rows:
        group = resource_group(row.get("initial_resource"))
        target_views = [resource_views[group]]
        actual = set(row.get("actual_resources") or [])
        if len(actual) > 1:
            actual_resources_mixed += 1
            target_views.append(resource_views["mixed_or_unknown"])
        for view in target_views:
            view["tasks"] += 1
        missing = False
        for key in ("strong_io", "flash_io", "other_io", "team_io"):
            value = row.get(key)
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                totals[key] += int(value)
                for view in target_views:
                    view[key] += int(value)
            else:
                missing = True
        if missing:
            totals["missing_io_tasks"] += 1
            for view in target_views:
                view["missing_io_tasks"] += 1
        duration = row.get("duration_ms")
        if isinstance(duration, (int, float)) and not isinstance(duration, bool) and duration >= 0:
            bucket = "lt_60s" if duration < 60000 else ("60_to_300s" if duration <= 300000 else "gt_300s")
            durations[bucket]["tasks"] += 1
            if isinstance(row.get("strong_io"), (int, float)):
                durations[bucket]["strong_io"] += int(row["strong_io"])
        else:
            durations["unknown"]["tasks"] += 1
            if isinstance(row.get("strong_io"), (int, float)):
                durations["unknown"]["strong_io"] += int(row["strong_io"])
    strong_known = totals["strong_io"]
    team_complete = totals["missing_io_tasks"] == 0
    if team_complete and totals["team_io"] != totals["strong_io"] + totals["flash_io"] + totals["other_io"]:
        blocked_reasons.append("resource_team_sum_mismatch")
    pure_flash = n_verified > 0 and all(
        isinstance(row.get("initial_resource"), str)
        and row["initial_resource"].lower() in flash_set
        and {str(x).lower() for x in (row.get("actual_resources") or [])} <= flash_set
        for row in verified_rows
    )
    if not verified_rows:
        pure_flash = False
    is_astra_strong = strong_set == {ASTRA.lower()}

    # Observable behavior / research opportunity facts (unknown where absent).
    first_failure_yes = sum(1 for r in verified_rows if r.get("first_failure_observed") == "yes")
    first_failure_unknown = sum(1 for r in verified_rows if r.get("first_failure_observed") == "unknown")
    cf_yes = sum(1 for r in verified_rows if r.get("cf_candidate") == "yes")
    cf_unknown = sum(1 for r in verified_rows if r.get("cf_candidate") == "unknown")
    cf_recoverable_yes = sum(1 for r in verified_rows if r.get("cf_recoverable") == "yes")

    report = {
        "schema": REPORT_SCHEMA,
        "cycle_id": cycle.get("cycle_id"),
        "project_binding": cycle.get("project_binding"),
        "state": state,
        "provisional": provisional,
        "snapshot_version": snapshot.get("snapshot_version"),
        "snapshot_digest": snapshot.get("snapshot_digest"),
        "manifest_digest": _sha(manifest_path),
        "cycle": {"started_at": started, "deadline_at": deadline,
                  "max_tasks": cycle.get("max_tasks"), "stop_reason": cycle.get("stop_reason"),
                  "sealed_at": cycle.get("sealed_at")},
        "counts": {
            "enrolled": n_enrolled, "verified": n_verified, "partial": n_partial,
            "missing": n_missing, "quarantined_enrolled": n_quarantined,
            "orphan_rows": len(orphan_rows), "orphan_runs": len({r["run_id"] for r in orphan_rows}),
            "idle_runs": len(idle_runs),
        },
        "formula_check": {
            "equation": "enrolled = verified + partial + missing + quarantined_enrolled",
            "expected": n_enrolled,
            "actual": n_verified + n_partial + n_missing + n_quarantined,
            "ok": formula_ok,
        },
        "verified_rows": [
            {"study_task_id": row.get("study_task_id"), "run_id": row.get("run_id"),
             "ordinal": row.get("ordinal"), "initial_resource": row.get("initial_resource"),
             "initial_effort": row.get("initial_effort"), "actual_resources": row.get("actual_resources"),
             "strong_io": row.get("strong_io"), "flash_io": row.get("flash_io"),
             "other_io": row.get("other_io"), "team_io": row.get("team_io"),
             "duration_ms": row.get("duration_ms"), "outcome": row.get("outcome"),
             "gaps": row.get("gaps", []), "outcome_source": row.get("source")}
            for row in verified_rows
        ],
        "partial_rows": sorted(partial_rows, key=lambda r: (r.get("ordinal") or 0, str(r.get("study_task_id")))),
        "missing_rows": sorted(missing_rows, key=lambda r: (r.get("ordinal") or 0, str(r.get("study_task_id")))),
        "quarantined_enrolled": sorted(quarantined_enrolled, key=lambda r: (r.get("ordinal") or 0, str(r.get("study_task_id")))),
        "orphan_rows": sorted(orphan_rows, key=lambda r: (r.get("run_id", ""), r.get("task_id", ""))),
        "idle_runs": sorted(idle_runs),
        "resources": {
            "totals": {**totals, "team_sum_complete": team_complete},
            "by_initial_resource": resource_views,
            "resource_mapping": {"strong": sorted(strong_set), "cheap": sorted(flash_set)},
            "mixed_actual_resource_tasks": actual_resources_mixed,
            "pure_flash_cycle": pure_flash,
            "astra_savings_ratio": "N/A" if pure_flash or not verified_rows or not is_astra_strong else None,
            "note": "missing usage fields remain unknown; pure Flash cannot be interpreted as Astra savings",
        },
        "durations": durations,
        "behavior": {
            "status": "unavailable",
            "reason": "v1.4.3.2 per-run minimal rows do not provide complete tool exposure/acceptance fields; raw trace is not imported",
        },
        "feedback": feedback_summary,
        "research_opportunities": {
            "status": "unknown" if n_verified == 0 else "partial",
            "first_failure_observed_yes": first_failure_yes,
            "first_failure_observed_unknown": first_failure_unknown,
            "cf_candidate_yes": cf_yes,
            "cf_candidate_unknown": cf_unknown,
            "cf_recoverable_yes": cf_recoverable_yes,
            "note": "observable checks are reported as counts; missing baseline/feedback/recovery evidence stays unknown and does not imply no opportunity",
        },
        "blocked": bool(blocked_reasons),
        "blocked_reasons": sorted(set(blocked_reasons)),
        "errors": [],
    }
    if not formula_ok or blocked_reasons:
        raise ReportError(blocked_reasons[0] if blocked_reasons else "reconciliation_blocked", exit_code=1,
                          details={"report": report})
    if state == "sealed" and n_enrolled == 0:
        raise ReportError("sealed_empty_cycle_no_success_report", exit_code=1, details={"report": report})
    return report


def render_markdown(report: dict[str, Any]) -> str:
    counts = report["counts"]
    resources = report["resources"]["totals"]
    feedback = report["feedback"]
    lines = [
        "# Adaptive Pi v1.5.1 field cycle report",
        "",
        f"- cycle: `{report['cycle_id']}`; state: **{report['state']}**; provisional: **{str(report['provisional']).lower()}**",
        f"- snapshot: v{report['snapshot_version']} `{report['snapshot_digest']}`",
        "",
        "## 完整性",
        f"- enrolled={counts['enrolled']}, verified={counts['verified']}, partial={counts['partial']}, "
        f"missing={counts['missing']}, quarantined_enrolled={counts['quarantined_enrolled']}",
        f"- orphan_rows={counts['orphan_rows']}, orphan_runs={counts['orphan_runs']}, idle_runs={counts['idle_runs']}",
        f"- formula: {report['formula_check']['actual']} == {report['formula_check']['expected']} ({report['formula_check']['ok']})",
        "",
        "## 资源",
        f"- strong_io={resources['strong_io']}, flash_io={resources['flash_io']}, "
        f"other_io={resources['other_io']}, team_io={resources['team_io']}; "
        f"missing_io_tasks={resources['missing_io_tasks']}; team_sum_complete={resources['team_sum_complete']}",
        f"- pure_flash_cycle={report['resources']['pure_flash_cycle']}; "
        f"astra_savings_ratio={report['resources']['astra_savings_ratio']} (N/A is not a savings claim)",
        "",
        "## 时长 / 行为 / 机会",
        f"- durations: {json.dumps(report['durations'], ensure_ascii=False, sort_keys=True)}",
        f"- behavior: {report['behavior']['status']} — {report['behavior']['reason']}",
        f"- opportunity facts: {json.dumps(report['research_opportunities'], ensure_ascii=False, sort_keys=True)}",
        "",
        "## 反馈",
        f"- effective={feedback['effective_records']}, revoked={feedback['revoked_records']}, "
        f"verdicts={feedback['verdicts']}, verified_coverage={feedback['feedback_coverage']}, "
        f"unlabelled_verified={feedback['unlabelled_verified']}",
        f"- episodes={feedback['episode_count']} (supplementary only; not enrollment denominator)",
        "",
        "## 下一步",
        "- Inspect partial/missing/orphan reasons before drawing conclusions; propose at most one separately frozen follow-up.",
        "",
    ]
    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cycle-dir", type=Path, required=True)
    parser.add_argument("--out-json", type=Path)
    parser.add_argument("--out-markdown", type=Path)
    parser.add_argument("--strong-resource", action="append", default=None)
    parser.add_argument("--cheap-resource", action="append", default=None)
    args = parser.parse_args()
    try:
        report = reconcile_cycle(
            args.cycle_dir,
            strong_resources=args.strong_resource,
            cheap_resources=args.cheap_resource,
        )
        code = 0
    except ReportError as error:
        payload = {
            "schema": REPORT_SCHEMA,
            "status": "blocked" if error.exit_code == 1 else "error",
            "error": str(error),
            "details": error.details,
        }
        if args.out_json:
            args.out_json.parent.mkdir(parents=True, exist_ok=True)
            args.out_json.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(json.dumps(payload, indent=2, ensure_ascii=False), file=sys.stderr)
        return error.exit_code
    if args.out_json:
        args.out_json.parent.mkdir(parents=True, exist_ok=True)
        args.out_json.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    if args.out_markdown:
        args.out_markdown.parent.mkdir(parents=True, exist_ok=True)
        args.out_markdown.write_text(render_markdown(report), encoding="utf-8")
    print(json.dumps(report, indent=2, ensure_ascii=False, default=str))
    return code


if __name__ == "__main__":
    raise SystemExit(main())
