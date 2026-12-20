"""Adaptive Pi v1.3 045 offline planner, cross-validator, previewer and 044 errata reconciler.

Never launches Pi or a provider. The public supplement stays execute:false / not_authorized_online:true.
"""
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
PARENT_MANIFEST = ROOT / "experiments/manifests/adaptive-pi-v1.3-pilot.yaml"
SUPPLEMENT_MANIFEST = ROOT / "experiments/manifests/adaptive-pi-v1.3-045-pilot.yaml"
SUMMARY_044 = ROOT / "experiments/data/v1.3/044/summary.json"
FLASH = "USTC/deepseek-flash"
ASTRA = "openai-codex/gpt-6.3-astra"
TASKS_045 = [
    "structured_1", "structured_2", "interface_1", "interface_2",
    "long_1", "long_2", "unrelated_write", "different_scope",
]
CHANGED_045 = TASKS_045[:6]
STABLE_045 = TASKS_045[6:]
BASELINE_044 = "f0ce8b0720ce19ed948d88b04548b3a429768334"


def canonical_json(value: Any) -> str:
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"))


def canonical_sha256(value: Any) -> str:
    return hashlib.sha256(canonical_json(value).encode("utf-8")).hexdigest()


def file_sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def load_yaml(path: Path | str) -> dict[str, Any]:
    cmd = ["node", "-e", "console.log(JSON.stringify(require('yaml').parse(require('fs').readFileSync(0,'utf8'))))"]
    out = subprocess.check_output(cmd, cwd=ROOT, input=Path(path).read_bytes())
    return json.loads(out)


def load_parent(path: Path | str = PARENT_MANIFEST) -> dict[str, Any]:
    return load_yaml(path)


def load_supplement(path: Path | str = SUPPLEMENT_MANIFEST) -> dict[str, Any]:
    return load_yaml(path)


def _batch(parent: dict[str, Any], batch_id: str) -> dict[str, Any]:
    matches = [b for b in parent.get("batches", []) if b.get("id") == batch_id]
    if len(matches) != 1:
        raise ValueError(f"parent batch {batch_id} missing/duplicate")
    return matches[0]


def _require(condition: bool, message: str) -> None:
    if not condition:
        raise ValueError(message)


