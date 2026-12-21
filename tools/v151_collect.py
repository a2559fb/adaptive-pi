"""v1.5.1 pure acceptance evaluator.

All decisions consume validated evidence only; missing, skipped or failing
required cases can never become a default pass.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Any

REQUIREMENTS: dict[str, Any] = {
    "schema": "adaptive-pi-v1.5.1-requirements-1",
    "case_ids": [f"E{i:02d}" for i in range(1, 25)],
    "legacy_suites": ["v1.5", "v1.4.3.2", "v1.4.3.1", "v1.4.3", "v1.4.2", "v1.4.1"],
    "daily_cases": ["E01", "E17", "E18", "E19", "E21"],
    "field_cases": [f"E{i:02d}" for i in range(2, 13)] + ["E20", "E23", "E24"],
    "feedback_cases": ["E13", "E14", "E15", "E16"],
    "allow_missing_baseline": True,
}


def priority(statuses: list[str]) -> str:
    if "fail" in statuses:
        return "fail"
    if "blocked" in statuses or "not_run" in statuses:
        return "blocked"
    if statuses and all(s == "pass" for s in statuses):
        return "pass"
    return "blocked"


def evaluate_v151(evidence: dict[str, Any], requirements: dict[str, Any]) -> dict[str, Any]:
    cases = evidence.get("cases") if isinstance(evidence.get("cases"), dict) else {}
    suites = evidence.get("suites") if isinstance(evidence.get("suites"), dict) else {}
    daily: list[str] = []; daily_reasons: list[str] = []
    field: list[str] = []; field_reasons: list[str] = []
    feedback: list[str] = []; feedback_reasons: list[str] = []
    release: list[str] = []; release_reasons: list[str] = []

    def inspect_case(case_id: str, statuses: list[str], reasons: list[str]) -> None:
        item = cases.get(case_id)
        if not isinstance(item, dict):
            statuses.append("blocked"); reasons.append(f"missing_case:{case_id}"); return
        st = item.get("status")
        if st == "pass":
            statuses.append("pass")
        elif st == "not_run":
            statuses.append("blocked"); reasons.append(f"not_run:{case_id}")
        elif st is None:
            statuses.append("blocked"); reasons.append(f"unknown_status:{case_id}")
        else:
            statuses.append("fail"); reasons.append(f"failed_case:{case_id}:{item.get('reason', st)}")

    for cid in requirements["daily_cases"]:
        inspect_case(cid, daily, daily_reasons)
    for suite in requirements["legacy_suites"]:
        item = suites.get(suite)
        if not isinstance(item, dict) or not item.get("valid"):
            daily.append("blocked"); daily_reasons.append(f"suite_missing_or_invalid:{suite}")
        elif item.get("failed_ids"):
            daily.append("fail"); daily_reasons.extend(f"failed_case:{suite}:{f}" for f in item["failed_ids"])
        elif item.get("version_status") not in ("match", None):
            daily.append("blocked"); daily_reasons.append(f"suite_version:{suite}:{item.get('version_status')}")
        else:
            daily.append("pass")
    daily_status = priority(daily or ["blocked"])
    if daily_status != "pass":
        field.append(daily_status); field_reasons.append(f"daily_runtime_ready:{daily_status}")
        release.append(daily_status); release_reasons.append(f"daily_runtime_ready:{daily_status}")
    for cid in requirements["field_cases"]:
        inspect_case(cid, field, field_reasons)
    for cid in requirements["feedback_cases"]:
        inspect_case(cid, feedback, feedback_reasons)
    field_status = priority(field or ["blocked"])
    feedback_status = priority(feedback or ["blocked"])
    if field_status != "pass":
        release.append(field_status); release_reasons.append(f"field_capture_ready:{field_status}")
    if feedback_status != "pass":
        release.append(feedback_status); release_reasons.append(f"feedback_ready:{feedback_status}")
    for suite in requirements["legacy_suites"]:
        item = suites.get(suite)
        if isinstance(item, dict) and item.get("failed_ids"):
            release.append("fail"); release_reasons.append(f"legacy_failed:{suite}")
    if not evidence.get("final_decision_valid", True):
        release.append("blocked"); release_reasons.append("decision_not_independently_valid")
    release_status = priority(release or ["pass"])
    baseline = evidence.get("baseline") or {}
    if baseline.get("status") not in ("provided",):
        release_reasons.append(f"baseline:{baseline.get('status', 'not_run')}")
    field_start_record = evidence.get("field_start") or {}
    started = (field_start_record.get("enabled") is True
               and isinstance(field_start_record.get("started_at"), str)
               and bool(field_start_record.get("started_at"))
               and isinstance(field_start_record.get("allowed_projects"), list)
               and len(field_start_record.get("allowed_projects")) > 0)
    return {
        "schema": "adaptive-pi-v1.5.1-engineering-status-1",
        "daily_runtime_ready": {"status": daily_status, "reasons": sorted(set(daily_reasons))},
        "field_capture_ready": {"status": field_status, "reasons": sorted(set(field_reasons))},
        "feedback_ready": {"status": feedback_status, "reasons": sorted(set(feedback_reasons))},
        "release_candidate": {"status": release_status, "reasons": sorted(set(release_reasons))},
        "formal_gate_verified": {"status": "not_verified", "reasons": ["formal_acceptance_not_executed_this_round"]},
        "field_started": {"status": "started" if started else "not_started",
                          "reasons": [] if started else ["no_local_explicit_start_record"]},
        "economic_decision": "HOLD_DATA",
        "execute_047_cf": False,
        "production_default_change": False,
    }


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--evidence", type=Path, required=True)
    ap.add_argument("--out", type=Path)
    args = ap.parse_args()
    evidence = json.loads(args.evidence.read_text(encoding="utf-8"))
    result = evaluate_v151(evidence, REQUIREMENTS)
    if args.out:
        args.out.write_text(json.dumps(result, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(json.dumps(result, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
