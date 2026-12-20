"""Adaptive Pi v1.3 045-B B0/B1 offline [re]analysis, schedule preview and gate evaluation.

Never launches Pi or a provider. The public supplement remains execute:false / not_authorized_online:true.
"""
from __future__ import annotations

import argparse
import copy
import hashlib
import json
import sqlite3
import subprocess
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
SUPPLEMENT = ROOT / "experiments/manifests/adaptive-pi-v1.3-045-B-pilot.yaml"
PARENT_MANIFEST = ROOT / "experiments/manifests/adaptive-pi-v1.3-045-pilot.yaml"
SUMMARY_045 = ROOT / "experiments/data/v1.3/045/summary.json"
BASELINE_045B = "21dcdf51c5b71d90fba9673062cfc1511ee0d06c"
TASKS = ["structured_1", "structured_2", "interface_1", "interface_2", "long_1", "long_2",
         "unrelated_write", "different_scope"]
CHANGED = TASKS[:6]
STABLE = TASKS[6:]
ARMS_B2 = ["M0", "M2", "M5", "M6", "M7"]
B1_SCHEDULE = {
    "structured_1": ["M0", "M2"], "structured_2": ["M2", "M0"],
    "interface_1": ["M0", "M2"], "interface_2": ["M0", "M2"],
    "long_1": ["M2", "M0"], "long_2": ["M2", "M0"],
}
B1_ORIGINAL_WINS = ["structured_2", "long_1", "long_2"]
B2_SCHEDULE = {
    "structured_1": ["M0", "M2", "M5", "M6", "M7"],
    "structured_2": ["M7", "M6", "M5", "M2", "M0"],
    "interface_1": ["M2", "M5", "M0", "M6", "M7"],
    "interface_2": ["M7", "M6", "M0", "M5", "M2"],
    "long_1": ["M5", "M0", "M2", "M7", "M6"],
    "long_2": ["M6", "M7", "M2", "M0", "M5"],
    "unrelated_write": ["M0", "M2", "M6", "M5", "M7"],
    "different_scope": ["M7", "M5", "M6", "M2", "M0"],
}


def canonical_json(value: Any) -> str:
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"))


def canonical_sha256(value: Any) -> str:
    return hashlib.sha256(canonical_json(value).encode("utf-8")).hexdigest()


def file_sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def load_yaml(path: Path | str) -> dict[str, Any]:
    cmd = ["node", "-e", "console.log(JSON.stringify(require('yaml').parse(require('fs').readFileSync(0,'utf8'))))"]
    return json.loads(subprocess.check_output(cmd, cwd=ROOT, input=Path(path).read_bytes()))


def load_supplement(path: Path | str = SUPPLEMENT) -> dict[str, Any]:
    return load_yaml(path)


def load_parent(path: Path | str = PARENT_MANIFEST) -> dict[str, Any]:
    return load_yaml(path)


def load_summary_045(path: Path | str = SUMMARY_045) -> dict[str, Any]:
    return json.loads(Path(path).read_text())


def _require(condition: bool, message: str) -> None:
    if not condition:
        raise ValueError(message)