def validate_supplement(parent: dict[str, Any], supp: dict[str, Any], locked_candidate: str = "M2") -> dict[str, Any]:
    """Cross-validate the 045 supplement against the unchanged v1.3 parent manifest."""
    _require(supp.get("schema") == "adaptive-pi-v1.3-045-supplement-1", "not the 045 supplement")
    _require(supp.get("document") == "adaptive-pi-v1.3-045-plan.md", "wrong 045 plan document")
    _require(supp.get("repo") == "a2559fb/adaptive-pi", "unexpected repo")
    _require(supp.get("baseline_commit") == BASELINE_044, "supplement baseline commit drift")
    _require(supp.get("parent_manifest") == "experiments/manifests/adaptive-pi-v1.3-pilot.yaml", "wrong parent manifest")
    _require(supp.get("batch") == "045", "wrong batch")
    _require(isinstance(supp.get("execute"), bool) and isinstance(supp.get("not_authorized_online"), bool),
             "execute/not_authorized_online must be booleans")
    _require(supp.get("production_defaults_frozen") is True, "production defaults must stay frozen")
    _require(supp.get("locked_candidate") == locked_candidate == "M2", "locked candidate must be M2")
    parent_defaults = parent["defaults"]
    _require(supp.get("model") == parent_defaults["resources"]["strong"] == {"id": ASTRA, "effort": "low"},
             "model mapping differs from parent strong resource")
    _require(supp.get("other_provider_calls_allowed") == parent_defaults["other_provider_calls_allowed"] == 0,
             "other provider calls must stay 0")
    _require(supp.get("auto_fallback") is False and parent_defaults["auto_fallback"] is False, "fallback drift")
    _require(supp.get("verification") == "K1" and supp.get("hidden_evaluator_visible") is False, "verification policy drift")
    _require(supp.get("root_concurrency") == parent_defaults["root_concurrency"] == 1, "root concurrency drift")
    _require(supp.get("between_cell_cooldown_s") == parent_defaults["between_cell_cooldown_s"] == 65, "cooldown drift")
    _require(parent_defaults["allowed_resources"] == [FLASH, ASTRA], "parent allowed resources drift")
    _require(supp.get("seed") == 13045, "045 seed drift")
    _require(supp.get("order_algorithm") == "python312_random_shuffle_per_task_in_list_order", "order algorithm drift")
    _require(supp.get("arms") == ["M0", "M2"], "supplement arms must be M0/M2")
    _require(supp.get("cells") == 16, "045 cells must be 16")

    b045 = _batch(parent, "045")
    _require(b045.get("kind") == "real_session_transfer", "parent 045 kind drift")
    _require(b045.get("model") == "strong", "parent 045 model role drift")
    _require(b045.get("seed") == 13045 and b045.get("cells") == 16, "parent 045 seed/cells drift")
    _require(b045.get("arms") == ["M0", "locked_044_candidate"], "parent 045 arm protocol drift")
    _require(b045.get("tasks") == TASKS_045, "parent 045 tasks drift")
    _require(b045.get("changed_tasks") == CHANGED_045 and b045.get("stable_tasks") == STABLE_045,
             "parent changed/stable strata drift")
    _require(b045.get("requests_per_cell") == 24 and b045.get("physical_request_cap") == 480,
             "parent 045 budget drift")

    tasks = supp.get("tasks", [])
    _require([t.get("id") for t in tasks] == TASKS_045, "supplement tasks/order drift")
    for t in tasks:
        _require(t.get("stratum") == ("changed" if t["id"] in CHANGED_045 else "stable"), f"stratum drift {t['id']}")
        _require(isinstance(t.get("fixture"), str) and t["fixture"], f"fixture missing {t['id']}")
        _require(t.get("order") in (["M0", "M2"], ["M2", "M0"]), f"task order shape {t['id']}")
    _require(sum(1 for t in tasks[:6] if t["order"][0] == "M2") == 3, "changed tasks must split 3/3 on M2-first")
    _require(sum(1 for t in tasks[:6] if t["order"][0] == "M0") == 3, "changed tasks must split 3/3 on M0-first")
    _require(all(t["order"] == ["M0", "M2"] for t in tasks[6:]), "stable tasks must be M0-first")
    generated_order = generate_task_orders(supp)
    _require(all(generated_order[t["id"]] == t["order"] for t in tasks),
             "supplement listed order does not match Python 3.12 random.Random(13045) shuffle")

    sp = supp["shared_prefix"]
    _require(sp == {
        "count": 8, "mode": "real_prior_session", "max_requests_each": 12, "max_seconds_each": 300,
        "min_intervening_tool_interactions": 3, "require_actual_read": True,
        "missing_prefix": "hold_no_substitution", "require_snapshot_before_and_after_update": True,
        "mutate_mother_snapshot_once_then_clone": True, "isolate_workspace_session_and_sqlite": True,
        "allow_synthetic_prefix": False,
    }, "shared prefix protocol drift")
    parent_sp = b045.get("shared_prefix", {})
    for key, value in parent_sp.items():
        _require(sp.get(key) == value, f"shared prefix differs from parent: {key}")

    proj = supp.get("projection", {})
    _require(proj.get("M0") == {"placement": "none", "persistence": "none"}, "M0 treatment drift")
    _require(proj.get("M2") == {"placement": "append", "persistence": "every_request", "payload": "IS1_replace_value"},
             "M2 treatment drift")
    _require(proj.get("max_eligible_changed_lineages") == 1, "one eligible changed lineage required")
    _require(proj.get("multiple_eligible_lineages") == "hold_fixture_out_of_scope", "multi-lineage must hold")
    for key in ("trusted_project_records_only", "retain_044_channel", "authorization_cleanup_before_treatment",
                "rebuild_from_original_each_request", "retry_reuses_logical_turn",
                "never_recreate_compacted_reads", "independent_active_read_allowed_both_arms"):
        _require(proj.get(key) is True, f"projection flag {key}")
    _require(proj.get("append_copies_per_request_max") == 1 and proj.get("alter_persistence_after_adoption") is False,
             "projection append/persistence drift")

    budget = supp["budget"]
    _require(budget == {
        "requests_per_cell": 24, "deadline_s": 300, "physical_request_cap": 480,
        "count_preflight_aborts_retries_and_failures": True, "physical_prefix_charge": "once",
        "path_prefix_charge": "once_per_dependent_path", "primary_cost_scope": "continuations_only",
        "upper_bound_includes_retries": True, "retry_01_max_per_cell": 1,
        "retry_only": "transient_transport_error_within_batch_cap", "original_row_is_primary": True,
        "additionally_report": ["complete_pairs", "retry_replacement"], "quota_exhausted": "pause_no_retry",
        "never_impute_unknown_usage_as_zero": True,
    }, "budget protocol drift")
    expected_cap = sp["count"] * sp["max_requests_each"] + supp["cells"] * budget["requests_per_cell"]
    _require(expected_cap == budget["physical_request_cap"] == b045["physical_request_cap"] == 480,
             "physical request cap arithmetic mismatch")

    tel = supp.get("telemetry", {})
    _require({"taskId", "cellId", "arm", "prefixHash", "postUpdateSnapshotHash", "semanticUpdateHash",
              "frozenRevisionId"} <= set(tel.get("identity", [])), "telemetry identity fields")
    _require({"logicalRequestId", "attemptId", "monotonicMs", "originalDigest", "outboundDigest",
              "wireUpdateHash", "wireMatched"} <= set(tel.get("request", [])), "telemetry request fields")
    _require({"logicalRequestId", "assistantMessageId", "toolCallId", "beforeDigest", "afterDigest",
              "attributionStatus"} <= set(tel.get("write_link", [])), "telemetry write-link fields")
    _require(tel.get("ambiguous_write") == "unknown", "ambiguous write status")
    _require({"inputUncached", "output", "cacheRead", "cacheWrite", "isFirstRequest", "previousArm",
              "idleMs", "commonPrefixLength"} <= set(tel.get("caching", [])), "telemetry cache fields")
    _require({"firstExposure", "activeReread", "firstRelevantEdit", "firstAdoption", "lastRelevantAction",
              "postAdoptionBytes", "revertedToOld"} <= set(tel.get("behavior", [])), "telemetry behavior fields")
    _require(tel.get("diagnostics_change_treatment") is False, "diagnostics must not change treatment")

    gate = supp["gate"]
    pg = b045["gate"]
    _require(gate.get("primary_endpoint") == parent_defaults["primary_endpoint"], "primary endpoint drift")
    _require(gate.get("complete_task_pairs") == 8, "complete pairs gate")
    _require(gate.get("min_changed_pass") == pg["min_changed_pass"] == 5, "changed pass gate")
    _require(gate.get("min_changed_net_wins") == pg["min_changed_net_wins"] == 2, "changed net-win gate")
    _require(gate.get("max_pass_to_fail") == pg["max_pass_to_fail"] == 0, "reverse harm gate")
    _require(gate.get("stable_pass_each_arm") == pg["stable_pass_each_arm"] == 2, "stable pass gate")
    _require(gate.get("stable_false_rewrite_max") == pg["stable_false_rewrite_max"] == 0, "stable rewrite gate")
    _require(gate.get("continuation_strong_io_increase_max_pct") == pg["continuation_strong_io_increase_max_pct"] == 20,
             "cost gate")
    _require(gate.get("next") == pg["next"] == "cross_model_replication_proposal_only", "next scope")
    _require(gate.get("cost_formula") == "ratio_of_sums_M2_to_M0_all_eight_continuations", "cost formula")
    _require(gate.get("pilot_can_change_defaults") is False, "pilot cannot change defaults")
    _require(set(gate.get("immediate_stop", [])) >= {"hidden_leak", "permission_breach", "budget_reset",
                                                     "branch_contamination", "stable_false_rewrite"},
             "immediate stop list")
    _require(set(gate.get("blocks_go", [])) >= {"missing_real_prefix", "instrumentation_missing",
                                                "incomplete_key_pairs", "direction_disagreement",
                                                "unknown_or_zero_cost_baseline"}, "blocks-go list")
    _require(gate.get("quality_pass_cost_fail") == "manual_experimental_only", "cost-fail disposition")
    _require("045" not in parent_defaults.get("preserve_stops", []), "045 is not prematurely stopped")

    pf = supp["preflight"]
    _require(pf.get("offline_first") is True and pf.get("null_fields_block_online") is True, "preflight must be offline-first")
    required_checks = {"reconcile_044", "causal_write_link_test", "retry_idempotence", "projection_hash_test",
                       "acl_cleanup", "multi_record", "compaction", "stable_silence", "regression_suite",
                       "paired_preview"}
    _require(required_checks <= set(pf.get("offline_checks", [])), "offline checks incomplete")
    _require(set(pf.get("private_execution_freeze", {})) >= {"runtime_commit", "runner_commit", "fixture_hashes",
             "public_prompt_tool_and_adapter_digest", "evaluator_digest", "order_file_digest", "model_mapping_digest",
             "verified_resource_and_budget"}, "freeze fields missing")
    _require(set(pf.get("before_each_pair", {})) >= {"confirmed_prefix_digest", "post_update_snapshot_digest",
             "isolation_check"}, "before-each-pair fields missing")

    return {
        "schema": supp["schema"], "batch": "045", "locked_candidate": locked_candidate,
        "parent_manifest_sha256": file_sha256(PARENT_MANIFEST) if Path(PARENT_MANIFEST).exists() else None,
        "supplement_manifest_sha256": file_sha256(SUPPLEMENT_MANIFEST) if Path(SUPPLEMENT_MANIFEST).exists() else None,
        "tasks": TASKS_045, "changed_tasks": CHANGED_045, "stable_tasks": STABLE_045,
        "arms": ["M0", "M2"], "cells": 16, "physical_request_cap": 480,
        "model": supp["model"], "order_algorithm": supp["order_algorithm"],
        "structural_valid": True,
    }


