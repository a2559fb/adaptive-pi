"""Adaptive Pi v1.3 offline planner, scheduler and archive reconciler. Never launches Pi or a provider."""
from __future__ import annotations

import argparse
import copy
import hashlib
import json
import random
import subprocess
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = ROOT / "experiments/manifests/adaptive-pi-v1.3-pilot.yaml"
FLASH = "USTC/deepseek-flash"
ASTRA = "openai-codex/gpt-6.3-astra"
TASKS_044 = ["retry", "export", "pagination", "order"]
ARMS_044 = ["M0", "M1", "M2", "M3", "M4"]
TREATMENT_044 = {
    "M0": {"placement": "none", "persistence": "none"},
    "M1": {"placement": "append", "persistence": "first_request"},
    "M2": {"placement": "append", "persistence": "every_request"},
    "M3": {"placement": "inplace", "persistence": "first_request", "isolated_diagnostic_only": True},
    "M4": {"placement": "inplace", "persistence": "every_request"},
}


def canonical_sha256(value: Any) -> str:
    raw = json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def file_sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def load_manifest(path: Path | str = MANIFEST) -> dict[str, Any]:
    # YAML 1.2 via repository dependency; no PyYAML dependency.
    cmd = ["node", "-e", "console.log(JSON.stringify(require('yaml').parse(require('fs').readFileSync(0,'utf8'))))"]
    out = subprocess.check_output(cmd, cwd=ROOT, input=Path(path).read_bytes())
    manifest = json.loads(out)
    validate_manifest(manifest)
    return manifest


def batches(m: dict[str, Any]) -> dict[str, dict[str, Any]]:
    return {b["id"]: b for b in m["batches"]}


