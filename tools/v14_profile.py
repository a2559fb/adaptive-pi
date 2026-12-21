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
import os
import shutil
import subprocess
import tempfile
from fractions import Fraction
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


def canonical_tasks_sha256(tasks: list[dict[str, Any]]) -> str:
    """Stable digest shared by direct and CLI formal entry points."""
    return canonical_sha256(tasks)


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
        return {"lower": None, "upper": None, "lower_raw": None, "upper_raw": None,
                "value": None, "exact": False, "known": False}
    lower = numerator[0] / denominator[1]
    upper = 1.0 if denominator[0] <= 0 else min(1.0, numerator[1] / denominator[0])
    exact = numerator[0] == numerator[1] and denominator[0] == denominator[1] and lower == upper
    return {"lower": round(lower, 6), "upper": round(upper, 6),
            "lower_raw": lower, "upper_raw": upper,
            "value": round(lower, 6) if exact else None, "exact": exact, "known": True}


def _at_least(numerator: tuple[float, float] | None,
              denominator: tuple[float, float] | None,
              threshold: float, optimistic: bool) -> bool:
    if numerator is None or denominator is None:
        return False
    num = numerator[1] if optimistic else numerator[0]
    den = denominator[0] if optimistic else denominator[1]
    if den <= 0 or num < 0:
        return False
    return Fraction(str(float(num))) >= Fraction(str(threshold)) * Fraction(str(float(den)))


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


def _finish_values(tasks: list[dict[str, Any]]) -> list[tuple[float, float] | None]:
    values: list[tuple[float, float] | None] = []
    for task in tasks:
        finish = task.get("finish")
        if not isinstance(finish, dict) or not finish.get("eligible"):
            values.append((0.0, 0.0))
        else:
            values.append(_interval(finish.get("io", finish.get("suffix_io"))))
    return values


def _front_values(tasks: list[dict[str, Any]]) -> list[tuple[float, float] | None]:
    values: list[tuple[float, float] | None] = []
    for task in tasks:
        front = task.get("front")
        if not isinstance(front, dict) or front.get("edited") is False:
            values.append((0.0, 0.0))
        else:
            values.append(_interval(front.get("prefix_io", front.get("io"))))
    return values


def _leave_one_project_lower(tasks: list[dict[str, Any]], anchor: str) -> dict[str, Any]:
    projects = sorted({str(t.get("project", "unknown")) for t in tasks})
    out: dict[str, Any] = {}
    for project in projects:
        subset = [t for t in tasks if str(t.get("project", "unknown")) != project]
        metrics = compute_metrics(subset)
        ratio = metrics["anchors"][anchor]["eligible"]
        out[project] = ratio["lower"]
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

    finish_values = _finish_values(tasks)
    finish_sum = _sum_intervals(finish_values)
    finish_positive = [i for i, v in enumerate(finish_values)
                       if v and (v[1] if optimistic else v[0]) > 0]
    finish_projects = {str(tasks[i].get("project", "unknown")) for i in finish_positive}
    if (_at_least(finish_sum, total, 0.20, optimistic) and len(finish_positive) >= 3
            and len(finish_projects) >= 2):
        ratio = _ratio(finish_sum, total)
        return {"route": "FINISH", "anchor": "G",
                "finish_share": ratio["upper"] if optimistic else ratio["lower"],
                "finish_share_raw": ratio["upper_raw"] if optimistic else ratio["lower_raw"],
                "finish_tasks": len(finish_positive)}

    for anchor in ANCHOR_ORDER:
        sums = _sum_intervals([_anchor_value(t, anchor, "eligible") for t in tasks])
        if not _at_least(sums, total, 0.40, optimistic):
            continue
        positive = 0
        projects = set()
        for task in tasks:
            interval = _anchor_value(task, anchor, "eligible")
            if interval and (interval[1] if optimistic else interval[0]) > 0:
                positive += 1
                projects.add(str(task.get("project", "unknown")))
        if positive < 3 or len(projects) < 2:
            continue
        loop_values = []
        all_projects = sorted({str(t.get("project", "unknown")) for t in tasks})
        for project in all_projects:
            subset = [t for t in tasks if str(t.get("project", "unknown")) != project]
            sub_total = _sum_intervals([_total_interval(t) for t in subset])
            nums = _sum_intervals([_anchor_value(t, anchor, "eligible") for t in subset])
            if not _at_least(nums, sub_total, 0.30, optimistic):
                loop_values = []
                break
            loop_values.append(min(1.0, (nums[1] / sub_total[0]) if optimistic and sub_total[0] > 0
                                   else (nums[0] / sub_total[1]) if not optimistic and sub_total[1] > 0 else 0.0))
        if not loop_values or len(loop_values) != len(all_projects):
            continue
        loop_value = min(loop_values)
        ratio = _ratio(sums, total)
        value = ratio["upper_raw"] if optimistic else ratio["lower_raw"]
        return {"route": "047-D", "anchor": anchor, "U_lower": ratio["lower"],
                "U_upper": ratio["upper"], "U_raw": value,
                "positive_tasks": positive, "positive_projects": len(projects),
                "leave_one_project_out_U": round(loop_value, 6)}

    front_values = _front_values(tasks)
    front_sum = _sum_intervals(front_values)
    front_positive = [i for i, v in enumerate(front_values)
                      if v and (v[1] if optimistic else v[0]) > 0]
    front_projects = {str(tasks[i].get("project", "unknown")) for i in front_positive}
    if _at_least(front_sum, total, 0.50, optimistic):
        ratio = _ratio(front_sum, total)
        scope = "cross_project" if len(front_projects) >= 2 else "local_project"
        return {"route": "FRONT", "anchor": "pre_first_edit",
                "front_share": ratio["upper"] if optimistic else ratio["lower"],
                "front_share_raw": ratio["upper_raw"] if optimistic else ratio["lower_raw"],
                "scope": scope}
    return {"route": "046-E", "anchor": None, "fallback": True}


