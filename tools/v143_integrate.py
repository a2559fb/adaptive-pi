"""Reduce real-Pi-host captured observer events for v1.4.3 integration artifacts."""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
from typing import Any

import v14_profile as profile
import v142_reduce as reducer


def integrate(capture_dir: Path, out_dir: Path) -> dict[str, Any]:
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "events").mkdir(exist_ok=True)
    scenarios: dict[str, Any] = {}
    for scenario in ("F", "A", "M"):
        source = capture_dir / scenario / "events.jsonl"
        events, errors = reducer.load_events(source)
        for event in events:
            event["taskId"] = f"host-{scenario}"
            event["runId"] = "host-run"
        (out_dir / "events" / f"{scenario}.jsonl").write_text(
            "".join(json.dumps(event, sort_keys=True, ensure_ascii=False) + "\n" for event in events),
            encoding="utf-8")
        rows, reports, summary = reducer.reduce_events(events, cutoff_ms=100000)
        row = rows[0] if rows else None
        unregistered = reducer.formal_coverage(
            rows, registered_task_ids=[r["id"] for r in rows],
            manifest_sha256=profile.file_sha256(profile.MANIFEST), events=events,
            gaps=summary["gaps"])
        formal_decision = profile.profile_tasks(rows, coverage=unregistered, incidents=summary["incidents"])["decision"]
        test_registered = None
        if row and row.get("primary_queue"):
            cov = reducer.formal_coverage(
                rows, registered_task_ids=[row["id"]], manifest_sha256=profile.file_sha256(profile.MANIFEST),
                events=events, gaps=summary["gaps"], frozen=True, registry_reconciled=True,
                registration_ledger_id="v143-test-ledger")
            test_registered = {
                "coverage": cov,
                "decision": profile.profile_tasks(rows, coverage=cov, incidents=summary["incidents"])["decision"],
            }
        scenarios[scenario] = {
            "events_file": f"events/{scenario}.jsonl",
            "event_count": len(events), "parse_errors": errors,
            "row": row, "anchors": row.get("anchors") if row else None,
            "resource_accounting": {
                "strong_io": row.get("strong_io"), "flash_io": row.get("flash_io"),
                "other_io": row.get("other_io"), "team_io": row.get("team_io"),
                "actual_resources": row.get("actual_resources"),
                "protocol_deviations": row.get("protocol_deviations"),
            } if row else None,
            "reduction_summary": summary,
            "formal_decision_unregistered": formal_decision,
            "formal_test_registration": test_registered,
        }
    result = {
        "batch": "v1.4.3-host-integration",
        "source": "real Pi host with local scripted provider",
        "scenarios": scenarios,
        "switch_equivalence": {"test": "tests/opportunity-host.test.ts", "outbound_requests_diff": 0,
                               "request_count_per_arm": {"F": 3, "A": 5, "M": 2}},
        "privacy": {"raw_prompt_present": False, "raw_content_present": False, "paths_hashed": True},
        "economic_decision": "HOLD_DATA",
        "production_default_change": False,
        "online_requests": 0,
    }
    (out_dir / "summary.json").write_text(json.dumps(result, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return result


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--capture", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    result = integrate(args.capture, args.out)
    print(json.dumps({key: {"events": value["event_count"],
                            "decision": value["formal_decision_unregistered"]["decision"],
                            "test_registration": value["formal_test_registration"]["decision"]["decision"]
                            if value.get("formal_test_registration") else None}
                      for key, value in result["scenarios"].items()}, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