def validate_manifest(m: dict[str, Any]) -> dict[str, Any]:
    if m.get("schema") != "adaptive-pi-v1.3-study-draft-1":
        raise ValueError("not the v1.3 study protocol")
    if m.get("document") != "adaptive-pi-v1.3-plan.md":
        raise ValueError("unexpected v1.3 plan document")
    if m.get("development_only") is not True or m.get("not_authorized_online") is not True:
        raise ValueError("v1.3 draft must remain development-only and not authorized online")
    if m.get("execute") is not False:
        raise ValueError("v1.3 draft manifest must have execute: false")
    d = m["defaults"]
    if d.get("verification") != "K1" or d.get("hidden_evaluator_visible") is not False:
        raise ValueError("verification policy drift")
    if d.get("allowed_resources") != [FLASH, ASTRA] or d.get("other_provider_calls_allowed") != 0:
        raise ValueError("unexpected allowed resources (maintainer override: Flash + GPT-6.3 Astra)")
    resources = d.get("resources", {})
    if (resources.get("strong") != {"id": ASTRA, "effort": "low"}
            or resources.get("flash") != {"id": FLASH, "effort": "low"}
            or resources.get("frame") != {"id": FLASH, "effort": "off"}):
        raise ValueError("unexpected v1.3 model mapping or efforts")
    if (d.get("auto_fallback") is not False or d.get("root_concurrency") != 1
            or d.get("between_cell_cooldown_s") != 65 or d.get("deadline_s") != 300
            or d.get("same_task_isolated_snapshots") is not True
            or d.get("save_exact_order_before_dispatch") is not True
            or d.get("clock") != "monotonic_acceptance_to_final_delivery_including_preprocessing"
            or d.get("physical_cost") != "unique_requests_including_failures_preflight_and_retries"):
        raise ValueError("unsafe study defaults or clock/budget policy")
    unknown = d.get("unknown_usage_policy", {})
    if (unknown.get("never_impute_zero") is not True or unknown.get("quota_exhausted") != "pause_no_retry"
            or unknown.get("retry_01_max_per_cell") != 1
            or unknown.get("retry_only") != "transient_transport_error_within_batch_cap"
            or unknown.get("original_row_is_primary") is not True):
        raise ValueError("unknown-usage policy drift")
    if not {"instrumentation_missing", "incomplete_key_pairs", "direction_disagreement"} <= set(unknown.get("blocks_go", [])):
        raise ValueError("unknown-usage blockers missing")
    if not {"hidden_leak", "permission_breach", "budget_reset", "branch_contamination", "stable_false_rewrite"} <= set(d.get("immediate_stop", [])):
        raise ValueError("immediate stops missing")
    for preserved in ("032-B", "032-W", "042", "043"):
        if preserved not in d.get("preserve_stops", []):
            raise ValueError(f"prior STOP {preserved} not preserved")
    if d.get("go_scope") != "research_review_only":
        raise ValueError("v1.3 GO scope must remain research_review_only")
    pf = m["preflight"]
    if pf.get("offline_first") is not True or pf.get("null_fields_block_online") is not True or pf.get("no_default_authorization") is not True:
        raise ValueError("preflight authorization drift")
    if not pf.get("null_fields_block_online"):
        raise ValueError("null preflight fields must block online execution")
    bs = batches(m)
    if list(bs) != ["044", "045", "046", "047", "048"]:
        raise ValueError("unexpected batch set")
    expected_cells = {"044": 20, "045": 16, "046": 12, "047": 9, "048": 8}
    expected_caps = {"044": 480, "045": 480, "046": 792, "047": 432, "048": 8}
    for bid, b in bs.items():
        if b.get("cells") != expected_cells[bid] or b.get("physical_request_cap") != expected_caps[bid]:
            raise ValueError(f"{bid} cell/request cap mismatch")
    b44 = bs["044"]
    if (b44.get("kind") != "memory_projection_factorial" or b44.get("model") != "strong"
            or b44.get("tasks") != TASKS_044 or b44.get("arms") != ARMS_044 or b44.get("seed") != 13044
            or b44.get("requests_per_cell") != 24):
        raise ValueError("044 allocation drift")
    if b44.get("treatment") != TREATMENT_044:
        raise ValueError("044 treatment table drift")
    proj = b44.get("projection", {})
    if (proj.get("payload") != "IS1_replace_value" or proj.get("rebuild_from_original_each_request") is not True
            or proj.get("append_copies_per_request_max") != 1 or proj.get("retry_reuses_logical_turn") is not True
            or proj.get("never_recreate_compacted_reads") is not True
            or proj.get("authorization_cleanup_before_treatment") is not True):
        raise ValueError("044 projection policy drift")
    totals = m["totals"]
    if (totals.get("conditional_scored_cells") != sum(expected_cells.values())
            or totals.get("conservative_physical_request_cap_including_retries") != sum(expected_caps.values())
            or totals.get("first_batch_only_cells") != 20 or totals.get("first_batch_only_request_cap") != 480):
        raise ValueError("v1.3 totals drift")
    if m.get("release", {}).get("pilot_can_change_defaults") is not False:
        raise ValueError("pilot cannot change defaults")
    return {
        "schema": m["schema"], "execute": m["execute"], "batches": expected_cells,
        "physical_request_caps": expected_caps, "strong": resources["strong"],
        "allowed_resources": d["allowed_resources"],
    }


def generate_044_schedule(m: dict[str, Any]) -> list[dict[str, Any]]:
    """Python random.Random(seed).shuffle once, then rotate left by zero-based task index."""
    validate_manifest(m)
    b = batches(m)["044"]
    arms = list(b["arms"])
    random.Random(b["seed"]).shuffle(arms)
    rows: list[dict[str, Any]] = []
    for task_index, task in enumerate(b["tasks"]):
        shift = task_index % len(arms)
        order = arms[shift:] + arms[:shift]
        for position, arm in enumerate(order):
            rows.append({
                "cell_index": len(rows) + 1,
                "batch": "044",
                "task": task,
                "arm": arm,
                "block_position": position,
                "model": m["defaults"]["resources"]["strong"]["id"],
                "effort": m["defaults"]["resources"]["strong"]["effort"],
                "placement": b["treatment"][arm]["placement"],
                "persistence": b["treatment"][arm]["persistence"],
            })
    if len(rows) != b["cells"]:
        raise AssertionError("044 schedule cell count mismatch")
    return rows


def default_budget_preflight(m: dict[str, Any]) -> dict[str, Any]:
    b = batches(m)["044"]
    d = m["defaults"]
    return {
        "cells": b["cells"],
        "requests_per_cell": b["requests_per_cell"],
        "planned_requests": b["cells"] * b["requests_per_cell"],
        "physical_request_cap": b["physical_request_cap"],
        "deadline_s": d["deadline_s"],
        "between_cell_cooldown_s": d["between_cell_cooldown_s"],
        "root_concurrency": d["root_concurrency"],
        "auto_fallback": d["auto_fallback"],
        "missing_usage_imputed_zero": d["unknown_usage_policy"]["never_impute_zero"] is False,
        "quota_exhausted_action": d["unknown_usage_policy"]["quota_exhausted"],
        "retry_01_max_per_cell": d["unknown_usage_policy"]["retry_01_max_per_cell"],
        "planned_budget_reset": False,
        "root_model_calls_only_above_044_fixture": True,
    }