def _hold(decision: str, reason: str, **extra: Any) -> dict[str, Any]:
    return {"decision": decision, "reason": reason, "anchor": None, **extra}


def _front_finish_missing(tasks: list[dict[str, Any]]) -> str | None:
    for task in tasks:
        front = task.get("front")
        if not isinstance(front, dict) or "edited" not in front or (
                "prefix_io" not in front and "io" not in front):
            return "missing_front"
        if front.get("edited") is True and _interval(front.get("prefix_io", front.get("io"))) is None:
            return "missing_front_io"
        finish = task.get("finish")
        if not isinstance(finish, dict) or "eligible" not in finish or (
                "io" not in finish and "suffix_io" not in finish):
            return "missing_finish"
        if finish.get("eligible") is True and _interval(finish.get("io", finish.get("suffix_io"))) is None:
            return "missing_finish_io"
    return None


def _finish_qualifies(tasks: list[dict[str, Any]], total: tuple[float, float], optimistic: bool) -> bool:
    values = _finish_values(tasks)
    summed = _sum_intervals(values)
    positive = [i for i, v in enumerate(values) if v and (v[1] if optimistic else v[0]) > 0]
    projects = {str(tasks[i].get("project", "unknown")) for i in positive}
    return bool(_at_least(summed, total, 0.20, optimistic) and len(positive) >= 3 and len(projects) >= 2)


def _anchor_qualifies(tasks: list[dict[str, Any]], total: tuple[float, float],
                      anchor: str, optimistic: bool) -> tuple[bool, dict[str, Any]]:
    sums = _sum_intervals([_anchor_value(t, anchor, "eligible") for t in tasks])
    if not _at_least(sums, total, 0.40, optimistic):
        return False, {}
    positive = 0
    projects = set()
    for task in tasks:
        interval = _anchor_value(task, anchor, "eligible")
        if interval and (interval[1] if optimistic else interval[0]) > 0:
            positive += 1
            projects.add(str(task.get("project", "unknown")))
    if positive < 3 or len(projects) < 2:
        return False, {}
    all_projects = sorted({str(t.get("project", "unknown")) for t in tasks})
    loop_ratios = []
    for project in all_projects:
        subset = [t for t in tasks if str(t.get("project", "unknown")) != project]
        sub_total = _sum_intervals([_total_interval(t) for t in subset])
        nums = _sum_intervals([_anchor_value(t, anchor, "eligible") for t in subset])
        if not _at_least(nums, sub_total, 0.30, optimistic):
            return False, {}
        loop_ratios.append(min(1.0, (nums[1] / sub_total[0]) if optimistic and sub_total[0] > 0
                               else (nums[0] / sub_total[1]) if not optimistic and sub_total[1] > 0 else 0.0))
    ratio = _ratio(sums, total)
    return True, {"U_lower": ratio["lower"], "U_upper": ratio["upper"],
                  "eligible_U": ratio["value"],
                  "U_raw": ratio["upper_raw"] if optimistic else ratio["lower_raw"],
                  "positive_tasks": positive, "positive_projects": len(projects),
                  "leave_one_project_out_U": round(min(loop_ratios), 6)}




def _front_qualifies(tasks: list[dict[str, Any]], total: tuple[float, float],
                     optimistic: bool) -> tuple[bool, dict[str, Any]]:
    values = _front_values(tasks)
    summed = _sum_intervals(values)
    positive = [i for i, v in enumerate(values) if v and (v[1] if optimistic else v[0]) > 0]
    projects = {str(tasks[i].get("project", "unknown")) for i in positive}
    if not _at_least(summed, total, 0.50, optimistic):
        return False, {}
    ratio = _ratio(summed, total)
    return True, {"front_share": ratio["upper"] if optimistic else ratio["lower"],
                  "front_share_raw": ratio["upper_raw"] if optimistic else ratio["lower_raw"],
                  "scope": "cross_project" if len(projects) >= 2 else "local_project"}


def _tri_state(lower: bool, upper: bool) -> bool | None:
    if lower and upper:
        return True
    if not lower and not upper:
        return False
    return None