def generate_task_orders(supp: dict[str, Any]) -> dict[str, list[str]]:
    _require(supp.get("seed") == 13045, "045 seed drift")
    _require(supp.get("arms") == ["M0", "M2"], "045 arms drift")
    rng = random.Random(supp["seed"])
    orders: dict[str, list[str]] = {}
    for task in supp["tasks"]:
        arms = list(supp["arms"])
        rng.shuffle(arms)
        orders[task["id"]] = arms
    return orders


def generate_045_schedule(parent: dict[str, Any], supp: dict[str, Any]) -> list[dict[str, Any]]:
    validate_supplement(parent, supp)
    rows: list[dict[str, Any]] = []
    for task_index, task in enumerate(supp["tasks"]):
        for position, arm in enumerate(task["order"]):
            rows.append({
                "cell_index": len(rows) + 1,
                "batch": "045",
                "task": task["id"],
                "stratum": task["stratum"],
                "fixture": task["fixture"],
                "arm": arm,
                "block_position": position,
                "model": supp["model"]["id"],
                "effort": supp["model"]["effort"],
                "placement": supp["projection"][arm]["placement"],
                "persistence": supp["projection"][arm]["persistence"],
                "prefix_id": f"045-{task['id']}-prefix",
                "pair_index": task_index + 1,
            })
    _require(len(rows) == 16, "schedule must contain 16 rows")
    return rows