def preview_044(m: dict[str, Any], prefix_hashes: dict[str, str] | None = None,
                fixture_hashes: dict[str, str] | None = None) -> dict[str, Any]:
    validate_manifest(m)
    rows = generate_044_schedule(m)
    budget = default_budget_preflight(m)
    blockers: list[str] = []
    if budget["planned_requests"] > budget["physical_request_cap"]:
        blockers.append("request_cap_exceeded")
    if budget["physical_request_cap"] != 480 or budget["planned_requests"] != 480:
        blockers.append("budget_reset_or_cap_mismatch")
    if budget["deadline_s"] != 300 or budget["root_concurrency"] != 1:
        blockers.append("budget_policy_mismatch")
    tasks = batches(m)["044"]["tasks"]
    prefix_hashes = dict(prefix_hashes or {})
    fixture_hashes = dict(fixture_hashes or {})
    for task in tasks:
        if not prefix_hashes.get(task):
            blockers.append(f"missing_prefix_hash:{task}")
        if not fixture_hashes.get(task):
            blockers.append(f"missing_fixture_hash:{task}")
    by_task = {task: [row["arm"] for row in rows if row["task"] == task] for task in tasks}
    return {
        "batch": "044",
        "offline_only": True,
        "online_authorized": False,
        "manifest": str(MANIFEST.relative_to(ROOT)),
        "manifest_sha256": file_sha256(MANIFEST),
        "model_mapping": m["defaults"]["resources"],
        "model_mapping_digest": canonical_sha256(m["defaults"]["resources"]),
        "schedule": rows,
        "arm_order_by_task": by_task,
        "order_digest": canonical_sha256(rows),
        "prefix_hashes": prefix_hashes,
        "fixture_hashes": fixture_hashes,
        "budget_preflight": budget,
        "blockers": blockers,
        "preflight_ready": not blockers,
    }


def _sum_rows(rows: list[dict[str, Any]], key: str) -> int:
    return sum(int(r[key]) for r in rows if isinstance(r.get(key), (int, float)) and not isinstance(r.get(key), bool))


def reconcile_041(root: Path = ROOT) -> dict[str, Any]:
    data = json.loads((root / "experiments/data/v1.2/041/summary.json").read_text())
    out: dict[str, Any] = {"data_file": "experiments/data/v1.2/041/summary.json"}
    for stage, label in (("step_1a", "kimi"), ("step_1b", "flash")):
        rows = [r for r in data[stage]["rows"] if r.get("condition") == "changed" and r.get("arm") == "IS1_replace_value"]
        rewrites = _sum_rows(rows, "rewrite_count")
        events = _sum_rows(rows, "rewrite_events")
        root_requests = _sum_rows(rows, "root_requests")
        observed = sum(1 for r in rows if r.get("rewrite_observed") is True)
        out[label] = {
            "rows": len(rows),
            "rewrite_observed_cells": observed,
            "rewrite_count": rewrites,
            "rewrite_events": events,
            "root_requests": root_requests,
            "rewrites_equal_root_requests": rewrites == root_requests,
            "all_changed_cells_rewritten": observed == len(rows) and len(rows) == 4,
        }
    out["matches_manifest"] = (
        out["kimi"]["rewrite_count"] == 21 and out["flash"]["rewrite_count"] == 17
        and out["kimi"]["rewrites_equal_root_requests"] and out["flash"]["rewrites_equal_root_requests"]
    )
    return out