def decide_routes(tasks: list[dict[str, Any]], incidents: list[str] | None = None) -> dict[str, Any]:
    if incidents:
        return {"decision": "STOP_INCIDENT", "incidents": sorted(set(incidents)), "anchor": None,
                "reopen": "fix_incident_and_refreeze"}
    metrics = compute_metrics(tasks)
    union = metrics["union_U"]
    union_excluded = bool(union["known"] and Fraction(str(union["upper_raw"])) < Fraction("0.30"))
    flags = {"union_upper": union["upper"], "handoff_single_global_excluded": union_excluded}
    if len(tasks) < 20:
        return _hold("HOLD_DATA", "primary_tasks_below_20", task_count=len(tasks),
                     reopen="complete_frozen_cohort_to_20_or_7_days", **flags)
    ids = [t.get("id") for t in tasks]
    if any(not isinstance(i, str) or not i for i in ids):
        return _hold("HOLD_DATA", "missing_task_id", reopen="repair_task_identity", **flags)
    if len(set(ids)) != len(ids):
        return _hold("HOLD_DATA", "duplicate_task_id", reopen="deduplicate_registry", **flags)
    if any(not isinstance(t.get("project"), str) or not t.get("project") for t in tasks):
        return _hold("HOLD_DATA", "missing_project_identity", reopen="repair_project_mapping", **flags)
    if not metrics["denominator_known"]:
        return _hold("HOLD_DATA", "zero_or_unknown_denominator", reopen="repair_critical_metering", **flags)
    for task in tasks:
        finish = task.get("finish")
        if not isinstance(finish, dict) or "eligible" not in finish or (
                "io" not in finish and "suffix_io" not in finish):
            return _hold("HOLD_DATA", "missing_finish", reopen="complete_derived_fields_before_selection", **flags)
        if finish.get("eligible") is True and _interval(finish.get("io", finish.get("suffix_io"))) is None:
            return _hold("HOLD_DATA", "missing_finish_io", reopen="complete_derived_fields_before_selection", **flags)
    total = _sum_intervals([_total_interval(t) for t in tasks])
    if total is None:
        return _hold("HOLD_DATA", "missing_denominator_interval", reopen="repair_critical_metering", **flags)

    finish_state = _tri_state(_finish_qualifies(tasks, total, False), _finish_qualifies(tasks, total, True))
    if finish_state is None:
        return _hold("HOLD_DATA", "uncertainty_changes_route_or_anchor", field="FINISH",
                     lower=_finish_qualifies(tasks, total, False), upper=True, reopen="bound_first_changing_gap", **flags)
    if finish_state:
        ratio = _ratio(_sum_intervals(_finish_values(tasks)), total)
        return {
            "decision": "FINISH", "anchor": "G", "metrics_scope": metrics,
            "finish_share": ratio["lower"], "finish_share_interval": [ratio["lower"], ratio["upper"]],
            "route_field_gaps": [a for a in ANCHOR_ORDER
                                 if any(_anchor_value(t, a, "eligible") is None for t in tasks)],
            "requires_independent_confirmation": True, "production_default_change": False,
            "reopen": "new_evidence_or_repeated_project_signal_only", **flags,
        }

    for anchor in ANCHOR_ORDER:
        if any(_anchor_value(t, anchor, "eligible") is None for t in tasks):
            return _hold("HOLD_DATA", "critical_anchor_interval_missing", field=anchor,
                         reopen="repair_anchor_coverage", **flags)
        lower_ok, lower_info = _anchor_qualifies(tasks, total, anchor, False)
        upper_ok, upper_info = _anchor_qualifies(tasks, total, anchor, True)
        state = _tri_state(lower_ok, upper_ok)
        if state is None:
            return _hold("HOLD_DATA", "uncertainty_changes_route_or_anchor", field=anchor,
                         lower=lower_info, upper=upper_info, reopen="bound_first_changing_gap", **flags)
        if state:
            result = {"decision": "047-D", "anchor": anchor, "metrics_scope": metrics,
                      "observed_U": metrics["anchors"][anchor]["observed"]["value"],
                      **lower_info,
                      "requires_independent_confirmation": True, "production_default_change": False,
                      "reopen": "new_evidence_or_repeated_project_signal_only", **flags}
            u = metrics["anchors"][anchor]["eligible"]
            if u["known"] and Fraction(str(u["lower_raw"])) < Fraction("0.40"):
                result["required_realization_ratio"] = round(0.30 / u["lower_raw"], 4)
            result["local_only"] = lower_info.get("positive_projects", 0) < 2
            return result

    for task in tasks:
        front = task.get("front")
        if not isinstance(front, dict) or "edited" not in front or (
                "prefix_io" not in front and "io" not in front):
            return _hold("HOLD_DATA", "missing_front", reopen="complete_derived_fields_before_selection", **flags)
        if front.get("edited") is True and _interval(front.get("prefix_io", front.get("io"))) is None:
            return _hold("HOLD_DATA", "missing_front_io", reopen="complete_derived_fields_before_selection", **flags)
    lower_ok, lower_info = _front_qualifies(tasks, total, False)
    upper_ok, upper_info = _front_qualifies(tasks, total, True)
    state = _tri_state(lower_ok, upper_ok)
    if state is None or (state and lower_info.get("scope") != upper_info.get("scope")):
        return _hold("HOLD_DATA", "uncertainty_changes_route_or_anchor", field="FRONT",
                     lower=lower_info, upper=upper_info, reopen="bound_first_changing_gap", **flags)
    if state:
        return {"decision": "FRONT", "anchor": "pre_first_edit", "metrics_scope": metrics,
                **lower_info, "scope": lower_info.get("scope", "cross_project"),
                "cross_project_release": lower_info.get("scope") == "cross_project",
                "requires_independent_confirmation": True, "production_default_change": False,
                "reopen": "new_evidence_or_repeated_project_signal_only", **flags}
    return {"decision": "046-E", "anchor": None, "fallback": True, "metrics_scope": metrics,
            "requires_independent_confirmation": True, "production_default_change": False,
            "reopen": "offline_evidence_benchmark_then_optional_behavior_study", **flags}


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