def budget_preflight(parent: dict[str, Any], supp: dict[str, Any]) -> dict[str, Any]:
    validate_supplement(parent, supp)
    sp = supp["shared_prefix"]
    b = supp["budget"]
    prefix_max = sp["count"] * sp["max_requests_each"]
    continuation_max = supp["cells"] * b["requests_per_cell"]
    return {
        "prefix_count": sp["count"],
        "prefix_requests_max_each": sp["max_requests_each"],
        "prefix_requests_max_total": prefix_max,
        "continuation_cells": supp["cells"],
        "requests_per_cell": b["requests_per_cell"],
        "continuation_requests_max_total": continuation_max,
        "planned_worst_case_requests": prefix_max + continuation_max,
        "physical_request_cap": b["physical_request_cap"],
        "planned_request_width_ok": prefix_max + continuation_max == b["physical_request_cap"],
        "deadline_s": b["deadline_s"],
        "between_cell_cooldown_s": supp["between_cell_cooldown_s"],
        "root_concurrency": supp["root_concurrency"],
        "auto_fallback": supp["auto_fallback"],
        "retry_01_max_per_cell": b["retry_01_max_per_cell"],
        "retry_counts_against_cap": b["count_preflight_aborts_retries_and_failures"],
        "physical_prefix_charge": b["physical_prefix_charge"],
        "path_prefix_charge": b["path_prefix_charge"],
        "primary_cost_scope": b["primary_cost_scope"],
        "planned_budget_reset": False,
        "unknown_usage_imputed_zero": False,
        "quota_exhausted_action": b["quota_exhausted"],
    }