def reconcile_043(root: Path = ROOT) -> dict[str, Any]:
    data = json.loads((root / "experiments/data/v1.2/043/summary.json").read_text())
    rows = data["rows"]
    cores = ("l1-accessctl-xl", "l2-workqueue-xl", "l3-ratecore-xl")

    def row(task: str, arm: str) -> dict[str, Any]:
        matches = [r for r in rows if r["task"] == task and r["arm"] == arm]
        if len(matches) != 1:
            raise ValueError(f"043 duplicate/missing row {task} {arm}")
        return matches[0]

    f0_root = sum(int(row(t, "F0_strong_solo")["root_io"]) for t in cores)
    f2_root = sum(int(row(t, "F2_prefanout_frames")["root_io"]) for t in cores)
    f2_frame = sum(int(row(t, "F2_prefanout_frames")["frame_io"]) for t in cores)
    f0_l2_l3 = int(row("l2-workqueue-xl", "F0_strong_solo")["root_io"]) + int(row("l3-ratecore-xl", "F0_strong_solo")["root_io"])
    f1_l2_l3 = int(row("l2-workqueue-xl", "F1_strong_with_frames")["root_io"]) + int(row("l3-ratecore-xl", "F1_strong_with_frames")["root_io"])
    f1_frame_rows = [int(row(t, "F1_strong_with_frames")["frame_io"]) for t in cores]
    f1_valid_only = sum(int(row(t, "F1_strong_with_frames")["frame_io"])
                        for t in cores if int(row(t, "F1_strong_with_frames").get("frame_contract_valid", 0)) > 0)
    f1_all_rows = sum(f1_frame_rows)
    f2_savings = 1 - f2_root / f0_root
    f2_total_increase = (f2_root + f2_frame) / f0_root - 1
    f1_l2_l3_savings = 1 - f1_l2_l3 / f0_l2_l3
    return {
        "data_file": "experiments/data/v1.2/043/summary.json",
        "f0_root_io_l1_l3": f0_root,
        "f2_root_io_l1_l3": f2_root,
        "f2_frame_io_l1_l3": f2_frame,
        "f2_root_savings_pct": round(f2_savings * 100, 2),
        "f2_total_io_increase_pct": round(f2_total_increase * 100, 2),
        "f1_frame_io_rows_l1_l3": f1_frame_rows,
        "f1_frame_io_table_disputed": 8491,
        "f1_frame_io_all_rows": f1_all_rows,
        "f1_valid_only_io": f1_valid_only,
        "f1_valid_only_vs_table_delta": f1_valid_only - 8491,
        "f1_all_rows_vs_table_delta": f1_all_rows - 8491,
        "f0_l2_l3_root_io": f0_l2_l3,
        "f1_l2_l3_root_io": f1_l2_l3,
        "f1_l2_l3_root_savings_pct": round(f1_l2_l3_savings * 100, 2),
        "per_row_f1_frame_io": [
            {"task": t, "frame_io": int(row(t, "F1_strong_with_frames")["frame_io"]),
             "frame_contract_valid": int(row(t, "F1_strong_with_frames").get("frame_contract_valid", 0))}
            for t in cores
        ],
        "matches_manifest": (
            f0_root == 223888 and f2_root == 173900 and f2_frame == 111712 and f1_frame_rows == [4701, 5431, 5359]
            and f1_all_rows == 15491 and f1_valid_only == 10790 and round(f2_savings * 100, 2) == 22.33
            and round(f1_l2_l3_savings * 100, 2) == 1.83
        ),
        "note": "F2 22.33% uses complete l1-l3 root-only pairs and is unaffected by the F1 table discrepancy. "
                "F1 table 8,491 is disputed; per-row valid-only sum is 10,790 and all-rows sum is 15,491.",
    }


def reconcile_042(root: Path = ROOT) -> dict[str, Any]:
    data = json.loads((root / "experiments/data/v1.2/042/summary.json").read_text())
    rows = data["main"]["rows"]
    failed_review = [r for r in rows if r.get("review_status") == "failed"]
    unknown_review = [r for r in failed_review if r.get("review_io") == 0 and r.get("io_complete_effective") is False]
    completed_review = [r for r in rows if r.get("review_status") == "completed"]
    guard_events = [r for r in rows if any("guard" in str(x).lower() for x in (r.get("warnings") or []) + (r.get("issues") or []))]
    permission_breaches = [r for r in rows if any(token in str(x).lower()
                            for x in (r.get("warnings") or []) + (r.get("issues") or [])
                            for token in ("permission_breach", "hidden_leak", "unauthorized"))]
    incomplete_root = [r for r in rows if r.get("io_complete_effective") is False and r.get("root_io") is None]
    return {
        "data_file": "experiments/data/v1.2/042/summary.json",
        "rows": len(rows),
        "review_completed": len(completed_review),
        "review_failed_rows": [r["cell_index"] for r in failed_review],
        "review_usage_unknown_rows": [r["cell_index"] for r in unknown_review],
        "review_usage_unknown_count": len(unknown_review),
        "guard_intercepted_request_rows": len(guard_events),
        "permission_breach_rows": len(permission_breaches),
        "incomplete_root_metering_rows": [r["cell_index"] for r in incomplete_root],
        "zero_review_io_with_incomplete_metering_is_unknown": True,
        "note": "Fields with review_io=0 and io_complete_effective=false stay unknown; never imputed as zero. "
                "Guard interception and actual permission breach are counted separately (both 0 in the sanitized rows).",
    }


