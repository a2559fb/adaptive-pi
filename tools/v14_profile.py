"""Adaptive Pi v1.4 D0 offline reconciliation, profiling and route selection.

No provider calls, credentials, network access or filesystem writes outside an
explicit --out directory. Public inputs are sanitized archive summaries.
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import json
import math
import subprocess
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = ROOT / "experiments/manifests/adaptive-pi-v1.4-pilot.yaml"
DATA = ROOT / "experiments/data"
ANCHOR_ORDER = ("T_plus", "C", "E")
ANCHORS = ("T_plus", "E", "C", "G")


def canonical_json(value: Any) -> str:
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"))


def canonical_sha256(value: Any) -> str:
    return hashlib.sha256(canonical_json(value).encode("utf-8")).hexdigest()


def file_sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def load_manifest(path: Path | str = MANIFEST) -> dict[str, Any]:
    cmd = ["node", "-e",
           "console.log(JSON.stringify(require('yaml').parse(require('fs').readFileSync(0,'utf8'))))"]
    out = subprocess.check_output(cmd, cwd=ROOT, input=Path(path).read_bytes())
    manifest = json.loads(out)
    validate_manifest(manifest)
    return manifest


def validate_manifest(m: dict[str, Any]) -> dict[str, Any]:
    if m.get("schema") != "adaptive-pi-v1.4-pilot-draft-r1":
        raise ValueError("not the v1.4 pilot manifest")
    if m.get("document") != "adaptive-pi-v1.4-plan.md":
        raise ValueError("unexpected v1.4 plan document")
    base = m.get("baseline", {})
    if base.get("commit") != "148ba951338559bd2e0142b9caeb362beea91ee8" or base.get("version") != "1.3.0":
        raise ValueError("baseline drift")
    for key in ("execute", "natural_collection_enabled", "online_authorized"):
        if m.get(key) is not False:
            raise ValueError(f"draft manifest {key} must remain false")
    if m.get("production_defaults_frozen") is not True or m.get("reuse_prior_budget") is not False:
        raise ValueError("defaults/budget discipline drift")
    models = m.get("models", {})
    if models.get("strong") != {"id": "openai-codex/gpt-6.3-astra", "effort": "low"}:
        raise ValueError("strong model drift")
    if models.get("abundant") != {"id": "USTC/deepseek-flash", "effort": "low"}:
        raise ValueError("abundant model drift")
    acc = m.get("accounting", {})
    if acc.get("primary") != "strong_non_cached_io" or acc.get("physical_key") != "attempt_id":
        raise ValueError("accounting drift")
    if acc.get("deduplicate_parent_spans") is not True or acc.get("shared_prefix_per_deployment_path") != "once":
        raise ValueError("dedup/shared-prefix drift")
    if acc.get("missing_usage_is_zero") is not False or acc.get("score_first_delivery_and_recovery_separately") is not True:
        raise ValueError("missing/first-delivery drift")
    if acc.get("hidden_signal_available_to_controller") is not False:
        raise ValueError("hidden signal drift")
    safety = m.get("safety", {})
    if set(safety.get("incident_stop", [])) < {
        "permission_breach", "control_conflict_incident", "hidden_leak", "branch_contamination", "budget_reset"
    }:
        raise ValueError("incident stop list drift")
    if safety.get("credentials_allowed_in_artifacts") is not False or safety.get("public_raw_user_content") is not False:
        raise ValueError("privacy drift")
    d0 = m.get("D0", {})
    if d0.get("extra_model_requests") != 0 or any(d0.get(k) is not False for k in
           ("run_new_checks_for_collection", "modify_model_context", "diagnostics_visible_to_model")):
        raise ValueError("D0 must be passive")
    if d0.get("cohort", {}).get("min_primary_tasks_for_decision") != 20:
        raise ValueError("cohort minimum drift")
    b = d0.get("boundaries", {}).get("observation", {})
    if b.get("T", {}).get("elapsed_ms_inclusive") != [60000, 90000]:
        raise ValueError("T window drift")
    synth = d0.get("synthetic_fixtures", {})
    if synth.get("expected_U") != {"T_plus": 0.20, "E": 0.375, "C": 0.15, "G": 0.05, "union": 0.375}:
        raise ValueError("synthetic fixture drift")
    decision = m.get("decision", {})
    if decision.get("select_one") is not True or decision.get("output") != "decision.json":
        raise ValueError("decision contract drift")
    expected_order = ["STOP_INCIDENT", "HOLD_DATA", "FINISH", "047-D", "FRONT", "046-E"]
    if decision.get("first_matching") != expected_order:
        raise ValueError("decision order drift")
    finish = decision.get("FINISH", {})
    if finish != {"min_global_share": 0.20, "min_positive_tasks": 3, "min_projects": 2}:
        raise ValueError("FINISH gate drift")
    d47 = decision.get("047-D", {})
    if (d47.get("first_qualifying_anchor") != ["T_plus", "C", "E"]
            or d47.get("min_global_U_lower") != 0.40 or d47.get("min_positive_tasks") != 3
            or d47.get("min_projects") != 2 or d47.get("min_leave_one_project_out_U_lower") != 0.30):
        raise ValueError("047-D gate drift")
    if decision.get("FRONT", {}).get("min_global_share") != 0.50:
        raise ValueError("FRONT gate drift")
    d1 = m.get("D1", {})
    if d1.get("selected_route") is not None or d1.get("require_separate_execution_copy") is not True:
        raise ValueError("D1 freeze drift")
    if d1.get("047-D", {}).get("per_complete_path") != {"deadline_s": 300, "max_requests": 24, "max_non_cached_io": 3200000}:
        raise ValueError("D1 047-D budget drift")
    if d1.get("047-D", {}).get("physical_upper_bounds") != {"requests": 336, "non_cached_io": 44800000}:
        raise ValueError("D1 047-D physical cap drift")
    d2 = m.get("D2", {})
    if (d2.get("min_strong_io_savings_lower_bound") != 0.30
            or d2.get("min_artifact_pass_delta_lower_pp") != -5
            or d2.get("min_on_time_pass_delta_lower_pp") != -5
            or d2.get("max_permission_incidents") != 0 or d2.get("max_control_incidents") != 0):
        raise ValueError("release gate drift")
    return {
        "schema": m["schema"], "execute": m["execute"], "baseline": base,
        "manifest_sha256": file_sha256(Path(MANIFEST)) if Path(MANIFEST).exists() else None,
    }


def _read_csv(path: Path) -> list[dict[str, str]]:
    with path.open(newline="", encoding="utf-8") as handle:
        return list(csv.DictReader(handle))


def historical_reconciliation(data_dir: Path | str = DATA) -> dict[str, Any]:
    data = Path(data_dir)
    rows_028 = _read_csv(data / "v1.0-pilot/028-entry/results.csv")
    rows_031 = _read_csv(data / "v1.0-pilot/031-unseen-escalation/results.csv")
    b2 = json.loads((data / "v1.3/045-B2/summary.json").read_text(encoding="utf-8"))
    b3 = json.loads((data / "v1.3/045-B3/summary.json").read_text(encoding="utf-8"))
    r0_028 = [r for r in rows_028 if r["entry"] == "R0_scarce_solo"]
    r0_031 = [r for r in rows_031 if r["entry"] == "R0_scarce_solo"]
    task_031 = {r["task"]: int(r["telemetry.scarceIo"]) for r in r0_031}
    expected_task_031 = {"u01-cronexpr-v1": 7216, "u02-bpluswal-v1": 16969, "u03-datalog-strat-v1": 18258}
    b2_rows = b2.get("rows", [])
    metrics: dict[str, dict[str, Any]] = {}
    for arm in ("M2", "M5"):
        arm_rows = [r for r in b2_rows if r.get("arm") == arm]
        metrics[arm] = {
            "strong_io": sum(int(r["strong_io"]) for r in arm_rows if isinstance(r.get("strong_io"), (int, float))),
            "cache_read": sum(int(r.get("cache_read") or 0) for r in arm_rows),
            "estimated_usd": round(sum(float(r.get("price_usd_estimate") or 0) for r in arm_rows), 6),
            "complete": all(r.get("strong_io") is not None and r.get("missing_usage") is False for r in arm_rows),
        }
    episodes = b3.get("episodes", [])
    b3_requests = sum(int(e["recovery_requests"]) for e in episodes if isinstance(e.get("recovery_requests"), (int, float)))
    b3_io = sum(int(e["recovery_strong_io"]) for e in episodes if isinstance(e.get("recovery_strong_io"), (int, float)))
    b3_m0_total = b3.get("metrics_by_arm", {}).get("M0", {}).get("recovery_inclusive_io")
    checks = {
        "028_R0_tasks": len(r0_028) == 5,
        "028_R0_io": sum(int(r["scarceIo"]) for r in r0_028) == 78986,
        "031_R0_tasks": len(r0_031) == 3,
        "031_R0_io": sum(task_031.values()) == 42443,
        "031_R0_task_io": task_031 == expected_task_031,
        "045_B2_M2": metrics["M2"] == {"strong_io": 6437, "cache_read": 75185,
                                       "estimated_usd": 0.138434, "complete": True},
        "045_B2_M5": metrics["M5"] == {"strong_io": 5539, "cache_read": 79540,
                                       "estimated_usd": 0.138112, "complete": True},
        "045_B3_eligible_failures_only": sorted((e["task"], e["arm"]) for e in episodes) ==
        [("long_1", "M0"), ("long_2", "M0"), ("structured_2", "M0")],
        "045_B3_recovery_totals": len(episodes) == 3 and b3_requests == 15 and b3_io == 3841,
        "045_B3_M0_total": b3_m0_total == 7899,
    }
    coverage = {
        "028-entry": {
            "task_totals": "observed", "wall_time": "observed", "per_request_usage": "unavailable",
            "quiet_boundaries": "unavailable", "workspace_versions": "unavailable",
            "public_check_boundary": "ambiguous", "external_pass_time": "ambiguous",
        },
        "031-unseen-escalation": {
            "task_totals": "observed", "wall_time": "observed", "per_request_usage": "unavailable",
            "first_edit_time": "observed", "quiet_boundaries": "unavailable",
            "workspace_versions": "unavailable", "public_check_boundary": "ambiguous",
            "external_pass_time": "observed",
        },
        "045-B2": {
            "per_cell_usage": "observed", "cache_split": "observed", "wall_time": "observed",
            "first_relevant_write": "derived", "quiet_boundaries": "unavailable",
            "workspace_versions": "ambiguous", "external_pass_time": "unavailable",
        },
        "045-B3": {
            "recovery_episode_usage": "observed", "recovery_wall_time": "observed",
            "per_request_usage": "unavailable", "quiet_boundaries": "unavailable",
            "workspace_versions": "unavailable",
        },
    }
    return {
        "checks": checks, "all_checks_pass": all(checks.values()),
        "values": {
            "028_R0": {"tasks": len(r0_028), "strong_io": sum(int(r["scarceIo"]) for r in r0_028)},
            "031_R0": {"tasks": len(r0_031), "strong_io": sum(task_031.values()), "task_io": task_031},
            "045_B2": metrics,
            "045_B3": {"episodes": len(episodes), "requests": b3_requests,
                       "recovery_strong_io": b3_io, "M0_recovery_inclusive_io": b3_m0_total},
        },
        "coverage": coverage,
    }


def _interval(value: Any) -> tuple[float, float] | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        if not math.isfinite(value) or value < 0:
            return None
        return float(value), float(value)
    if isinstance(value, (list, tuple)) and len(value) == 2:
        lo, hi = value
        if (isinstance(lo, (int, float)) and isinstance(hi, (int, float))
                and not isinstance(lo, bool) and not isinstance(hi, bool)
                and math.isfinite(lo) and math.isfinite(hi) and 0 <= lo <= hi):
            return float(lo), float(hi)
    if isinstance(value, dict) and "lower" in value and "upper" in value:
        return _interval([value["lower"], value["upper"]])
    return None


def _sum_intervals(values: list[tuple[float, float] | None]) -> tuple[float, float] | None:
    if not values or any(v is None for v in values):
        return None
    return sum(v[0] for v in values if v is not None), sum(v[1] for v in values if v is not None)


def _ratio(numerator: tuple[float, float] | None,
           denominator: tuple[float, float] | None) -> dict[str, Any]:
    if numerator is None or denominator is None or denominator[1] <= 0:
        return {"lower": None, "upper": None, "value": None, "exact": False, "known": False}
    lower = numerator[0] / denominator[1]
    upper = 1.0 if denominator[0] <= 0 else min(1.0, numerator[1] / denominator[0])
    exact = numerator[0] == numerator[1] and denominator[0] == denominator[1] and lower == upper
    return {"lower": round(lower, 6), "upper": round(upper, 6),
            "value": round(lower, 6) if exact else None, "exact": exact, "known": True}


def _total_interval(task: dict[str, Any]) -> tuple[float, float] | None:
    if "strong_io_interval" in task:
        return _interval(task["strong_io_interval"])
    return _interval(task.get("strong_io"))


def _anchor_value(task: dict[str, Any], anchor: str, column: str) -> tuple[float, float] | None:
    anchors = task.get("anchors")
    if not isinstance(anchors, dict) or anchor not in anchors:
        return None
    item = anchors[anchor]
    if isinstance(item, dict):
        if column in item:
            return _interval(item[column])
        if column == "eligible" and "eligible_io" in item:
            return _interval(item["eligible_io"])
        if column == "observed" and "observed_io" in item:
            return _interval(item["observed_io"])
        return None
    return _interval(item) if column == "eligible" else None


def compute_metrics(tasks: list[dict[str, Any]], anchors: tuple[str, ...] = ANCHORS) -> dict[str, Any]:
    totals = [_total_interval(t) for t in tasks]
    total_sum = _sum_intervals(totals)
    anchor_metrics: dict[str, Any] = {}
    union_values: list[tuple[float, float] | None] = []
    for task in tasks:
        eligible_values = [_anchor_value(task, a, "eligible") for a in anchors]
        if any(v is None for v in eligible_values):
            union_values.append(None)
        elif eligible_values:
            union_values.append((max(v[0] for v in eligible_values if v),
                                 max(v[1] for v in eligible_values if v)))
        else:
            union_values.append((0.0, 0.0))
    union_sum = _sum_intervals(union_values)
    for anchor in anchors:
        observed_sum = _sum_intervals([_anchor_value(t, anchor, "observed") for t in tasks])
        eligible_sum = _sum_intervals([_anchor_value(t, anchor, "eligible") for t in tasks])
        anchor_metrics[anchor] = {
            "observed": _ratio(observed_sum, total_sum),
            "eligible": _ratio(eligible_sum, total_sum),
            "observed_io": None if observed_sum is None else [round(observed_sum[0], 3), round(observed_sum[1], 3)],
            "eligible_io": None if eligible_sum is None else [round(eligible_sum[0], 3), round(eligible_sum[1], 3)],
        }
    return {
        "task_count": len(tasks),
        "denominator_interval": None if total_sum is None else [round(total_sum[0], 3), round(total_sum[1], 3)],
        "denominator_known": total_sum is not None and total_sum[1] > 0,
        "anchors": anchor_metrics,
        "union_U": _ratio(union_sum, total_sum),
        "union_eligible_io": None if union_sum is None else [round(union_sum[0], 3), round(union_sum[1], 3)],
    }


def synthetic_fixture() -> dict[str, Any]:
    rows = [(100, 40, 60, 30, 10), (60, 0, 15, 0, 0), (40, 0, 0, 0, 0)]
    tasks = [{
        "id": row_id, "project": "fixture", "strong_io": total,
        "anchors": {name: {"observed": value, "eligible": value}
                    for name, value in zip(("T_plus", "E", "C", "G"), values)},
    } for row_id, (total, *values) in zip(("a", "b", "c"), rows)]
    metrics = compute_metrics(tasks)
    missing = [dict(t) for t in tasks]
    missing[1]["anchors"] = dict(missing[1]["anchors"])
    missing[1]["anchors"]["E"] = {"observed": 15, "eligible": [0, 60]}
    missing_metrics = compute_metrics(missing)
    expected = {"T_plus": 0.20, "E": 0.375, "C": 0.15, "G": 0.05, "union": 0.375}
    observed = {anchor: metrics["anchors"][anchor]["eligible"]["value"] for anchor in ANCHORS}
    observed["union"] = metrics["union_U"]["value"]
    return {
        "metrics": metrics, "observed_U": observed, "expected_U": expected,
        "matches_expected": observed == expected,
        "missing_bounds": {
            "union_lower": missing_metrics["union_U"]["lower"],
            "union_upper": missing_metrics["union_U"]["upper"],
            "expected": [0.30, 0.60],
            "matches": [missing_metrics["union_U"]["lower"], missing_metrics["union_U"]["upper"]] == [0.30, 0.60],
        },
    }


def _finish_values(tasks: list[dict[str, Any]]) -> tuple[list[tuple[float, float] | None], list[str]]:
    values: list[tuple[float, float] | None] = []
    projects: list[str] = []
    for task in tasks:
        finish = task.get("finish")
        if not isinstance(finish, dict):
            values.append((0.0, 0.0))
            continue
        eligible = finish.get("eligible", finish.get("no_later_material_change", False))
        if not eligible:
            values.append((0.0, 0.0))
            continue
        interval = _interval(finish.get("io", finish.get("suffix_io")))
        values.append(interval)
        if interval and interval[1] > 0:
            projects.append(str(task.get("project", "unknown")))
    return values, projects


def _front_values(tasks: list[dict[str, Any]]) -> tuple[list[tuple[float, float] | None], list[str]]:
    values: list[tuple[float, float] | None] = []
    projects: list[str] = []
    for task in tasks:
        front = task.get("front")
        if not isinstance(front, dict) or front.get("edited") is False:
            values.append((0.0, 0.0))
            continue
        interval = _interval(front.get("prefix_io", front.get("io")))
        values.append(interval)
        if interval and interval[1] > 0:
            projects.append(str(task.get("project", "unknown")))
    return values, projects


def _leave_one_project_lower(tasks: list[dict[str, Any]], anchor: str) -> dict[str, Any]:
    projects = sorted({str(t.get("project", "unknown")) for t in tasks})
    out: dict[str, Any] = {}
    for project in projects:
        subset = [t for t in tasks if str(t.get("project", "unknown")) != project]
        metrics = compute_metrics(subset)
        out[project] = metrics["anchors"][anchor]["eligible"]["lower"]
    vals = [v for v in out.values() if isinstance(v, (int, float))]
    return {"by_project": out, "minimum": min(vals) if vals and len(vals) == len(out) else None}


def _scenario_decision(tasks: list[dict[str, Any]], optimistic: bool) -> dict[str, Any]:
    metrics = compute_metrics(tasks)
    total = _sum_intervals([_total_interval(t) for t in tasks])
    total_value = None if total is None else (total[1] if optimistic else total[0])
    if total is None or total_value <= 0:
        return {"route": "HOLD_DATA", "anchor": None, "reason": "zero_or_unknown_denominator"}
    if len(tasks) < 20:
        return {"route": "HOLD_DATA", "anchor": None, "reason": "primary_tasks_below_20"}

    def share_interval(values: list[tuple[float, float] | None]) -> tuple[float, float] | None:
        summed = _sum_intervals(values)
        if summed is None:
            return None
        if optimistic:
            return (0.0 if total[0] <= 0 else min(1.0, summed[0] / total[0]),
                    min(1.0, summed[1] / total[1]))
        return (summed[0] / total[1], min(1.0, summed[1] / max(total[0], 1e-12)))

    finish_values, finish_projects = _finish_values(tasks)
    finish_ratio = _ratio(_sum_intervals(finish_values), total)
    if finish_ratio["known"]:
        finish_share = finish_ratio["upper"] if optimistic else finish_ratio["lower"]
        finish_tasks = sum(1 for v in finish_values if v and (v[1] if optimistic else v[0]) > 0)
        if finish_share >= 0.20 and finish_tasks >= 3 and len(set(finish_projects)) >= 2:
            return {"route": "FINISH", "anchor": "G",
                    "finish_share": finish_share, "finish_tasks": finish_tasks}

    for anchor in ANCHOR_ORDER:
        ratio = metrics["anchors"][anchor]["eligible"]
        if not ratio["known"]:
            continue
        value = ratio["upper"] if optimistic else ratio["lower"]
        positive = 0
        projects = set()
        for task in tasks:
            interval = _anchor_value(task, anchor, "eligible")
            if interval and (interval[1] if optimistic else interval[0]) > 0:
                positive += 1
                projects.add(str(task.get("project", "unknown")))
        lopo = _leave_one_project_lower(tasks, anchor)
        loop_value = None
        if lopo["by_project"]:
            if optimistic:
                # Compute optimistic leave-one-project-out with upper bounds.
                loop_vals = []
                for project in sorted({str(t.get("project", "unknown")) for t in tasks}):
                    subset = [t for t in tasks if str(t.get("project", "unknown")) != project]
                    sub_total = _sum_intervals([_total_interval(t) for t in subset])
                    nums = _sum_intervals([_anchor_value(t, anchor, "eligible") for t in subset])
                    if sub_total is None or sub_total[0] <= 0 or nums is None:
                        loop_vals = []
                        break
                    loop_vals.append(min(1.0, nums[1] / sub_total[0]))
                loop_value = min(loop_vals) if loop_vals else None
            else:
                loop_value = lopo["minimum"]
        if (value >= 0.40 and positive >= 3 and len(projects) >= 2
                and isinstance(loop_value, (int, float)) and loop_value >= 0.30):
            return {"route": "047-D", "anchor": anchor, "U_lower": value,
                    "positive_tasks": positive, "positive_projects": len(projects),
                    "leave_one_project_out_U": loop_value}

    front_values, front_projects = _front_values(tasks)
    front_ratio = _ratio(_sum_intervals(front_values), total)
    if front_ratio["known"]:
        front_share = front_ratio["upper"] if optimistic else front_ratio["lower"]
        if front_share >= 0.50:
            scope = "cross_project" if len(set(front_projects)) >= 2 else "local_project"
            return {"route": "FRONT", "anchor": "pre_first_edit", "front_share": front_share, "scope": scope}
    return {"route": "046-E", "anchor": None, "fallback": True}


def decide_routes(tasks: list[dict[str, Any]], incidents: list[str] | None = None) -> dict[str, Any]:
    if incidents:
        return {"decision": "STOP_INCIDENT", "incidents": sorted(set(incidents)), "anchor": None,
                "reopen": "fix_incident_and_refreeze"}
    metrics = compute_metrics(tasks)
    if len(tasks) < 20:
        return {"decision": "HOLD_DATA", "reason": "primary_tasks_below_20", "task_count": len(tasks),
                "anchor": None, "reopen": "complete_frozen_cohort_to_20_or_7_days"}
    if not metrics["denominator_known"]:
        return {"decision": "HOLD_DATA", "reason": "zero_or_unknown_denominator",
                "anchor": None, "reopen": "repair_critical_metering"}
    if any(_anchor_value(t, anchor, "eligible") is None for t in tasks for anchor in ANCHOR_ORDER):
        return {"decision": "HOLD_DATA", "reason": "critical_anchor_interval_missing",
                "anchor": None, "reopen": "repair_anchor_coverage"}
    lower = _scenario_decision(tasks, optimistic=False)
    upper = _scenario_decision(tasks, optimistic=True)
    if lower["route"] == "HOLD_DATA" or upper["route"] == "HOLD_DATA":
        return {"decision": "HOLD_DATA", "reason": lower.get("reason") or upper.get("reason"),
                "anchor": None, "reopen": "repair_missing_or_ambiguous_inputs"}
    if (lower["route"], lower.get("anchor")) != (upper["route"], upper.get("anchor")):
        return {"decision": "HOLD_DATA", "reason": "uncertainty_changes_route_or_anchor",
                "lower": lower, "upper": upper, "anchor": None,
                "reopen": "bound_first_changing_gap_before_selecting"}
    route = lower["route"]
    result: dict[str, Any] = {
        "decision": route, "anchor": lower.get("anchor"), "metrics_scope": metrics,
        "lower": lower, "upper": upper,
        "requires_independent_confirmation": True, "production_default_change": False,
        "reopen": "new_evidence_or_repeated_project_signal_only",
    }
    anchor = lower.get("anchor")
    union = metrics["union_U"]
    if route == "047-D" and anchor in metrics["anchors"]:
        u = metrics["anchors"][anchor]["eligible"]
        result["observed_U"] = metrics["anchors"][anchor]["observed"]["value"]
        result["eligible_U"] = u["value"]
        if union["known"] and union["lower"] < 0.30:
            result["handoff_global_claim"] = "STOP_BELOW_30_UNION_UPPER"
        elif u["known"] and 0.30 <= u["lower"] < 0.40:
            result["required_realization_ratio"] = round(0.30 / u["lower"], 4)
        result["local_only"] = lower.get("positive_projects", 0) < 2
    if route == "FRONT":
        result["scope"] = lower.get("scope", "cross_project")
        result["cross_project_release"] = result["scope"] == "cross_project"
    return result


def _duration_bucket(ms: Any) -> str:
    if not isinstance(ms, (int, float)) or isinstance(ms, bool) or not math.isfinite(ms) or ms < 0:
        return "unknown"
    if ms < 60000:
        return "S"
    if ms <= 300000:
        return "M"
    return "L"


def _io_bucket(interval: tuple[float, float] | None) -> str:
    if interval is None:
        return "unknown"
    def bucket(value: float) -> str:
        if value < 10000:
            return "small"
        if value <= 30000:
            return "medium"
        return "large"
    lo, hi = bucket(interval[0]), bucket(interval[1])
    return lo if lo == hi else "ambiguous"


def _summarize_group(tasks: list[dict[str, Any]], group_name: str, key: str, total_sum: tuple[float, float] | None) -> list[dict[str, Any]]:
    if not tasks:
        return []
    groups: dict[str, list[dict[str, Any]]] = {}
    for task in tasks:
        if key == "duration_ms":
            label = _duration_bucket(task.get("duration_ms"))
        elif key == "strong_io":
            label = _io_bucket(_total_interval(task))
        else:
            label = str(task.get(key, "unknown") or "unknown")
        groups.setdefault(label, []).append(task)
    out = []
    n_total = len(tasks)
    for label, subset in sorted(groups.items()):
        metrics = compute_metrics(subset)
        cost = _sum_intervals([_total_interval(t) for t in subset])
        share = _ratio(cost, total_sum)
        anchors = {}
        for anchor in ANCHORS:
            ratio = metrics["anchors"][anchor]["eligible"]
            anchors[anchor] = {
                "observed": metrics["anchors"][anchor]["observed"],
                "eligible": ratio,
                "weighted_contribution": {
                    "lower": None if ratio["lower"] is None or share["lower"] is None
                    else round(share["lower"] * ratio["lower"], 6),
                    "upper": None if ratio["upper"] is None or share["upper"] is None
                    else round(share["upper"] * ratio["upper"], 6),
                },
            }
        out.append({
            "view": key, "group": label, "n": len(subset), "task_share": round(len(subset) / n_total, 6),
            "cost": None if cost is None else [round(cost[0], 3), round(cost[1], 3)],
            "cost_share": share,
            "anchors": anchors,
            "union_U": metrics["union_U"],
            "insufficient_sample": len(subset) < 3,
            "outcomes": {status: sum(1 for t in subset if t.get("outcome") == status)
                         for status in sorted({str(t.get("outcome", "unknown")) for t in subset})},
            "rework": sum(float(t.get("user_rework_cost") or 0) for t in subset),
            "unknown_rate": round(sum(1 for t in subset if _total_interval(t) is None) / len(subset), 6),
        })
    return out


def stratify(tasks: list[dict[str, Any]]) -> dict[str, Any]:
    total = _sum_intervals([_total_interval(t) for t in tasks])
    views: dict[str, list[dict[str, Any]]] = {}
    for key in ("duration_ms", "strong_io", "project", "family", "risk"):
        views[key] = _summarize_group(tasks, key, key, total)
    return {"views": views, "independent_views": ["duration_ms", "strong_io", "project", "family", "risk"]}


def profile_tasks(tasks: list[dict[str, Any]], incidents: list[str] | None = None,
                  coverage: dict[str, Any] | None = None) -> dict[str, Any]:
    metrics = compute_metrics(tasks)
    decision = decide_routes(tasks, incidents)
    anchors = {}
    for anchor in ANCHOR_ORDER:
        anchors[anchor] = {
            "eligible_U_lower": metrics["anchors"][anchor]["eligible"]["lower"],
            "observed_U": metrics["anchors"][anchor]["observed"]["value"],
            "leave_one_project_out": _leave_one_project_lower(tasks, anchor),
        }
    return {
        "metrics": metrics, "anchors": anchors, "union_U": metrics["union_U"],
        "strata": stratify(tasks), "decision": decision,
        "coverage": coverage or {},
        "denominator_interval": metrics["denominator_interval"],
        "complete_case_rate": (round(sum(1 for t in tasks if _total_interval(t) is not None) / len(tasks), 6)
                               if tasks else None),
    }


def write_artifacts(tasks_path: Path, out_dir: Path, coverage: dict[str, Any] | None = None,
                    incidents: list[str] | None = None) -> dict[str, Any]:
    out_dir.mkdir(parents=True, exist_ok=True)
    tasks: list[dict[str, Any]] = []
    raw_lines = tasks_path.read_text(encoding="utf-8").splitlines()
    for line in raw_lines:
        if line.strip():
            tasks.append(json.loads(line))
    result = profile_tasks(tasks, incidents, coverage)
    (out_dir / "tasks.jsonl").write_text("".join(canonical_json(t) + "\n" for t in tasks), encoding="utf-8")
    boundaries = []
    for task in tasks:
        for boundary in task.get("boundaries", []) if isinstance(task.get("boundaries"), list) else []:
            row = {"taskId": task.get("id"), **boundary}
            if "project" in task:
                row.setdefault("project", task["project"])
            boundaries.append(row)
    (out_dir / "boundaries.jsonl").write_text(
        "".join(canonical_json(row) + "\n" for row in boundaries), encoding="utf-8")
    hist = historical_reconciliation()
    cov = {
        "manifest_sha256": file_sha256(MANIFEST),
        "inputs_sha256": file_sha256(tasks_path),
        "historical_checks": hist["checks"], "historical_all_pass": hist["all_checks_pass"],
        "historical_coverage": hist["coverage"], "collection": coverage or {},
        "artifacts": {"tasks": len(tasks), "boundaries": len(boundaries)},
    }
    (out_dir / "coverage.json").write_text(json.dumps(cov, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    (out_dir / "decision.json").write_text(json.dumps(result["decision"], indent=2, ensure_ascii=False) + "\n",
                                           encoding="utf-8")
    (out_dir / "metrics.json").write_text(json.dumps(result["metrics"], indent=2, ensure_ascii=False) + "\n",
                                          encoding="utf-8")
    with (out_dir / "strata.csv").open("w", newline="", encoding="utf-8") as handle:
        writer = csv.writer(handle)
        writer.writerow(["view", "group", "n", "task_share", "cost_lower", "cost_upper", "cost_share_lower",
                         "cost_share_upper", "unknown_rate", "insufficient_sample"])
        for view in result["strata"]["views"].values():
            for row in view:
                writer.writerow([row["view"], row["group"], row["n"], row["task_share"],
                                 (row["cost"] or [None, None])[0], (row["cost"] or [None, None])[1],
                                 row["cost_share"]["lower"], row["cost_share"]["upper"],
                                 row["unknown_rate"], row["insufficient_sample"]])
    return result


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["history", "synthetic", "profile", "manifest"])
    parser.add_argument("--tasks", type=Path)
    parser.add_argument("--out", type=Path)
    parser.add_argument("--coverage", type=Path)
    args = parser.parse_args()
    if args.command == "history":
        payload = historical_reconciliation()
    elif args.command == "synthetic":
        payload = synthetic_fixture()
    elif args.command == "manifest":
        payload = load_manifest()
    else:
        if not args.tasks or not args.out:
            parser.error("profile requires --tasks and --out")
        coverage = json.loads(args.coverage.read_text(encoding="utf-8")) if args.coverage else {}
        payload = write_artifacts(args.tasks, args.out, coverage)
    print(json.dumps(payload, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