_VERIFIED_TOKEN = object()


class VerifiedRegistration:
    """Opaque receipt produced only by verify_formal_batch()."""

    def __init__(self, token: object, *, tasks_sha256: str, manifest_sha256: str,
                 batch_manifest_sha256: str, events_sha256: str, registration_ledger_id: str,
                 test_only: bool, verification_level: str) -> None:
        if token is not _VERIFIED_TOKEN:
            raise ValueError("VerifiedRegistration must be created by verify_formal_batch")
        self._token = token
        self.tasks_sha256 = tasks_sha256
        self.manifest_sha256 = manifest_sha256
        self.batch_manifest_sha256 = batch_manifest_sha256
        self.events_sha256 = events_sha256
        self.registration_ledger_id = registration_ledger_id
        self.test_only = test_only
        self.verification_level = verification_level

    def valid(self) -> bool:
        return self._token is _VERIFIED_TOKEN


def _read_json(path: Path) -> tuple[Any, str | None]:
    try:
        raw = path.read_bytes()
        return json.loads(raw.decode("utf-8")), None
    except Exception as error:  # noqa: BLE001
        return None, f"bad_json:{type(error).__name__}"


def _read_jsonl(path: Path) -> tuple[list[dict[str, Any]], str | None]:
    try:
        rows = []
        for line in path.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            value = json.loads(line)
            if not isinstance(value, dict):
                return [], "jsonl_not_object"
            rows.append(value)
        return rows, None
    except Exception as error:  # noqa: BLE001
        return [], f"bad_jsonl:{type(error).__name__}"