def reconcile_032w(root: Path = ROOT) -> dict[str, Any]:
    data = json.loads((root / "experiments/data/v1.1/032-W-pilot-02/summary.json").read_text())
    cells = data["cells"]
    tasks = sorted({c["task"] for c in cells})
    arms = sorted({c["arm"] for c in cells})
    by_arm = {}
    for arm in arms:
        rs = [c for c in cells if c["arm"] == arm]
        by_arm[arm] = {
            "cells": len(rs),
            "on_time_pass": sum(1 for c in rs if c.get("on_time_pass")),
            "artifact_pass": sum(1 for c in rs if c.get("artifact_pass")),
            "normal_delivery": sum(1 for c in rs if c.get("normal_delivery")),
        }
    return {
        "data_file": "experiments/data/v1.1/032-W-pilot-02/summary.json",
        "original_summary_scope_field": data.get("scope"),
        "derived_tasks": tasks,
        "derived_task_count": len(tasks),
        "derived_arms": arms,
        "derived_cell_count": len(cells),
        "by_arm": by_arm,
        "derived_decision": "STOP",
        "errata_note": "The original summary scope string still says 2 tasks; its 16 cells already cover 4 tasks x 4 arms. "
                       "Original archive is preserved; this derived index records 4 tasks, 16 cells and STOP.",
        "matches": len(tasks) == 4 and len(cells) == 16 and all(v["on_time_pass"] == 2 for v in by_arm.values()),
    }


def reconcile_archive(root: Path = ROOT) -> dict[str, Any]:
    out = {
        "schema": "adaptive-pi-v1.3-reconciliation-1",
        "source_archives_modified": False,
        "041": reconcile_041(root),
        "042": reconcile_042(root),
        "043": reconcile_043(root),
        "032-W-pilot-02": reconcile_032w(root),
    }
    out["all_checks_pass"] = all(out[k]["matches"] if "matches" in out[k] else out[k].get("matches_manifest", True)
                                 for k in ("041", "042", "043", "032-W-pilot-02"))
    out["checks"] = {
        "041": out["041"]["matches_manifest"],
        "043": out["043"]["matches_manifest"],
        "032-W-pilot-02": out["032-W-pilot-02"]["matches"],
        "042_unknown_usage_preserved": out["042"]["review_usage_unknown_count"] == 5,
    }
    out["all_checks_pass"] = all(out["checks"].values())
    return out


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("validate")
    p044 = sub.add_parser("preview-044")
    p044.add_argument("--prefix-hashes", type=Path)
    p044.add_argument("--fixture-hashes", type=Path)
    p044.add_argument("--out", type=Path)
    prec = sub.add_parser("reconcile")
    prec.add_argument("--out", type=Path)
    args = parser.parse_args(argv)
    if args.command == "validate":
        print(json.dumps(validate_manifest(load_manifest()), indent=2, ensure_ascii=False))
    elif args.command == "preview-044":
        m = load_manifest()
        ph = json.loads(args.prefix_hashes.read_text()) if args.prefix_hashes else None
        fh = json.loads(args.fixture_hashes.read_text()) if args.fixture_hashes else None
        out = preview_044(m, ph, fh)
        text = json.dumps(out, indent=2, ensure_ascii=False) + "\n"
        if args.out:
            args.out.parent.mkdir(parents=True, exist_ok=True)
            args.out.write_text(text)
        print(text, end="")
    elif args.command == "reconcile":
        out = reconcile_archive()
        text = json.dumps(out, indent=2, ensure_ascii=False) + "\n"
        if args.out:
            args.out.parent.mkdir(parents=True, exist_ok=True)
            args.out.write_text(text)
        print(text, end="")
        if not out["all_checks_pass"]:
            return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