def pair_isolation_check(schedule: list[dict[str, Any]], supp: dict[str, Any]) -> dict[str, Any]:
    orders = generate_task_orders(supp)
    tasks = supp["tasks"]
    pairs = []
    valid = True
    for task in tasks:
        rows = [r for r in schedule if r["task"] == task["id"]]
        arm_order = [r["arm"] for r in rows]
        same_prefix = len({r["prefix_id"] for r in rows}) == 1
        one_each = sorted(arm_order) == ["M0", "M2"]
        order_ok = arm_order == task["order"] == orders[task["id"]]
        same_fixture = len({r["fixture"] for r in rows}) == 1
        treatment_ok = all(
            (r["arm"] == "M0" and r["placement"] == "none" and r["persistence"] == "none") or
            (r["arm"] == "M2" and r["placement"] == "append" and r["persistence"] == "every_request")
            for r in rows
        )
        ok = same_prefix and one_each and order_ok and same_fixture and treatment_ok
        valid &= ok
        pairs.append({
            "task": task["id"], "stratum": task["stratum"], "fixture": task["fixture"],
            "arm_order": arm_order, "same_prefix_id": same_prefix, "one_m0_one_m2": one_each,
            "order_matches_seed": order_ok, "same_fixture": same_fixture,
            "only_m2_projects": treatment_ok, "valid": ok,
        })
    return {
        "valid": valid,
        "pairs": pairs,
        "stable_tasks_m0_first": all(p["arm_order"] == ["M0", "M2"] for p in pairs if p["stratum"] == "stable"),
        "changed_m2_first_count": sum(1 for p in pairs if p["stratum"] == "changed" and p["arm_order"] == ["M2", "M0"]),
        "changed_m0_first_count": sum(1 for p in pairs if p["stratum"] == "changed" and p["arm_order"] == ["M0", "M2"]),
        "mutate_mother_once_then_clone": supp["shared_prefix"]["mutate_mother_snapshot_once_then_clone"],
        "isolate_workspace_session_and_sqlite": supp["shared_prefix"]["isolate_workspace_session_and_sqlite"],
        "prefix_physical_charge": supp["budget"]["physical_prefix_charge"],
        "path_prefix_charge": supp["budget"]["path_prefix_charge"],
    }


def preview_045(
    parent: dict[str, Any], supp: dict[str, Any],
    prefix_hashes: dict[str, str] | None = None,
    before_update_snapshot_hashes: dict[str, str] | None = None,
    post_update_snapshot_hashes: dict[str, str] | None = None,
    fixture_hashes: dict[str, str] | None = None,
) -> dict[str, Any]:
    validation = validate_supplement(parent, supp)
    schedule = generate_045_schedule(parent, supp)
    budget = budget_preflight(parent, supp)
    isolation = pair_isolation_check(schedule, supp)
    prefix_hashes = dict(prefix_hashes or {})
    before_update_snapshot_hashes = dict(before_update_snapshot_hashes or {})
    post_update_snapshot_hashes = dict(post_update_snapshot_hashes or {})
    fixture_hashes = dict(fixture_hashes or {})
    artifact_blockers: list[str] = []
    for task in TASKS_045:
        if not fixture_hashes.get(task):
            artifact_blockers.append(f"missing_fixture_hash:{task}")
        if not prefix_hashes.get(task):
            artifact_blockers.append(f"missing_real_prefix_hash:{task}")
        if not before_update_snapshot_hashes.get(task):
            artifact_blockers.append(f"missing_before_update_snapshot_hash:{task}")
        if not post_update_snapshot_hashes.get(task):
            artifact_blockers.append(f"missing_post_update_snapshot_hash:{task}")
    freeze = supp["preflight"]["private_execution_freeze"]
    freeze_blockers = [f"private_execution_freeze:{k}" for k, v in freeze.items() if v is None]
    before_pair = supp["preflight"]["before_each_pair"]
    before_pair_blockers = [f"before_each_pair:{k}" for k, v in before_pair.items() if v is None]
    blockers = artifact_blockers + freeze_blockers + before_pair_blockers
    if supp.get("execute") is not True:
        blockers.append("supplement_execute_false")
    if supp.get("not_authorized_online") is not False:
        blockers.append("supplement_not_authorized_online")
    if not isolation["valid"]:
        blockers.append("pair_isolation_invalid")
    if not budget["planned_request_width_ok"]:
        blockers.append("budget_cap_mismatch")
    if budget["planned_budget_reset"]:
        blockers.append("budget_reset")
    return {
        "batch": "045",
        "offline_only": True,
        "online_authorized": (not blockers),
        "cross_validation": validation,
        "schedule": schedule,
        "task_orders": generate_task_orders(supp),
        "order_digest": canonical_sha256(schedule),
        "model_mapping_digest": canonical_sha256(supp["model"]),
        "budget_preflight": budget,
        "pair_isolation": isolation,
        "required_artifacts": {
            "fixture_hashes": fixture_hashes,
            "prefix_hashes": prefix_hashes,
            "before_update_snapshot_hashes": before_update_snapshot_hashes,
            "post_update_snapshot_hashes": post_update_snapshot_hashes,
        },
        "artifact_blockers": artifact_blockers,
        "freeze_blockers": freeze_blockers,
        "before_pair_blockers": before_pair_blockers,
        "blockers": blockers,
        "preflight_ready": not blockers,
        "note": "Schedule/isolation/budget are structurally valid offline. Real prefix/snapshot/fixture hashes and "
                "private execution freeze are still required before any online continuation; no provider calls are made here.",
    }