def verify_formal_batch(batch_dir: Path | str, *, mode: str = "production",
                        manifest_path: Path | None = None) -> dict[str, Any]:
    """Verify a frozen batch directory independently and return a decision.

    Directory files: batch.json, registry.jsonl, events.jsonl, close.json.
    Test-only batches are rejected unless mode == "test"; test outputs are
    labelled test_only=true and remain isolated from the production entry.
    """
    import v142_reduce as reducer  # local import avoids a module cycle at import time

    root = Path(batch_dir)
    manifest_file = manifest_path or MANIFEST
    reasons: list[str] = []
    batch_raw = b""
    batch: dict[str, Any] = {}
    batch_manifest_sha = ""
    try:
        batch_raw = (root / "batch.json").read_bytes()
        batch_manifest_sha = hashlib.sha256(batch_raw).hexdigest()
        loaded = json.loads(batch_raw.decode("utf-8"))
        if isinstance(loaded, dict):
            batch = loaded
        else:
            reasons.append("batch_manifest_invalid")
    except Exception as error:  # noqa: BLE001
        reasons.append(f"batch_manifest_missing_or_invalid:{type(error).__name__}")
    if batch:
        if batch.get("schema") != "adaptive-pi-v1.4.3.1-batch-1":
            reasons.append("batch_schema_mismatch")
        if batch.get("reducer_version") != reducer.REDUCER_VERSION:
            reasons.append("reducer_version_mismatch")
        if batch.get("event_schema") not in reducer.SUPPORTED_EVENT_SCHEMAS:
            reasons.append("event_schema_mismatch")
        is_test = batch.get("test_only") is True
        if mode == "production" and is_test:
            reasons.append("test_batch_rejected_by_production")
        if mode == "test" and not is_test:
            reasons.append("test_mode_requires_test_only_batch")
        ledger_id = batch.get("registration_ledger_id")
        if not isinstance(ledger_id, str) or not ledger_id.strip():
            reasons.append("missing_ledger_id")
            ledger_id = ""
        manifest_sha = file_sha256(manifest_file) if manifest_file.exists() else ""
        if batch.get("manifest_sha256") != manifest_sha:
            reasons.append("manifest_digest_mismatch")
        manifest = batch.get("manifest_sha256")
        if not isinstance(manifest, str) or not manifest:
            reasons.append("missing_frozen_hash")
        events_path = root / "events.jsonl"
        registry_path = root / "registry.jsonl"
        close_path = root / "close.json"
        events_sha = file_sha256(events_path) if events_path.is_file() else ""
        registry_sha = file_sha256(registry_path) if registry_path.is_file() else ""
        close_sha = file_sha256(close_path) if close_path.is_file() else ""
        if not events_sha or batch.get("events_sha256") != events_sha:
            reasons.append("events_digest_mismatch")
        if not registry_sha or batch.get("registry_sha256") != registry_sha:
            reasons.append("registry_digest_mismatch")
        if not close_sha or batch.get("close_sha256") != close_sha:
            reasons.append("close_receipt_mismatch")
        events, parse_errors = reducer.load_events(events_path) if events_path.is_file() else ([], ["missing_events"])
        close, close_error = _read_json(close_path)
        if close_error:
            reasons.append(close_error)
        close = close if isinstance(close, dict) else {}
        if close.get("closed") is not True:
            reasons.append("batch_not_closed")
        if int(close.get("dropped") or 0) != 0:
            reasons.append("observer_dropped_events")
        if int(close.get("errors") or 0) != 0:
            reasons.append("observer_errors")
        if close.get("event_count") != len(events):
            reasons.append("event_count_mismatch")
        if close.get("events_sha256") not in (None, events_sha):
            reasons.append("close_events_digest_mismatch")
        if parse_errors:
            reasons.extend(f"parse_error:{e}" for e in parse_errors[:3])
        closure = reducer.closure_stats(events, parse_gaps=parse_errors, close_proof=close)
        if closure["sequence_holes"]:
            reasons.append("sequence_hole")
        if not closure["closed"] or not closure["event_count_ok"]:
            reasons.append("closure_incomplete")
        # Recompute rows from the raw events; never trust precomputed rows.
        allowed_projects = batch.get("allowed_projects")
        if not isinstance(allowed_projects, list) or not allowed_projects:
            reasons.append("missing_allowed_projects")
            allowed_projects = None
        rows, _reports, summary = reducer.reduce_events(
            events, cutoff_ms=close.get("cutoff_ms"), parse_gaps=parse_errors,
            allowed_projects=allowed_projects)
        if summary["incidents"]:
            return {"decision": {"decision": "STOP_INCIDENT", "incidents": summary["incidents"],
                                  "reason_codes": ["incident_present"], "test_only": is_test,
                                  "production_default_change": False, "requires_independent_confirmation": False},
                    "test_only": is_test, "reasons": reasons, "rows": rows,
                    "batch_manifest_sha256": batch_manifest_sha, "manifest_sha256": manifest,
                    "events_sha256": events_sha, "reducer_version": reducer.REDUCER_VERSION}
        if summary["gaps"]:
            reasons.append("reducer_gaps_present")
            reasons.extend(f"gap:{g}" for g in sorted(set(summary["gaps"]))[:10])
        registry, registry_error = _read_jsonl(registry_path)
        if registry_error:
            reasons.append(registry_error)
        registry_by_id: dict[str, dict[str, Any]] = {}
        for entry in registry:
            tid = entry.get("task_id")
            if not isinstance(tid, str) or not tid:
                reasons.append("registry_missing_task_id")
                continue
            if tid in registry_by_id:
                reasons.append("registry_duplicate_task_id")
                continue
            registry_by_id[tid] = entry
            if not entry.get("ledger_id") or entry.get("ledger_id") != ledger_id:
                reasons.append("registry_ledger_mismatch")
            if entry.get("batch_manifest_sha256") not in (None, batch_manifest_sha):
                # The registry is frozen independently; it may bind the batch id
                # rather than its own digest, but never a different explicit digest.
                if entry.get("batch_manifest_sha256"):
                    reasons.append("registry_batch_digest_mismatch")
            if entry.get("source") != "prospective":
                reasons.append("registry_untrusted_source")
            if not isinstance(entry.get("registered_at"), str) or not entry.get("registered_at"):
                reasons.append("registry_missing_registered_at")
            if entry.get("batch_id") is not None and entry.get("batch_id") != batch.get("batch_id"):
                reasons.append("registry_batch_id_mismatch")
            if entry.get("manifest_sha256") not in (None, manifest):
                reasons.append("registry_manifest_digest_mismatch")
        row_ids = [row["id"] for row in rows]
        if len(row_ids) != len(set(row_ids)):
            reasons.append("duplicate_task_id")
        if not registry_by_id or sorted(registry_by_id) != sorted(row_ids):
            reasons.append("registry_row_set_mismatch")
        for row in rows:
            entry = registry_by_id.get(row["id"], {})
            if entry:
                if entry.get("project") != row.get("project"):
                    reasons.append("registry_project_mismatch")
                if entry.get("initial_resource") != row.get("model"):
                    reasons.append("registry_resource_mismatch")
                if entry.get("initial_effort") != row.get("effort"):
                    reasons.append("registry_effort_mismatch")
                if entry.get("source") != row.get("source"):
                    reasons.append("registry_source_mismatch")
            if row.get("source") != "prospective":
                reasons.append("untrusted_task_source")
            if row.get("primary_queue") is not True or entry.get("queue") not in (None, "primary"):
                reasons.append("non_primary_queue_task")
            if row.get("protocol_deviations"):
                reasons.append("protocol_deviation_present")
            if row.get("gaps"):
                reasons.append("row_gaps_present")
            if row.get("incidents"):
                reasons.append("row_incident_present")
        # Validate every material field against a second recomputation.
        rows_again, _, _ = reducer.reduce_events(
            events, cutoff_ms=close.get("cutoff_ms"), parse_gaps=parse_errors,
            allowed_projects=allowed_projects)
        if canonical_tasks_sha256(rows_again) != canonical_tasks_sha256(rows):
            reasons.append("recompute_mismatch")
        dedup_reasons = sorted(set(reasons))
        if dedup_reasons:
            decision = _hold("HOLD_DATA", dedup_reasons[0], reason_codes=dedup_reasons,
                             test_only=is_test, production_default_change=False,
                             requires_independent_confirmation=False,
                             reopen="repair_frozen_batch_and_rerun_verification")
            decision["test_only"] = is_test
            return {"decision": decision, "test_only": is_test, "reasons": dedup_reasons,
                    "rows": rows, "summary": summary, "closure": closure,
                    "batch_manifest_sha256": batch_manifest_sha, "manifest_sha256": manifest,
                    "events_sha256": events_sha, "reducer_version": reducer.REDUCER_VERSION}
        verification_level = "test_only_independent_batch" if is_test else "production_independent_batch"
        receipt = VerifiedRegistration(
            _VERIFIED_TOKEN, tasks_sha256=canonical_tasks_sha256(rows),
            manifest_sha256=manifest, batch_manifest_sha256=batch_manifest_sha,
            events_sha256=events_sha, registration_ledger_id=ledger_id,
            test_only=is_test, verification_level=verification_level)
        result = profile_tasks(rows, verified_registration=receipt, test_only=is_test)
        decision = dict(result["decision"])
        decision["test_only"] = is_test
        decision["production_default_change"] = False
        decision.setdefault("requires_independent_confirmation", not is_test)
        decision["verification"] = {
            "verification_level": verification_level,
            "manifest_sha256": manifest, "batch_manifest_sha256": batch_manifest_sha,
            "events_sha256": events_sha,
            "registration_ledger_id": ledger_id,
            "reducer_version": reducer.REDUCER_VERSION,
            "reasons": [],
        }
        return {"decision": decision, "rows": rows, "summary": summary, "closure": closure,
                "test_only": is_test, "reasons": [],
                "batch_manifest_sha256": batch_manifest_sha, "manifest_sha256": manifest,
                "events_sha256": events_sha, "reducer_version": reducer.REDUCER_VERSION,
                "verification_level": verification_level}


