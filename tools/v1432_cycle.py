"""Independent per-run cycle summary for v1.4.3.2.

Each run is reduced separately (runId, taskId); events from different runs
are never concatenated or merged by task alias. Missing/invalid close receipts
remain unsealed and are reported without inventing a successful terminal.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
from typing import Any

import v142_reduce as reducer


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def summarize_cycle(cycle_dir: Path | str, *, cutoff_ms: int | None = None) -> dict[str, Any]:
    root = Path(cycle_dir)
    runs_root = root / "runs"
    manifest_path = root / "manifest.json"
    manifest_status = "missing"
    manifest_sha = None
    if manifest_path.is_file():
        try:
            json.loads(manifest_path.read_text(encoding="utf-8"))
            manifest_status = "present"
            manifest_sha = _sha256(manifest_path)
        except Exception:  # noqa: BLE001
            manifest_status = "invalid"
            manifest_sha = _sha256(manifest_path)
    runs: list[dict[str, Any]] = []
    all_rows: list[dict[str, Any]] = []
    if runs_root.is_dir():
        run_dirs = sorted((p for p in runs_root.iterdir() if p.is_dir()), key=lambda p: p.name)
    else:
        run_dirs = []
    for run_dir in run_dirs:
        run_id = run_dir.name
        events_path = run_dir / "events.jsonl"
        close_path = run_dir / "close.json"
        errors: list[str] = []
        raw: bytes | None = None
        if not events_path.is_file():
            errors.append("events_missing")
            events: list[dict[str, Any]] = []
            parse_errors = ["events_missing"]
        else:
            raw = events_path.read_bytes()
            events, parse_errors = reducer.load_events(events_path)
            if parse_errors:
                errors.append("events_invalid")
        close: dict[str, Any] | None = None
        if not close_path.is_file():
            errors.append("missing_close_receipt")
        else:
            try:
                loaded = json.loads(close_path.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    close = loaded
                else:
                    errors.append("invalid_close_receipt")
            except Exception:  # noqa: BLE001
                errors.append("invalid_close_receipt")
        if close is not None:
            if close.get("closed") is not True or close.get("complete") is not True:
                errors.append("close_receipt_not_complete")
            if close.get("runId") not in (None, run_id):
                errors.append("close_run_id_mismatch")
            if close.get("event_count") != len(events):
                errors.append("close_event_count_mismatch")
            if raw is None or close.get("events_sha256") != hashlib.sha256(raw).hexdigest():
                errors.append("close_digest_mismatch")
            for key in ("attempted", "accepted", "written", "pending", "dropped", "errors"):
                if not isinstance(close.get(key), int) or isinstance(close.get(key), bool):
                    errors.append(f"close_missing_or_invalid:{key}")
            if all(isinstance(close.get(k), int) and not isinstance(close.get(k), bool)
                   for k in ("attempted", "accepted", "written", "pending", "dropped", "errors")):
                if not (close["attempted"] == close["accepted"] == close["written"] == len(events)
                        and close["pending"] == 0 and close["dropped"] == 0 and close["errors"] == 0):
                    errors.append("close_counts_mismatch")
            if close.get("parse_failures") not in (0, None):
                errors.append("parse_failures_nonzero")
            if close.get("revoked_after_write") is True:
                errors.append("revoked_after_write_quarantined")
            for event in events:
                if event.get("runId") != run_id and close.get("runId") == run_id:
                    errors.append("event_run_id_mismatch")
                    break
        closure = reducer.closure_stats(events, parse_gaps=parse_errors, close_proof=close)
        if closure["sequence_holes"]:
            errors.append("sequence_hole")
        rows, _reports, summary = reducer.reduce_events(events, cutoff_ms=cutoff_ms) if events else ([], [], {"gaps": []})
        quarantined = any(reason == "revoked_after_write_quarantined" for reason in errors)
        serialized_rows = [] if quarantined else [
            {
                "runId": run_id, "taskId": row["id"], "source": row["source"],
                "outcome": row["outcome"], "strong_io": row["strong_io"],
                "flash_io": row["flash_io"], "other_io": row["other_io"],
                "team_io": row["team_io"], "gaps": row["gaps"],
            }
            for row in rows
        ]
        all_rows.extend(serialized_rows)
        runs.append({
            "runId": run_id,
            "sealed": not errors,
            "quarantined": quarantined,
            "event_count": len(events),
            "reasons": sorted(set(errors)),
            "rows": serialized_rows,
            "gaps": sorted(set(summary.get("gaps", []))),
            "incidents": sorted(set(summary.get("incidents", []))),
        })
    return {
        "schema": "adaptive-pi-v1.4.3.2-cycle-summary-1",
        "manifest_status": manifest_status,
        "manifest_sha256": manifest_sha,
        "runs": runs,
        "run_count": len(runs),
        "sealed_run_count": sum(1 for r in runs if r["sealed"]),
        "unsealed_run_count": sum(1 for r in runs if not r["sealed"]),
        "event_count_total": sum(r["event_count"] for r in runs),
        "rows": sorted(all_rows, key=lambda r: (r["runId"], r["taskId"])),
        "row_count": len(all_rows),
        "gaps": sorted({f"{r['runId']}:{g}" for r in runs for g in r["gaps"]}),
        "incidents": sorted({f"{r['runId']}:{i}" for r in runs for i in r["incidents"] + r["reasons"]}),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cycle", type=Path, required=True)
    parser.add_argument("--out", type=Path)
    args = parser.parse_args()
    summary = summarize_cycle(args.cycle)
    text = json.dumps(summary, indent=2, ensure_ascii=False, sort_keys=True) + "\n"
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(text, encoding="utf-8")
    print(text, end="")


if __name__ == "__main__":
    main()