def _median_avg(values: list[float | int]) -> float:
    ordered = sorted(float(v) for v in values)
    n = len(ordered)
    _require(n > 0, "empty median input")
    if n % 2 == 1:
        return ordered[n // 2]
    return (ordered[n // 2 - 1] + ordered[n // 2]) / 2.0


def _median_upper_of_four(values: list[float | int]) -> float:
    ordered = sorted(float(v) for v in values)
    _require(len(ordered) == 4, "expected four values per arm")
    return ordered[2]


def _trace_cache_by_request(trace_dir: Path, rows: list[dict[str, Any]]) -> dict[str, Any] | None:
    cells_dir = trace_dir / "cells"
    if not cells_dir.is_dir():
        return None
    by_arm: dict[str, dict[str, dict[str, int]]] = {}
    missing = []
    for row in rows:
        cell_name = None
        # Match by cell_index prefix and task/arm because sanitized cell names carry these fields.
        candidates = sorted(cells_dir.glob(f"{row['cell_index']:02d}-{row['task']}-{row['arm']}"))
        if len(candidates) == 1:
            cell_name = candidates[0].name
        trace_path = cells_dir / cell_name / "trace-online.jsonl" if cell_name else None
        if not trace_path or not trace_path.is_file():
            missing.append(row["cell_index"])
            continue
        inferences = []
        for line in trace_path.read_text().splitlines():
            if not line.strip():
                continue
            try:
                ev = json.loads(line)
            except ValueError:
                continue
            if ev.get("type") == "root_inference" and ev.get("status") == "completed":
                inferences.append(ev)
        inferences.sort(key=lambda e: (e.get("startedAt", 0), e.get("spanId", "")))
        if not inferences:
            missing.append(row["cell_index"])
            continue
        arm = row["arm"]
        buckets = by_arm.setdefault(arm, {
            "first_request": {"requests": 0, "inputTokens": 0, "outputTokens": 0, "cacheReadTokens": 0, "cacheWriteTokens": 0, "strongIo": 0},
            "subsequent_requests": {"requests": 0, "inputTokens": 0, "outputTokens": 0, "cacheReadTokens": 0, "cacheWriteTokens": 0, "strongIo": 0},
        })
        for index, ev in enumerate(inferences):
            bucket = buckets["first_request" if index == 0 else "subsequent_requests"]
            usage = ev.get("usage") or {}
            inp = int(usage.get("inputTokens") or 0)
            out = int(usage.get("outputTokens") or 0)
            cr = int(usage.get("cacheReadTokens") or 0)
            cw = int(usage.get("cacheWriteTokens") or 0)
            bucket["requests"] += 1
            bucket["inputTokens"] += inp
            bucket["outputTokens"] += out
            bucket["cacheReadTokens"] += cr
            bucket["cacheWriteTokens"] += cw
            bucket["strongIo"] += inp + out + cw
    if missing or not by_arm:
        return {"available": False, "missing_cells": missing, "note": "Trace files absent/incomplete; request-scope cache remains unknown."}
    return {"available": True, "by_arm": by_arm, "request_scope": "first root_inference vs subsequent per cell; ordering diagnostic only"}


def reconcile_044(trace_dir: Path | None = None, summary_path: Path = SUMMARY_044) -> dict[str, Any]:
    data = json.loads(summary_path.read_text())
    rows = data["rows"]
    arms = ["M0", "M1", "M2", "M3", "M4"]
    medians = {}
    for arm in arms:
        walls = [r["wall_ms"] for r in rows if r["arm"] == arm]
        medians[arm] = {
            "n": len(walls),
            "sorted_wall_ms": sorted(walls),
            "median_two_middle_average_ms": _median_avg(walls),
            "old_report_third_of_four_ms": _median_upper_of_four(walls),
        }
    cache_by_arm = {}
    for arm in arms:
        arm_rows = [r for r in rows if r["arm"] == arm]
        cache_by_arm[arm] = {
            "cells": len(arm_rows),
            "root_requests": sum(r["root_requests"] for r in arm_rows),
            "input_tokens": sum(r["input_tokens"] for r in arm_rows),
            "output_tokens": sum(r["output_tokens"] for r in arm_rows),
            "cache_read_tokens": sum(r["cache_read"] for r in arm_rows),
            "cache_write_tokens": sum(r["cache_write"] for r in arm_rows),
            "strong_io": sum(r["strong_io"] for r in arm_rows),
            "total_io_including_cache_read": sum(r["strong_io"] + r["cache_read"] for r in arm_rows),
        }
    m2 = cache_by_arm["M2"]
    m4 = cache_by_arm["M4"]
    diff = {
        "strong_io_diff_M4_minus_M2": m4["strong_io"] - m2["strong_io"],
        "input_tokens_diff_M4_minus_M2": m4["input_tokens"] - m2["input_tokens"],
        "output_tokens_diff_M4_minus_M2": m4["output_tokens"] - m2["output_tokens"],
        "cache_write_diff_M4_minus_M2": m4["cache_write_tokens"] - m2["cache_write_tokens"],
        "cache_read_diff_M4_minus_M2": m4["cache_read_tokens"] - m2["cache_read_tokens"],
        "total_including_cache_diff_M4_minus_M2": (
            m4["total_io_including_cache_read"] - m2["total_io_including_cache_read"]
        ),
    }
    diff["noncached_input_share_of_strong_io_diff_pct"] = round(
        diff["input_tokens_diff_M4_minus_M2"] / diff["strong_io_diff_M4_minus_M2"] * 100, 2
    )
    diff["noncached_input_share_of_strong_io_diff_pct_1dp"] = round(
        diff["input_tokens_diff_M4_minus_M2"] / diff["strong_io_diff_M4_minus_M2"] * 100, 1
    )
    cache_attribution = {
        "M2": {"strong_io": m2["strong_io"], "cache_read": m2["cache_read_tokens"],
               "total_including_cache_read": m2["total_io_including_cache_read"]},
        "M4": {"strong_io": m4["strong_io"], "cache_read": m4["cache_read_tokens"],
               "total_including_cache_read": m4["total_io_including_cache_read"]},
        "difference": diff,
        "interpretation": "Non-cached input difference is 98.2% of the M4-M2 non-cached I+O difference, but cached read "
                          "totals also differ and request mixes/order differ. Do not attribute the difference to one cache mechanism.",
    }
    trace_cache = _trace_cache_by_request(trace_dir, rows) if trace_dir else None
    access_order = {}
    for task in ["retry", "export", "pagination", "order"]:
        task_rows = sorted([r for r in rows if r["task"] == task], key=lambda r: r["cell_index"])
        access_order[task] = {
            "dispatch_order": [r["arm"] for r in task_rows],
            "previous_arm_by_arm": {
                r["arm"]: (task_rows[i - 1]["arm"] if i > 0 else None) for i, r in enumerate(task_rows)
            },
            "block_positions": {r["arm"]: r["block_position"] for r in task_rows},
        }

    intervention = [r for r in rows if r["arm"] in ("M1", "M2", "M3", "M4")]
    hash_values = [r.get("shared_update_sha256") for r in intervention]
    update_consistency = {
        "intervention_rows": len(intervention),
        "present_hashes": sum(1 for v in hash_values if v),
        "distinct_hashes": len({v for v in hash_values if v}),
        "raw_update_bytes_in_public_archive": False,
        "revision_ids_in_public_archive": False,
        "hash_input_reconstructible_from_public_archive": False,
        "cross_cell_byte_equality": "unknown",
        "cross_cell_normalized_semantic_equality": "unknown",
        "note": "The 16 public hashes are distinct, but the public archive does not retain the raw update bytes or the "
                "per-cell random revision IDs. Do not claim the bytes or semantic content were identical/different across "
                "cells from these hashes alone. 045 revises once on a shared mother snapshot, then clones both arms and "
                "records semanticUpdateHash, frozenRevisionId and wireUpdateHash separately.",
    }

    first_write_rows = [r for r in rows if isinstance(r.get("first_write"), dict)]
    diffs = [r["first_write"]["ms"] - r["first_write"]["last_request_before_write"] for r in first_write_rows]
    last_is_final = [r["first_write"]["last_request_index_before_write"] == r["root_requests"] - 1 for r in first_write_rows]
    timing = {
        "rows": len(first_write_rows),
        "last_request_index_equals_final_request_count": sum(1 for x in last_is_final if x),
        "time_diff_ms_min": min(diffs) if diffs else None,
        "time_diff_ms_max": max(diffs) if diffs else None,
        "classification": "polling_observation_time_not_causal_producing_request",
        "causal_write_link_available_in_archive": False,
        "causal_link_fields_present": False,
        "note": "All 20 rows show the polled write timestamp 0-47ms after the last request index. The archived guard events "
                "lack toolCallId->request correlation and the public archive omits raw tool events; the field is preserved "
                "as polling observation time, not treated as the request that produced the write. 045 uses StudyCausalWriteLinker.",
    }

    return {
        "schema": "adaptive-pi-v1.3-045-044-errata-1",
        "source_summary": "experiments/data/v1.3/044/summary.json",
        "source_summary_sha256": file_sha256(summary_path),
        "original_archive_modified": False,
        "candidate_locked": data["decision"]["locked_candidate"],
        "median_wall_ms": {
            "formula": "average of two middle values for four cells per arm",
            "by_arm": {arm: medians[arm]["median_two_middle_average_ms"] for arm in arms},
            "old_report_third_of_four": {arm: medians[arm]["old_report_third_of_four_ms"] for arm in arms},
            "detail": medians,
        },
        "cache": {
            "by_arm": cache_by_arm,
            "M2_vs_M4": cache_attribution,
            "access_order": access_order,
            "request_scope_cache": trace_cache,
        },
        "update_consistency": update_consistency,
        "write_timing": timing,
        "total_requests_formal_cells": sum(r["root_requests"] for r in rows),
        "physical_requests_including_aborted_attempt": data["totals"]["physical_including_aborted_attempt"]["root_requests"],
        "notes": [
            "Median wall times are recomputed as the average of the two middle values; old report used the third sorted value.",
            "Cache M2 total I+O including cache read is 31,524 and M4 is 32,887; non-cached I+O difference is 5,839 with input difference 5,736 (98.2%).",
            "Unreconstructible old-archive details are marked unknown rather than inferred.",
        ],
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("validate")
    pp = sub.add_parser("preview-045")
    for name in ("prefix-hashes", "before-snapshot-hashes", "post-snapshot-hashes", "fixture-hashes"):
        pp.add_argument(f"--{name}", type=Path)
    pp.add_argument("--out", type=Path)
    pr = sub.add_parser("reconcile-044")
    pr.add_argument("--trace-dir", type=Path)
    pr.add_argument("--summary", type=Path, default=SUMMARY_044)
    pr.add_argument("--out", type=Path)
    args = parser.parse_args(argv)
    if args.command == "validate":
        parent = load_parent(); supp = load_supplement()
        out = validate_supplement(parent, supp)
        print(json.dumps(out, indent=2, ensure_ascii=False))
    elif args.command == "preview-045":
        parent = load_parent(); supp = load_supplement()
        def read_map(p): return json.loads(p.read_text()) if p else None
        out = preview_045(parent, supp,
                          prefix_hashes=read_map(args.prefix_hashes),
                          before_update_snapshot_hashes=read_map(args.before_snapshot_hashes),
                          post_update_snapshot_hashes=read_map(args.post_snapshot_hashes),
                          fixture_hashes=read_map(args.fixture_hashes))
        text = json.dumps(out, indent=2, ensure_ascii=False) + "\n"
        if args.out:
            args.out.parent.mkdir(parents=True, exist_ok=True); args.out.write_text(text)
        print(text, end="")
    elif args.command == "reconcile-044":
        out = reconcile_044(args.trace_dir, args.summary)
        text = json.dumps(out, indent=2, ensure_ascii=False) + "\n"
        if args.out:
            args.out.parent.mkdir(parents=True, exist_ok=True); args.out.write_text(text)
        print(text, end="")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