def coverage_hold_reason(tasks: list[dict[str, Any]], coverage: dict[str, Any] | None) -> str | None:
    if not isinstance(coverage, dict) or not coverage:
        return "missing_coverage"
    if coverage.get("decision_input_ready") is not True:
        return str(coverage.get("hold_reason") or "explicit_not_ready")
    if coverage.get("source") not in ("prospective", "prospective_registered"):
        return "untrusted_source"
    if coverage.get("frozen") is not True:
        return "not_frozen"
    if not coverage.get("manifest_sha256"):
        return "missing_frozen_hash"
    if coverage.get("manifest_sha256") != file_sha256(MANIFEST):
        return "manifest_digest_mismatch"
    if not coverage.get("batch_manifest_sha256"):
        return "missing_batch_manifest"
    if not coverage.get("events_sha256"):
        return "missing_events_hash"
    if not coverage.get("registration_ledger_id") or not isinstance(coverage.get("registration_ledger_id"), str):
        return "missing_ledger_id"
    if coverage.get("reducer_version") != "v1431-reducer-1":
        return "reducer_version_mismatch"
    if coverage.get("registry_reconciled") is not True:
        return "registry_not_reconciled"
    if coverage.get("gaps"):
        return "coverage_gaps_present"
    if "registered_task_ids" not in coverage or not isinstance(coverage.get("registered_task_ids"), list):
        return "registry_required"
    if coverage.get("input_sha256") != canonical_tasks_sha256(tasks):
        return "input_digest_mismatch"
    registered = [str(x) for x in coverage.get("registered_task_ids", [])]
    if len(registered) != len(set(registered)):
        return "registry_duplicate_id"
    task_ids = [str(t.get("id")) for t in tasks]
    if len(task_ids) != len(set(task_ids)):
        return "duplicate_task_id"
    if sorted(registered) != sorted(task_ids):
        return "registry_mismatch"
    for task in tasks:
        source = task.get("source")
        if not source:
            return "missing_task_source"
        if source != "prospective":
            return "untrusted_task_source"
        if task.get("primary_queue") is not True:
            return "non_primary_queue_task"
        if task.get("protocol_deviations"):
            return "protocol_deviation_present"
        if task.get("incidents"):
            return "row_incident_present"
        if task.get("gaps"):
            return "row_gaps_present"
    return None