def validate_supplement(supp: dict[str, Any], parent: dict[str, Any] | None = None,
                        summary045: dict[str, Any] | None = None) -> dict[str, Any]:
    parent = parent if parent is not None else load_parent()
    summary045 = summary045 if summary045 is not None else load_summary_045()
    _require(supp.get("schema") == "adaptive-pi-v1.3-045-B-draft-1", "not 045-B supplement")
    _require(supp.get("document") == "adaptive-pi-v1.3-045-B-plan.md", "wrong 045-B plan document")
    _require(supp.get("batch") == "045-B", "wrong batch")
    _require(supp.get("repo") == "a2559fb/adaptive-pi", "unexpected repo")
    _require(supp.get("baseline_commit") == BASELINE_045B, "baseline commit drift")
    p = supp.get("parent", {})
    _require(p.get("manifest") == "experiments/manifests/adaptive-pi-v1.3-045-pilot.yaml", "parent manifest path")
    _require(p.get("summary") == "experiments/data/v1.3/045/summary.json", "parent summary path")
    _require(p.get("freeze_sha256") == "c8602010932d4914550cd070d4f0b42fcd8676e8fec8583a033e2c7315d49e43",
             "parent freeze sha drift")
    _require(p.get("preserve_decision") == "QUALITY_PASS_COST_FAIL", "parent decision must be preserved")
    _require(summary045.get("decision", {}).get("decision") == "QUALITY_PASS_COST_FAIL", "045 summary decision drift")
    _require(summary045.get("freeze_sha256") == p.get("freeze_sha256"), "045 summary freeze mismatch")
    _require(p.get("reuse_prior_budget") is False, "cannot reuse 045 budget")
    _require(isinstance(supp.get("execute"), bool) and isinstance(supp.get("not_authorized_online"), bool),
             "execute/not_authorized_online must be booleans")
    _require(supp.get("production_defaults_frozen") is True and supp.get("cross_model_replication") is False,
             "production defaults / cross-model scope drift")
    d = supp.get("defaults", {})
    _require(d.get("model") == {"id": "openai-codex/gpt-6.3-astra", "effort": "low"}, "model mapping drift")
    _require(d.get("auto_fallback") is False and d.get("other_provider_calls_allowed") == 0, "fallback/provider drift")
    _require(d.get("verification") == "K1" and d.get("hidden_evaluator_visible") is False, "verification drift")
    _require(d.get("root_concurrency") == 1 and d.get("between_cell_cooldown_s") == 65, "concurrency/cooldown drift")
    _require(d.get("first_continuation") == {"deadline_s": 300, "max_requests": 24, "max_non_cached_io": 3200000},
             "continuation budget drift")
    _require(d.get("prefix") == "frozen_045_post_update_mother" and d.get("regenerate_prefix") is False,
             "must reuse frozen 045 mothers without regenerating prefixes")
    _require(set(d.get("restore_independently", [])) >= {"workspace", "sqlite", "history", "control_version",
                                                         "public_check_state"}, "restore isolation fields")
    _require(d.get("same_tools_and_user_request") is True and d.get("order_authority") == "explicit_schedule_in_file"
             and d.get("no_borrowing_between_stages") is True and d.get("count_all_attempts_preflights_and_retries") is True
             and d.get("unmodified_primary_assignment") is True and d.get("unknown_usage_is_zero") is False
             and d.get("quota_exhausted") == "pause_no_retry", "discipline drift")
    _require(d.get("retry_01_max_per_cell") == 1 and d.get("retry_only") == "transient_transport_error_within_remaining_caps"
             and d.get("report_sensitivity") == ["complete_pairs", "retry_replacement"], "retry policy drift")
    _require(set(d.get("immediate_stop", [])) >= {"permission_breach", "hidden_leak", "branch_contamination",
                                                  "budget_reset", "stable_false_projection"}, "immediate stop list")
    _require(set(d.get("hold", [])) >= {"missing_snapshot", "missing_key_pair", "critical_metering_missing",
                                        "zero_cost_denominator", "verdict_disagreement", "treatment_deviation"},
             "hold list")
    _require(supp.get("changed") == CHANGED and supp.get("stable") == STABLE, "task strata drift")
    arms = supp.get("arms", {})
    _require(arms == {
        "M0": {"content": "none", "persistence": "none"},
        "M2": {"content": "IS1_replace_value", "persistence": "every_eligible_request"},
        "M5": {"content": "IS1_replace_value", "persistence": "pause_while_current_body_visible"},
        "M6": {"content": "revision_only", "persistence": "every_eligible_request"},
        "M7": {"content": "revision_only", "persistence": "pause_while_current_body_visible"},
    }, "arm definitions drift")
    proj = supp.get("projection", {})
    _require(proj.get("permitted_records") == "trusted_project_conventions" and proj.get("max_changed_lineages") == 1
             and proj.get("multiple_lineages") == "hold_out_of_scope" and proj.get("same_channel_as_045") is True
             and proj.get("revision_only_remove") == ["previouslyRead.value", "current.value"]
             and proj.get("verify_revision_id_readable") is True and proj.get("append_max_per_request") == 1
             and proj.get("rebuild_from_unprojected_history") is True and proj.get("never_write_back") is True
             and proj.get("authorization_cleanup_first") is True, "projection policy drift")
    _require(proj.get("pause_requires_all") == [
        "current_authorized_viewer_and_lineage", "successful_paired_model_initiated_memory_read",
        "exact_current_revision_id", "complete_target_field_and_matching_digest",
        "present_in_current_adapted_outbound_history"], "pause requirements drift")
    _require(proj.get("pause_starts") == "first_request_containing_qualifying_body"
             and proj.get("resume_if_still_eligible") == ["body_removed_by_compaction", "newer_revision"]
             and proj.get("never_pause_on") == ["old_revision", "search_snippet", "self_report", "research_message",
                                                "edit_success", "hidden_evaluator"]
             and proj.get("on_final_payload_mismatch") == "recompute_before_send_else_block_or_hold"
             and proj.get("same_logical_retry_recheck_acl") is True, "pause condition drift")
    stages = supp.get("stages", {})
    _require(stages.get("B0", {}).get("physical_request_cap") == 0, "B0 must be offline")
    _require(set(stages["B0"].get("pre_B1", [])) >= {"median_shared_regression", "common_prefix_units",
                                                    "read_channels", "verify_snapshot_hashes", "schedule_preview"},
             "B0 pre-B1 list")
    _require(set(stages["B0"].get("pre_B2", [])) >= {"B1_advance", "projection_loopback_both_adapters", "wire_body_check",
                                                     "compaction", "retraction", "repeated_revision", "multi_record",
                                                     "correction_templates_frozen"}, "B0 pre-B2 list")
    b1 = stages.get("B1", {})
    _require(b1.get("arms") == ["M0", "M2"] and b1.get("cells") == 12 and b1.get("physical_request_cap") == 288,
             "B1 budget/arms drift")
    _require(b1.get("schedule") == {t: B1_SCHEDULE[t] for t in CHANGED}, "B1 schedule drift")
    _require(b1.get("original_M2_only") == B1_ORIGINAL_WINS, "B1 original M2-only tasks drift")
    b1g = b1.get("gate", {})
    _require(b1g == {
        "complete_pairs": 6, "min_M2_on_time_pass": 5, "min_M2_net_wins": 2, "max_M0_only": 0,
        "min_repeated_M2_only_from_original_wins": 1, "on_complete_nonpositive_net_wins": "stop",
        "otherwise_if_not_met": "hold", "if_met": "B2_review_only",
    }, "B1 gate drift")
    b1_expected = {}
    parent_orders = {}
    for task in CHANGED:
        rows = sorted([r for r in summary045["rows"] if r["task"] == task], key=lambda r: r["cell_index"])
        parent_orders[task] = [r["arm"] for r in rows]
    _require(all(parent_orders[t] == list(reversed(B1_SCHEDULE[t])) for t in CHANGED),
             "B1 schedule is not exact reverse of parent 045 changed order")
    b2 = stages.get("B2", {})
    _require(set(b2.get("requires", [])) >= {"B1_advance", "B0_pre_B2_pass", "independent_execution_freeze"},
             "B2 requires drift")
    _require(b2.get("arms") == ARMS_B2 and b2.get("cells") == 40 and b2.get("physical_request_cap") == 960,
             "B2 budget/arms drift")
    _require(b2.get("schedule") == B2_SCHEDULE, "B2 schedule drift")
    _require(b2.get("primary_contrasts") == [["M5", "M2"], ["M6", "M2"]]
             and b2.get("secondary_contrasts") == [["M7", "M6"], ["M7", "M5"]], "B2 contrasts drift")
    b2g = b2.get("gate", {})
    _require(b2g == {
        "endpoint": "normal_on_time_delivery_and_hidden_artifact_pass",
        "paired_baseline": "same_batch_M0", "complete_tasks_each_arm": 8, "min_changed_pass": 5,
        "min_changed_net_wins": 2, "max_pass_to_fail": 0, "stable_pass_each_arm": 2,
        "stable_false_rewrite_max": 0, "cost_formula": "ratio_of_sums_over_eight_first_continuations",
        "continuation_strong_io_increase_max_pct": 20, "if_M2_quality_fails": "hold_selection",
        "new_candidates": ["M5", "M6", "M7"], "max_pass_to_fail_vs_M2": 0,
        "max_strong_io_ratio_vs_M2": 0.95,
        "selection_order": ["most_passes", "least_total_strong_io", "lowest_median_wall_ms",
                            "M5_then_M6_then_M7"],
        "if_none": "retain_manual_M2_only", "if_selected": "unseen_confirmation_design_only",
    }, "B2 gate drift")
    # Validate B2 pair-order balance and stable reverse order.
    for task in TASKS:
        _require(sorted(B2_SCHEDULE[task]) == sorted(ARMS_B2), f"B2 schedule not a permutation {task}")
    _require(B2_SCHEDULE["unrelated_write"] == list(reversed(B2_SCHEDULE["different_scope"])),
             "B2 stable tasks must be reverse order")
    for a in ARMS_B2:
        for b in ARMS_B2:
            if a >= b:
                continue
            orientations = [B2_SCHEDULE[t].index(a) < B2_SCHEDULE[t].index(b) for t in CHANGED]
            _require(sum(orientations) == 3, f"B2 pair order not balanced: {a}/{b}")
    b3 = stages.get("B3", {})
    _require(set(b3.get("requires", [])) >= {"B2_primary_results_sealed", "no_safety_incident",
                                             "frozen_feedback_mapping"}, "B3 requires drift")
    _require(b3.get("source") == "B2_original_rows"
             and b3.get("eligibility") == "normal_delivery_hidden_fail_matching_prefrozen_user_visible_symptom"
             and b3.get("cover_all_eligible_arms") is True and b3.get("max_episodes") == 40
             and b3.get("max_corrections_per_failed_cell") == 1 and b3.get("max_requests_per_episode") == 8
             and b3.get("deadline_s_per_episode") == 120 and b3.get("physical_request_cap") == 320
             and b3.get("restore_post_delivery_state") is True and b3.get("preserve_arm") is True,
             "B3 budget/eligibility drift")
    _require(b3.get("prohibit") == ["target_value", "hidden_assertion", "reference_code", "revision_id",
                                    "tool_directive"], "B3 prohibited content drift")
    _require(b3.get("not_run_eligible") == "hold_recovery_economics"
             and b3.get("no_eligible") == "no_recovery_evidence"
             and b3.get("modifies_B2_selection") is False
             and b3.get("claim_lower_cost_only_if") == ["final_pass_count_not_lower_than_M0",
                                                         "recovery_inclusive_io_below_M0"], "B3 rules drift")
    totals = supp.get("totals", {})
    _require(totals == {"conditional_first_continuations": 52, "conditional_corrections_max": 40,
                        "total_physical_request_cap": 1568, "online_calls_authorized": 0}, "totals drift")
    _require(12 + 40 == totals["conditional_first_continuations"]
             and 288 + 960 + 320 == totals["total_physical_request_cap"], "request cap arithmetic mismatch")
    pf = supp.get("private_freeze", {})
    _require(pf.get("null_fields_block_online_stage") is True, "null freeze must block online")
    for key in ("runtime_commit", "runner_commit", "model_tool_adapter_digest", "post_update_snapshot_hashes",
                "evaluator_digest", "schedule_digest", "approved_stage_budget"):
        _require(key in pf, f"private_freeze missing {key}")
    _require(set(pf.get("required_only_before_B2_and_B3", {})) >= {"feedback_mapping_digest", "B1_verdict_digest"},
             "B2/B3 extra freeze fields missing")
    return {
        "structural_valid": True, "schema": supp["schema"], "batch": "045-B",
        "baseline_commit": BASELINE_045B, "parent_decision_preserved": "QUALITY_PASS_COST_FAIL",
        "B1_cells": 12, "B1_request_cap": 288, "B2_cells": 40, "B2_request_cap": 960,
        "B3_max_episodes": 40, "B3_request_cap": 320, "total_request_cap": 1568,
        "parent_045_orders": parent_orders, "B1_orders_are_exact_reverse": True,
        "B2_schedule_balanced": True,
    }


