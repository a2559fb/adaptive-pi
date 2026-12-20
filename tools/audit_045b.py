"""Read-only 045-B2 channel erratum and B3 cost reconciliation. No provider calls."""
from __future__ import annotations

import argparse
import json
from pathlib import Path

from v13_045b_study import ARMS_B2, CHANGED, ROOT, TASKS

DATA = ROOT / "experiments/data/v1.3"


def wire_counts(path: Path, row: dict) -> tuple[int, int]:
    """Count only matched appended updates, never print private payloads or values."""
    requests = sent = with_value = 0
    with path.open() as stream:
        for line in stream:
            wire = json.loads(line)
            requests += 1
            app = wire["appended_update"]
            if (wire["wire_matched"] is not True or wire["request_index"] != requests
                    or wire["appended_count"] != int(app is not None)
                    or any(out["kind"] != "original" for out in wire["memory_read_outputs"])):
                raise ValueError("unmatched or unexpected B2 wire shape")
            if app is not None:
                if app["current"]["revisionId"] != row["frozen_revision_id"]:
                    raise ValueError("wrong revision on wire")
                sent += 1
                with_value += int("value" in app["current"])
    if requests != row["wire_requests"] or requests != row["root_requests"]:
        raise ValueError("incomplete request history")
    return sent, with_value


def reconcile(b2: dict, b3: dict, cells: Path | None = None) -> dict:
    if b2["freeze_sha256"] != b3["b2_freeze_sha256"]:
        raise ValueError("different B2 freeze")
    rows = b2["rows"]
    pairs = {(t, a) for t in TASKS for a in ARMS_B2}
    if len(rows) != len(pairs) or {(r["task"], r["arm"]) for r in rows} != pairs:
        raise ValueError("incomplete or duplicate B2 pairs")
    eligible = {r["cell_index"]: r for r in rows if r["recovery_eligible"]}
    episodes = b3["episodes"]
    if len(episodes) != len(eligible) or {e["cell_index"] for e in episodes} != eligible.keys():
        raise ValueError("incomplete or duplicate B3 episodes")
    for e in episodes:
        first = eligible[e["cell_index"]]
        if (e["missing_usage"] is not False or e["arm"] != first["arm"] or e["task"] != first["task"]
                or e["first_strong_io"] != first["strong_io"] or first["on_time_pass"]):
            raise ValueError("unmatched recovery or unknown usage")

    result = {}
    for arm in ARMS_B2:
        group = [r for r in rows if r["arm"] == arm]
        recovery = [e for e in episodes if e["arm"] == arm]
        sent = expected = observed = flagged = reads = outbound_reads = 0
        for r in group:
            if r["missing_usage"] is not False or r["issues"]:
                raise ValueError("unresolved B2 cell or unknown usage")
            behavior = r["behavior"]
            channels = behavior["read_channels"]
            count = behavior["sent_update_count"]
            if count and (arm == "M0" or r["task"] not in CHANGED):
                raise ValueError("unexpected baseline or stable update")
            sent += count
            full = count if arm in ("M2", "M5") else 0
            expected += full
            # The legacy bit is cell-level update presence, not evidence of a value.
            flagged += int(channels["actual_outbound_research_update_new_value"] and not full)
            if r["task"] in CHANGED:
                reads += int(channels["online_current_version_read"])
                outbound_reads += int(channels["actual_outbound_current_read_new_value"])
            if cells is not None:
                path = cells / f"{r['cell_index']:02d}-{r['task']}-{arm}" / "wire.jsonl"
                actual = wire_counts(path, r)
                if actual != (count, full):
                    raise ValueError("B2 update count or content differs from arm contract")
                observed += actual[1]
        first_io = sum(r["strong_io"] for r in group)
        result[arm] = {
            "first_on_time": sum(r["on_time_pass"] for r in group),
            "first_io": first_io,
            "with_recovery_io": first_io + sum(e["recovery_strong_io"] for e in recovery),
            "recovered": sum(e["recovery_pass"] for e in recovery),
            "sent_updates": sent,
            "expected_updates_with_value": expected,
            "wire_updates_with_value": observed if cells is not None else None,
            "legacy_value_flag_conflict_cells": flagged,
            "changed_current_read_cells": reads,
            "changed_outbound_current_read_cells_reported": outbound_reads,
        }
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cells", type=Path, help="optional private 045-B2/cells directory (read only)")
    args = parser.parse_args()
    b2, b3 = (json.loads((DATA / batch / "summary.json").read_text()) for batch in ("045-B2", "045-B3"))
    print(json.dumps(reconcile(b2, b3, args.cells), indent=2))