def profile_tasks(tasks: list[dict[str, Any]], incidents: list[str] | None = None,
                  coverage: dict[str, Any] | None = None,
                  verified_registration: VerifiedRegistration | None = None,
                  test_only: bool = False) -> dict[str, Any]:
    metrics = compute_metrics(tasks)
    all_incidents = set(incidents or [])
    for task in tasks:
        if isinstance(task.get("incidents"), list):
            all_incidents.update(str(x) for x in task["incidents"] if x)
    if all_incidents:
        decision = decide_routes(tasks, sorted(all_incidents))
        decision["reason_codes"] = ["incident_present"]
        decision["incident_count"] = len(all_incidents)
    elif verified_registration is not None:
        valid = (isinstance(verified_registration, VerifiedRegistration)
                 and verified_registration.valid()
                 and verified_registration.tasks_sha256 == canonical_tasks_sha256(tasks))
        hold_reason = None if valid else "independent_registration_invalid"
        if hold_reason is None:
            # Defense in depth: even a verified receipt must still satisfy the
            # task-level queue/source/deviation/gap constraints.
            for task in tasks:
                if task.get("source") != "prospective":
                    hold_reason = "untrusted_task_source"; break
                if task.get("primary_queue") is not True:
                    hold_reason = "non_primary_queue_task"; break
                if task.get("protocol_deviations"):
                    hold_reason = "protocol_deviation_present"; break
                if task.get("gaps"):
                    hold_reason = "row_gaps_present"; break
                if task.get("incidents"):
                    hold_reason = "row_incident_present"; break
        decision = (_hold("HOLD_DATA", hold_reason or "independent_registration_invalid",
                          reason_codes=[hold_reason or "independent_registration_invalid"],
                          test_only=test_only, production_default_change=False,
                          requires_independent_confirmation=False,
                          reopen="complete_independent_registration_and_refreeze")
                    if hold_reason else decide_routes(tasks, []))
        if hold_reason is None:
            decision["reason_codes"] = []
            decision["test_only"] = bool(test_only or verified_registration.test_only)
            decision["verification_level"] = verified_registration.verification_level
    else:
        if not isinstance(coverage, dict) or not coverage:
            hold_reason = "missing_coverage"
        elif coverage.get("hold_reason") and coverage.get("decision_input_ready") is not True:
            hold_reason = str(coverage.get("hold_reason"))
        elif coverage.get("decision_input_ready") is not True:
            hold_reason = str(coverage.get("hold_reason") or "explicit_not_ready")
        else:
            # A coverage dict is material summary only; booleans inside it do
            # not authorize selection. Production/test entries must verify a
            # frozen batch directory instead.
            hold_reason = coverage_hold_reason(tasks, coverage) or "independent_registration_required"
        reason_codes = [hold_reason]
        decision = _hold("HOLD_DATA", hold_reason, reason_codes=reason_codes,
                         test_only=test_only, production_default_change=False,
                         requires_independent_confirmation=False,
                         reopen="complete_frozen_prospective_coverage")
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
    if (out_dir / "tasks.jsonl").resolve() == tasks_path.resolve():
        raise ValueError("refusing to overwrite input tasks file")
    tasks: list[dict[str, Any]] = []
    raw_lines = tasks_path.read_text(encoding="utf-8").splitlines()
    for line in raw_lines:
        if line.strip():
            tasks.append(json.loads(line))
    input_hash = file_sha256(tasks_path)
    task_digest = canonical_tasks_sha256(tasks)
    manifest_hash = file_sha256(MANIFEST)
    effective = dict(coverage or {})
    if effective.get("decision_input_ready") is True:
        if effective.get("input_sha256") != task_digest:
            effective.update(decision_input_ready=False, hold_reason="input_digest_mismatch")
        elif effective.get("manifest_sha256") != manifest_hash:
            effective.update(decision_input_ready=False, hold_reason="manifest_digest_mismatch")
    result = profile_tasks(tasks, incidents, effective)
    boundaries = []
    for task in tasks:
        for boundary in task.get("boundaries", []) if isinstance(task.get("boundaries"), list) else []:
            row = {"taskId": task.get("id"), **boundary}
            if "project" in task:
                row.setdefault("project", task["project"])
            boundaries.append(row)
    hist = historical_reconciliation()
    cov = {
        "manifest_sha256": manifest_hash,
        "inputs_sha256": input_hash,
        "canonical_tasks_sha256": task_digest,
        "historical_checks": hist["checks"], "historical_all_pass": hist["all_checks_pass"],
        "historical_coverage": hist["coverage"], "collection": effective,
        "artifacts": {"tasks": len(tasks), "boundaries": len(boundaries)},
    }
    out_dir.parent.mkdir(parents=True, exist_ok=True)
    temp_dir = Path(tempfile.mkdtemp(prefix=f".{out_dir.name}.tmp-", dir=out_dir.parent))
    try:
        (temp_dir / "tasks.jsonl").write_text("".join(canonical_json(t) + "\n" for t in tasks), encoding="utf-8")
        (temp_dir / "boundaries.jsonl").write_text(
            "".join(canonical_json(row) + "\n" for row in boundaries), encoding="utf-8")
        (temp_dir / "coverage.json").write_text(json.dumps(cov, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        (temp_dir / "decision.json").write_text(json.dumps(result["decision"], indent=2, ensure_ascii=False) + "\n",
                                                 encoding="utf-8")
        (temp_dir / "metrics.json").write_text(json.dumps(result["metrics"], indent=2, ensure_ascii=False) + "\n",
                                                encoding="utf-8")
        with (temp_dir / "strata.csv").open("w", newline="", encoding="utf-8") as handle:
            writer = csv.writer(handle)
            writer.writerow(["view", "group", "n", "task_share", "cost_lower", "cost_upper", "cost_share_lower",
                             "cost_share_upper", "unknown_rate", "insufficient_sample"])
            for view in result["strata"]["views"].values():
                for row in view:
                    writer.writerow([row["view"], row["group"], row["n"], row["task_share"],
                                     (row["cost"] or [None, None])[0], (row["cost"] or [None, None])[1],
                                     row["cost_share"]["lower"], row["cost_share"]["upper"],
                                     row["unknown_rate"], row["insufficient_sample"]])
        # Verify counts and digest before publishing the directory.
        written_tasks = (temp_dir / "tasks.jsonl").read_text(encoding="utf-8").splitlines()
        if len(written_tasks) != len(tasks) or len((temp_dir / "boundaries.jsonl").read_text().splitlines()) != len(boundaries):
            raise RuntimeError("artifact count verification failed")
        out_dir.mkdir(parents=True, exist_ok=True)
        for name in ("tasks.jsonl", "boundaries.jsonl", "coverage.json", "decision.json", "metrics.json", "strata.csv"):
            os.replace(temp_dir / name, out_dir / name)
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)
    return result


def write_formal_artifacts(batch_dir: Path, out_dir: Path, *, test_only: bool = False,
                           manifest_path: Path | None = None) -> dict[str, Any]:
    result = verify_formal_batch(batch_dir, mode="test" if test_only else "production",
                                 manifest_path=manifest_path)
    out_dir.parent.mkdir(parents=True, exist_ok=True)
    temp_dir = Path(tempfile.mkdtemp(prefix=f".{out_dir.name}.tmp-", dir=out_dir.parent))
    try:
        tasks = result.get("rows", [])
        (temp_dir / "tasks.jsonl").write_text(
            "".join(canonical_json(t) + "\n" for t in tasks), encoding="utf-8")
        (temp_dir / "decision.json").write_text(
            json.dumps(result["decision"], indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        coverage = {
            "test_only": bool(test_only or result.get("test_only")),
            "verification_level": result.get("verification_level"),
            "manifest_sha256": result.get("manifest_sha256"),
            "batch_manifest_sha256": result.get("batch_manifest_sha256"),
            "events_sha256": result.get("events_sha256"),
            "reducer_version": result.get("reducer_version"),
            "reasons": result.get("reasons", []),
            "closure": result.get("closure", {}),
            "decision_input_ready": bool(result.get("decision", {}).get("verification")),
        }
        (temp_dir / "coverage.json").write_text(
            json.dumps(coverage, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        if tasks:
            metrics = compute_metrics(tasks)
            (temp_dir / "metrics.json").write_text(
                json.dumps(metrics, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        out_dir.mkdir(parents=True, exist_ok=True)
        for name in ("tasks.jsonl", "decision.json", "coverage.json", "metrics.json"):
            src = temp_dir / name
            if src.exists():
                os.replace(src, out_dir / name)
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)
    return result


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["history", "synthetic", "profile", "manifest"])
    parser.add_argument("--tasks", type=Path)
    parser.add_argument("--batch-dir", type=Path)
    parser.add_argument("--out", type=Path)
    parser.add_argument("--coverage", type=Path)
    parser.add_argument("--test-only", action="store_true")
    parser.add_argument("--manifest", type=Path, default=None)
    args = parser.parse_args()
    if args.command == "history":
        payload = historical_reconciliation()
    elif args.command == "synthetic":
        payload = synthetic_fixture()
    elif args.command == "manifest":
        payload = load_manifest()
    elif args.batch_dir:
        if not args.out:
            parser.error("profile --batch-dir requires --out")
        payload = write_formal_artifacts(
            args.batch_dir, args.out, test_only=args.test_only, manifest_path=args.manifest)
    else:
        if not args.tasks or not args.out:
            parser.error("profile requires --tasks and --out, or --batch-dir and --out")
        coverage = json.loads(args.coverage.read_text(encoding="utf-8")) if args.coverage else {}
        payload = write_artifacts(args.tasks, args.out, coverage)
    print(json.dumps(payload, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