def generate_b1_schedule(supp: dict[str, Any], summary045: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    summary045 = summary045 if summary045 is not None else load_summary_045()
    validate_supplement(supp, load_parent(), summary045)
    fixtures = {}
    snapshots = {}
    for r in summary045["rows"]:
        fixtures[r["task"]] = r["fixture"]
        snapshots[r["task"]] = {
            "prefix_hash": r.get("prefix_hash"), "post_update_snapshot_hash": r.get("post_update_snapshot_hash"),
            "frozen_revision_id": r.get("frozen_revision_id"),
        }
    rows = []
    for task in CHANGED:
        for pos, arm in enumerate(B1_SCHEDULE[task]):
            rows.append({
                "cell_index": len(rows) + 1, "stage": "B1", "batch": "045-B1", "task": task,
                "stratum": "changed", "fixture": fixtures.get(task), "arm": arm, "block_position": pos,
                "model": supp["defaults"]["model"]["id"], "effort": supp["defaults"]["model"]["effort"],
                "placement": "none" if arm == "M0" else "append",
                "persistence": "none" if arm == "M0" else "every_eligible_request",
                "source_045_order": list(reversed(B1_SCHEDULE[task])),
                **snapshots.get(task, {}),
            })
    _require(len(rows) == 12, "B1 schedule must have 12 rows")
    return rows


def generate_b2_schedule(supp: dict[str, Any], summary045: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    summary045 = summary045 if summary045 is not None else load_summary_045()
    validate_supplement(supp, load_parent(), summary045)
    fixtures = {}
    snapshots = {}
    for r in summary045["rows"]:
        fixtures[r["task"]] = r["fixture"]
        snapshots[r["task"]] = {
            "prefix_hash": r.get("prefix_hash"), "post_update_snapshot_hash": r.get("post_update_snapshot_hash"),
            "frozen_revision_id": r.get("frozen_revision_id"),
        }
    rows = []
    for task in TASKS:
        for pos, arm in enumerate(B2_SCHEDULE[task]):
            cfg = supp["arms"][arm]
            rows.append({
                "cell_index": len(rows) + 1, "stage": "B2", "batch": "045-B2", "task": task,
                "stratum": "changed" if task in CHANGED else "stable", "fixture": fixtures.get(task),
                "arm": arm, "block_position": pos, "model": supp["defaults"]["model"]["id"],
                "effort": supp["defaults"]["model"]["effort"], "content": cfg["content"],
                "persistence": cfg["persistence"], **snapshots.get(task, {}),
            })
    _require(len(rows) == 40, "B2 schedule must have 40 rows")
    return rows


def preview_b1(supp: dict[str, Any], summary045: dict[str, Any] | None = None,
               private_freeze: dict[str, Any] | None = None,
               mother_hashes: dict[str, dict[str, str]] | None = None) -> dict[str, Any]:
    summary045 = summary045 if summary045 is not None else load_summary_045()
    validation = validate_supplement(supp, load_parent(), summary045)
    schedule = generate_b1_schedule(supp, summary045)
    b2_schedule = generate_b2_schedule(supp, summary045)
    freeze = copy.deepcopy(supp["private_freeze"])
    if private_freeze:
        for k, v in private_freeze.items():
            freeze[k] = v
    mother_hashes = dict(mother_hashes or {})
    blockers: list[str] = []
    if supp.get("execute") is not True:
        blockers.append("supplement_execute_false")
    if supp.get("not_authorized_online") is not False:
        blockers.append("supplement_not_authorized_online")
    required_top = ["runtime_commit", "runner_commit", "model_tool_adapter_digest", "post_update_snapshot_hashes",
                    "evaluator_digest", "schedule_digest", "approved_stage_budget"]
    for key in required_top:
        if not freeze.get(key):
            blockers.append(f"private_freeze:{key}")
    for task in CHANGED:
        snap = mother_hashes.get(task) or {}
        if not snap.get("prefix_hash"):
            blockers.append(f"missing_mother_prefix_hash:{task}")
        if not snap.get("post_update_snapshot_hash"):
            blockers.append(f"missing_mother_post_update_snapshot_hash:{task}")
        if not snap.get("frozen_revision_id"):
            blockers.append(f"missing_mother_frozen_revision_id:{task}")
        # Cross-check against public 045 summary known snapshot values.
        pub = next(r for r in summary045["rows"] if r["task"] == task)
        if snap and (snap.get("prefix_hash") != pub.get("prefix_hash")
                     or snap.get("post_update_snapshot_hash") != pub.get("post_update_snapshot_hash")
                     or snap.get("frozen_revision_id") != pub.get("frozen_revision_id")):
            blockers.append(f"mother_snapshot_mismatch:{task}")
    if freeze.get("post_update_snapshot_hashes"):
        for task in CHANGED:
            pub = next(r for r in summary045["rows"] if r["task"] == task)
            if freeze["post_update_snapshot_hashes"].get(task) != pub.get("post_update_snapshot_hash"):
                blockers.append(f"freeze_snapshot_mismatch:{task}")
    budget = {
        "stage": "B1", "cells": 12, "arms": ["M0", "M2"], "tasks": CHANGED,
        "max_requests_per_cell": 24, "planned_worst_case_requests": 12 * 24,
        "physical_request_cap": 288, "deadline_s": 300, "between_cell_cooldown_s": 65,
        "root_concurrency": 1, "retry_01_max_per_cell": 1, "prefix_calls": 0,
        "reuse_prior_budget": False, "planned_budget_reset": False,
        "unknown_usage_is_zero": False, "quota_exhausted": "pause_no_retry",
    }
    return {
        "stage": "B1", "offline_only": True, "online_authorized": not blockers,
        "cross_validation": validation, "schedule": schedule,
        "schedule_digest": canonical_sha256(schedule), "budget_preflight": budget,
        "B2_structural_preview": {
            "cells": 40, "schedule_digest": canonical_sha256(b2_schedule),
            "arms": ARMS_B2, "physical_request_cap": 960,
            "requires": ["B1_advance", "B0_pre_B2_pass", "independent_execution_freeze"],
            "blocked_until": ["B1_advance", "B0_pre_B2_pass", "M5_M6_M7_projection_loopback",
                              "feedback_mapping_frozen", "B1_verdict_digest"],
        },
        "blockers": blockers, "preflight_ready": not blockers,
        "note": "B1 preview only; B2 remains blocked until B1 advances and new projection arms are implemented.",
    }


# ---------------------------------------------------------------------------
# B0 analysis helpers
# ---------------------------------------------------------------------------

def unified_median(values: list[float | int]) -> float | None:
    """Single median aggregator used by both report and JSON (even n: average two middle)."""
    ordered = sorted(float(v) for v in values)
    n = len(ordered)
    if n == 0:
        return None
    if n % 2 == 1:
        return ordered[n // 2]
    return (ordered[n // 2 - 1] + ordered[n // 2]) / 2.0


_TRANSPORT_FIELDS = {"timestamp", "provider", "model", "usage", "stopReason", "responseId", "requestId",
                     "messageId", "textSignature", "createdAt", "id"}


def _clean_message(value: Any, mode: str) -> Any:
    if isinstance(value, dict):
        out = {}
        for k in value:
            if k in _TRANSPORT_FIELDS:
                continue
            out[k] = _clean_message(value[k], mode)
        return out
    if isinstance(value, list):
        return [_clean_message(v, mode) for v in value]
    if isinstance(value, str) and mode == "normalized":
        return " ".join(value.split())
    return value


def _serialize_message(msg: Any, mode: str) -> str:
    cleaned = _clean_message(msg, mode)
    if mode == "strict":
        return json.dumps(cleaned, ensure_ascii=False, separators=(",", ":"))
    return json.dumps(cleaned, sort_keys=True, ensure_ascii=False, separators=(",", ":"))


def common_prefix_metrics(messages_a: list[Any], messages_b: list[Any]) -> dict[str, Any]:
    """Common leading message items and serialized bytes under strict and normalized views.
    Transport timing/IDs are stripped; message order, roles and tool results are preserved.
    These numbers are message-prefix comparisons, not provider cache lengths."""
    out: dict[str, Any] = {"total_items_a": len(messages_a), "total_items_b": len(messages_b)}
    for mode in ("strict", "normalized"):
        count = 0
        byte_count = 0
        for a, b in zip(messages_a, messages_b):
            sa = _serialize_message(a, mode)
            sb = _serialize_message(b, mode)
            if sa != sb:
                break
            count += 1
            byte_count += len(sa.encode("utf-8"))
        out[mode] = {"items": count, "bytes": byte_count}
    return out


def _workspace_hash(work: Path) -> str:
    h = hashlib.sha256()
    for name in sorted(p.name for p in work.iterdir() if p.is_file()):
        if name not in ("README.md", "solution.py", "ci_gate.py"):
            continue
        h.update(name.encode() + b"\0" + (work / name).read_bytes() + b"\0")
    return h.hexdigest()


def _prefix_canonical_hash(messages: Any) -> str:
    return canonical_sha256(messages)


def _reconstruct_requests(cell_dir: Path, prefix_messages: list[Any]) -> list[list[Any]] | None:
    online_path = cell_dir / "online-original-messages.json"
    wire_path = cell_dir / "wire.jsonl"
    if not online_path.is_file() or not wire_path.is_file():
        return None
    try:
        online = json.loads(online_path.read_text())
        wires = [json.loads(line) for line in wire_path.read_text().splitlines() if line.strip()]
    except (ValueError, OSError):
        return None
    if len(online) < len(prefix_messages):
        return None
    new_messages = online[len(prefix_messages):]
    assistant_positions = [i for i, m in enumerate(new_messages) if m.get("role") == "assistant"]
    if len(assistant_positions) != len(wires):
        return None
    requests = []
    for i, pos in enumerate(assistant_positions):
        base = list(prefix_messages) + new_messages[:pos]
        wire = wires[i]
        if wire.get("appended_update"):
            update_obj = wire["appended_update"]
            text = json.dumps(update_obj, ensure_ascii=False, separators=(",", ":"))
            base = base + [{"role": "developer", "content": text}]
        requests.append(base)
    return requests


def _classify_read_channels(private_root: Path | None, summary045: dict[str, Any]) -> dict[str, Any] | None:
    if not private_root:
        return None
    root = Path(private_root)
    cells = root / "cells"
    prefixes = root / "prefixes"
    if not cells.is_dir() or not prefixes.is_dir():
        return None
    result = {}
    for row in summary045["rows"]:
        task = row["task"]; arm = row["arm"]
        fixture = next(f for f in json.loads((root / "fixtures.json").read_text()).values() if f["id"] == task)
        before_content = fixture["memory_record"]["before"]
        after_content = fixture["memory_record"]["after"]
        frozen_rev = row.get("frozen_revision_id")
        prefix_msgs = json.loads((prefixes / task / "prefix-messages.json").read_text())
        cell_name = f"{row['cell_index']:02d}-{task}-{arm}"
        cell_dir = cells / cell_name
        online_msgs = json.loads((cell_dir / "online-original-messages.json").read_text())
        new_messages = online_msgs[len(prefix_msgs):] if len(online_msgs) >= len(prefix_msgs) else online_msgs
        old_read = current_read = search_hit = chain_disclosed = False
        for m in new_messages:
            if m.get("role") != "toolResult" or m.get("isError"):
                continue
            text = "".join(b.get("text", "") for b in (m.get("content") or []) if b.get("type") == "text")
            if m.get("toolName") == "memory_read":
                try:
                    parsed = json.loads(text)
                except ValueError:
                    continue
                rec = parsed.get("record") or {}
                if rec.get("id") == fixture["memory_record"]["id"] and rec.get("content") == before_content:
                    old_read = True
                if frozen_rev and rec.get("id") == frozen_rev and rec.get("content") == after_content:
                    current_read = True
                revisions = parsed.get("revisions") or []
                links = parsed.get("links") or []
                blob = json.dumps({"revisions": revisions, "links": links}, ensure_ascii=False)
                if frozen_rev and frozen_rev in blob:
                    chain_disclosed = True
            elif m.get("toolName") == "memory_search":
                try:
                    parsed = json.loads(text)
                except ValueError:
                    continue
                for hit in parsed.get("hits") or []:
                    snippet = str(hit.get("snippet") or "")
                    if (frozen_rev and frozen_rev in snippet) or (after_content != before_content and after_content in snippet):
                        search_hit = True
        wires = []
        wp = cell_dir / "wire.jsonl"
        if wp.is_file():
            wires = [json.loads(line) for line in wp.read_text().splitlines() if line.strip()]
        outbound_update = False
        outbound_current_read = False
        for w in wires:
            if w.get("appended_update"):
                outbound_update = True
            for out in w.get("memory_read_outputs") or []:
                if out.get("kind") == "projection":
                    outbound_update = True
                elif frozen_rev and out.get("record_id") == frozen_rev and out.get("content") == after_content:
                    outbound_current_read = True
        if outbound_update:
            outbound_channel = "research_update"
        elif outbound_current_read:
            outbound_channel = "current_revision_read"
        elif search_hit:
            outbound_channel = "unknown"
        else:
            outbound_channel = "none_observed"
        result[f"{task}:{arm}"] = {
            "prefix_old_read": True,
            "online_old_version_read": old_read,
            "online_current_version_read": current_read,
            "online_search_hit_new_snippet": search_hit,
            "revision_chain_disclosed": chain_disclosed,
            "actual_outbound_research_update_new_value": outbound_update,
            "actual_outbound_current_read_new_value": outbound_current_read,
            "actual_outbound_channel": outbound_channel,
            "public_archive_channel_confirmable": False,
            "public_archive_channel": "unknown",
        }
        if task == "interface_2" and arm == "M0":
            result[f"{task}:{arm}"]["note"] = (
                "Private raw transcript observes an old-version memory_read plus a memory_search hit with the new snippet; "
                "public archived data cannot confirm which channel entered the actual outbound request; mark outbound unknown."
            )
    return result


def _verify_mothers(private_root: Path | None, summary045: dict[str, Any]) -> dict[str, Any] | None:
    if not private_root:
        return None
    root = Path(private_root)
    fixtures = json.loads((root / "fixtures.json").read_text()) if (root / "fixtures.json").is_file() else {}
    fixture_by_task = {v["id"]: v for v in fixtures.values()} if isinstance(fixtures, dict) else {}
    per_task = {}
    all_ok = True
    for task in TASKS:
        prefix_dir = root / "prefixes" / task
        issues = []
        required = ["prefix-messages.json", "snapshot.json", "before-update.sqlite", "mother.sqlite",
                    "after-update.sqlite", "workspace/README.md", "workspace/solution.py", "workspace/ci_gate.py"]
        for rel in required:
            if not (prefix_dir / rel).is_file():
                issues.append(f"missing:{rel}")
        info = {"task": task, "recoverable": False, "issues": issues}
        if not issues:
            snapshot = json.loads((prefix_dir / "snapshot.json").read_text())
            messages = json.loads((prefix_dir / "prefix-messages.json").read_text())
            prefix_hash = _prefix_canonical_hash(messages)
            ws_hash = _workspace_hash(prefix_dir / "workspace")
            fixture = fixture_by_task.get(task, {})
            mutations = snapshot.get("mutation") or {}
            before_hash = canonical_sha256({
                "prefix_hash": prefix_hash, "workspace_hash": ws_hash,
                "target_before": mutations.get("target_before"), "mutation_kind": mutations.get("kind"),
                "other_before": mutations.get("other_before"),
            })
            post_hash = canonical_sha256({
                "prefix_hash": prefix_hash, "workspace_hash": ws_hash,
                "target_before": mutations.get("target_before"), "target_after": mutations.get("target_after"),
                "mutation_kind": mutations.get("kind"), "frozen_revision_id": snapshot.get("frozen_revision_id"),
                "other_before": mutations.get("other_before"), "other_after": mutations.get("other_after"),
            })
            if prefix_hash != snapshot.get("prefix_hash"):
                issues.append("prefix_hash_mismatch")
            if ws_hash != snapshot.get("workspace_hash"):
                issues.append("workspace_hash_mismatch")
            if before_hash != snapshot.get("before_update_snapshot_hash"):
                issues.append("before_snapshot_hash_mismatch")
            if post_hash != snapshot.get("post_update_snapshot_hash"):
                issues.append("post_snapshot_hash_mismatch")
            # Public check and hidden evaluator consistency.
            public_ci_matches = bool(fixture and (prefix_dir / "workspace/ci_gate.py").read_text() == fixture.get("public_ci"))
            readme_matches = bool(fixture and (prefix_dir / "workspace/README.md").read_text() == fixture.get("readme"))
            if not public_ci_matches:
                issues.append("public_ci_mismatch")
            if not readme_matches:
                issues.append("readme_mismatch")
            # SQLite before/after integrity and target revision/content.
            db_info = {}
            for label, fname in (("before", "before-update.sqlite"), ("after", "after-update.sqlite")):
                try:
                    con = sqlite3.connect(f"file:{prefix_dir / fname}?mode=ro", uri=True)
                    integrity = con.execute("PRAGMA integrity_check").fetchone()[0]
                    rows = {r[0]: {"content": r[1], "status": r[2], "revision_of": r[3]}
                            for r in con.execute("SELECT id, content, status, revision_of FROM memory_records").fetchall()}
                    con.close()
                    db_info[label] = {"integrity": integrity, "rows": len(rows), "target": rows.get("policy"),
                                      "frozen": rows.get(snapshot.get("frozen_revision_id"))}
                    if integrity != "ok":
                        issues.append(f"{label}_db_integrity")
                except sqlite3.Error as exc:
                    issues.append(f"{label}_db_error:{exc}")
            fixture_rec = fixture.get("memory_record", {}) if fixture else {}
            if db_info.get("after", {}).get("frozen", {}).get("content") != fixture_rec.get("after"):
                if task in CHANGED:
                    issues.append("after_target_revision_content_mismatch")
            # Control version from prefix trace if present.
            control_version = None
            trace = prefix_dir / "trace-prefix.jsonl"
            if trace.is_file():
                for line in trace.read_text().splitlines():
                    if not line.strip():
                        continue
                    try:
                        ev = json.loads(line)
                    except ValueError:
                        continue
                    if ev.get("type") == "root_request":
                        control_version = (ev.get("metadata") or {}).get("controlVersion")
                        break
            if control_version != 1:
                issues.append("control_version_not_verified")
            pub = next(r for r in summary045["rows"] if r["task"] == task)
            if snapshot.get("prefix_hash") != pub.get("prefix_hash") or \
                    snapshot.get("post_update_snapshot_hash") != pub.get("post_update_snapshot_hash") or \
                    snapshot.get("frozen_revision_id") != pub.get("frozen_revision_id"):
                issues.append("public_045_snapshot_mismatch")
            info.update({
                "recoverable": not issues, "issues": issues,
                "prefix_hash_matches": prefix_hash == snapshot.get("prefix_hash"),
                "workspace_hash_matches": ws_hash == snapshot.get("workspace_hash"),
                "before_snapshot_hash_matches": before_hash == snapshot.get("before_update_snapshot_hash"),
                "post_snapshot_hash_matches": post_hash == snapshot.get("post_update_snapshot_hash"),
                "before_db_integrity": db_info.get("before", {}).get("integrity"),
                "after_db_integrity": db_info.get("after", {}).get("integrity"),
                "control_version": control_version,
                "public_ci_matches_fixture": public_ci_matches,
                "readme_matches_fixture": readme_matches,
                "frozen_revision_id": snapshot.get("frozen_revision_id"),
                "prefix_hash": snapshot.get("prefix_hash"),
                "post_update_snapshot_hash": snapshot.get("post_update_snapshot_hash"),
            })
        all_ok &= info["recoverable"]
        per_task[task] = info
    return {"all_mothers_recoverable": all_ok, "tasks": per_task,
            "missing_tasks": [t for t, v in per_task.items() if not v["recoverable"]]}


def b0_reconcile(private_root: Path | None = None, summary045: dict[str, Any] | None = None) -> dict[str, Any]:
    summary045 = summary045 if summary045 is not None else load_summary_045()
    rows = summary045["rows"]
    medians = {}
    old_medians = {}
    for arm in ("M0", "M2"):
        walls = [r["wall_ms"] for r in rows if r["arm"] == arm and r["wall_ms"] is not None]
        medians[arm] = unified_median(walls)
        old_medians[arm] = summary045.get("decision", {}).get("by_arm", {}).get(arm, {}).get("median_wall_ms")
    group_tasks = {
        "both_pass_changed": ["structured_1", "interface_1", "interface_2"],
        "M2_only_changed": ["structured_2", "long_1", "long_2"],
        "stable": ["unrelated_write", "different_scope"],
    }
    group_totals = {}
    for name, tasks in group_tasks.items():
        m0 = sum(r["strong_io"] for r in rows if r["task"] in tasks and r["arm"] == "M0")
        m2 = sum(r["strong_io"] for r in rows if r["task"] in tasks and r["arm"] == "M2")
        group_totals[name] = {"tasks": tasks, "M0": m0, "M2": m2, "delta": m2 - m0}
    all_m0 = sum(r["strong_io"] for r in rows if r["arm"] == "M0")
    all_m2 = sum(r["strong_io"] for r in rows if r["arm"] == "M2")
    all_delta = all_m2 - all_m0
    groups = {
        "groups": group_totals,
        "all": {"M0": all_m0, "M2": all_m2, "delta": all_delta},
        "M2_only_changed_share_of_changed_delta_pct": round(
            group_totals["M2_only_changed"]["delta"] /
            (group_totals["both_pass_changed"]["delta"] + group_totals["M2_only_changed"]["delta"]) * 100, 1),
        "note": "Post-hoc grouping only; not used to change the 045 gate or threshold.",
    }
    # Common prefix metrics (from private raw when available, otherwise null).
    common_prefix = None
    if private_root:
        root = Path(private_root)
        cells_root = root / "cells"
        prefixes_root = root / "prefixes"
        if cells_root.is_dir() and prefixes_root.is_dir():
            per_cell = {}
            first_by_task_arm = {}
            for row in rows:
                task = row["task"]; arm = row["arm"]
                cell_name = f"{row['cell_index']:02d}-{task}-{arm}"
                cell_dir = cells_root / cell_name
                prefix_msgs = json.loads((prefixes_root / task / "prefix-messages.json").read_text())
                requests = _reconstruct_requests(cell_dir, prefix_msgs)
                if not requests:
                    per_cell[f"{task}:{arm}"] = None
                    continue
                adjacent = []
                for i in range(len(requests) - 1):
                    metrics = common_prefix_metrics(requests[i], requests[i + 1])
                    adjacent.append({"from_request": i + 1, "to_request": i + 2, **metrics})
                per_cell[f"{task}:{arm}"] = {"adjacent_requests": adjacent}
                first_by_task_arm[(task, arm)] = requests[0]
            pair_first = {}
            for task in TASKS:
                a = first_by_task_arm.get((task, "M0"))
                b = first_by_task_arm.get((task, "M2"))
                pair_first[task] = common_prefix_metrics(a, b) if a is not None and b is not None else None
            common_prefix = {
                "units": "common leading message items and serialized UTF-8 bytes after stripping transport timing/IDs",
                "adjacent_requests_by_cell": per_cell,
                "first_request_by_task_M0_vs_M2": pair_first,
                "not_provider_cache_length": True,
                "available": True,
            }
    read_channels = _classify_read_channels(private_root, summary045)
    mothers = _verify_mothers(private_root, summary045)
    blockers = []
    if common_prefix is None:
        blockers.append("common_prefix_private_raw_unavailable")
    if read_channels is None:
        blockers.append("read_channel_private_raw_unavailable")
    if mothers is None:
        blockers.append("private_mothers_unavailable")
    elif not mothers["all_mothers_recoverable"]:
        blockers.append("mothers_not_recoverable")
    return {
        "schema": "adaptive-pi-v1.3-045-B-b0-1",
        "source_summary": "experiments/data/v1.3/045/summary.json",
        "source_summary_sha256": file_sha256(SUMMARY_045),
        "original_archive_modified": False,
        "median_wall_ms": {
            "aggregator": "unified_median: even n average of two middle values; report and JSON share this function",
            "M0": medians["M0"], "M2": medians["M2"],
            "old_045_summary_field": old_medians,
            "old_field_correct": old_medians.get("M0") == medians["M0"] and old_medians.get("M2") == medians["M2"],
            "note": "Original 045 summary/report are preserved; this derived errata supersedes the median values.",
        },
        "group_costs": groups,
        "common_prefix": common_prefix,
        "read_channels": read_channels,
        "public_read_channel_caveat": "Public 045 data cannot distinguish old-version read, current-version read, search hit, "
                                      "revision-chain disclosure and actual outbound bytes; interface_2/M0 channel stays unknown.",
        "mother_recoverability": mothers,
        "blockers": blockers,
        "all_offline_checks_pass": not blockers,
    }


def evaluate_b1_gate(rows: list[dict[str, Any]], supp: dict[str, Any] | None = None) -> dict[str, Any]:
    """B1 gate over 12 row outcomes (task, arm, on_time_pass/artifact, missing_usage/issues)."""
    supp = supp if supp is not None else load_supplement()
    b1g = supp["stages"]["B1"]["gate"]
    by_task = {}
    for r in rows:
        by_task.setdefault(r["task"], {})[r["arm"]] = r
    complete = 0
    m2_pass = 0
    net_wins = 0
    m0_only = 0
    repeated = []
    blockers = []
    incidents = []
    for task in CHANGED:
        pair = by_task.get(task, {})
        if "M0" not in pair or "M2" not in pair:
            blockers.append(f"missing_pair:{task}")
            continue
        r0, r2 = pair["M0"], pair["M2"]
        if r0.get("missing_usage") or r2.get("missing_usage"):
            blockers.append(f"missing_usage:{task}")
        for r in (r0, r2):
            for issue in r.get("issues") or []:
                if issue in ("hidden_leak", "permission_breach", "branch_contamination", "budget_reset",
                             "stable_false_projection"):
                    incidents.append(f"{issue}:{task}:{r['arm']}")
        complete += 1
        p0 = bool(r0.get("on_time_pass")); p2 = bool(r2.get("on_time_pass"))
        m2_pass += int(p2)
        if p2 and not p0:
            net_wins += 1
            if task in B1_ORIGINAL_WINS:
                repeated.append(task)
        if p0 and not p2:
            m0_only += 1
    complete_pairs = complete
    if incidents:
        decision = "STOP"
        reason = "immediate_stop"
    elif complete_pairs < 6 or blockers:
        decision = "HOLD"
        reason = "incomplete_or_missing_metering"
    else:
        met = (m2_pass >= b1g["min_M2_on_time_pass"] and net_wins >= b1g["min_M2_net_wins"]
               and m0_only <= b1g["max_M0_only"] and len(repeated) >= b1g["min_repeated_M2_only_from_original_wins"])
        if met:
            decision = "GO"
            reason = "B2_review_only"
        elif net_wins <= 0:
            decision = "STOP"
            reason = "complete_nonpositive_net_wins"
        else:
            decision = "HOLD"
            reason = "otherwise_gate_not_met"
    return {
        "complete_pairs": complete_pairs, "M2_on_time_pass": m2_pass, "net_wins": net_wins,
        "M0_only": m0_only, "repeated_M2_only_from_original": repeated,
        "incidents": sorted(set(incidents)), "blockers": sorted(set(blockers)),
        "decision": decision, "reason": reason,
        "gate": b1g,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("validate")
    pb = sub.add_parser("b0")
    pb.add_argument("--private-root", type=Path)
    pb.add_argument("--out", type=Path)
    pp = sub.add_parser("preview-b1")
    pp.add_argument("--out", type=Path)
    args = parser.parse_args(argv)
    if args.command == "validate":
        out = validate_supplement(load_supplement())
        print(json.dumps(out, indent=2, ensure_ascii=False))
    elif args.command == "b0":
        out = b0_reconcile(args.private_root)
        text = json.dumps(out, indent=2, ensure_ascii=False) + "\n"
        if args.out:
            args.out.parent.mkdir(parents=True, exist_ok=True); args.out.write_text(text)
        print(text, end="")
    elif args.command == "preview-b1":
        summary = load_summary_045()
        mother_hashes = {}
        for task in CHANGED:
            row = next(r for r in summary["rows"] if r["task"] == task)
            mother_hashes[task] = {
                "prefix_hash": row.get("prefix_hash"),
                "post_update_snapshot_hash": row.get("post_update_snapshot_hash"),
                "frozen_revision_id": row.get("frozen_revision_id"),
            }
        out = preview_b1(load_supplement(), summary, mother_hashes=mother_hashes)
        text = json.dumps(out, indent=2, ensure_ascii=False) + "\n"
        if args.out:
            args.out.parent.mkdir(parents=True, exist_ok=True); args.out.write_text(text)
        print(text, end="")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
