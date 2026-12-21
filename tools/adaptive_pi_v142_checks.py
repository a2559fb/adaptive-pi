#!/usr/bin/env python3
"""Adaptive Pi 1.4.2 offline acceptance probes, Python >=3.10.

Run against a trusted checkout. Imports tools/audit_047d.py and tools/v14_profile.py.
Reads sealed public data and creates synthetic traces in a temporary directory.
Does not contact providers, open real sessions or change the repository.
The tests exercise the v1.4.1 compatibility view. See the companion plan.
"""
import argparse
import csv
import json
from pathlib import Path
import sys
import tempfile

sys.dont_write_bytecode = True


def public_checks(repo, audit, summary):
    ledger, _ = audit.audit_public(summary)
    totals = tuple(ledger[k] for k in ("path_A_strong_io", "path_F_strong_io",
                                       "path_F_flash_io", "triggered_pairs", "cut_artifact_pass_count"))
    yield "paths", totals, (46733, 36232, 21262, 2, 2), (46733, 36232, 21262, 2, 2)
    table = repo/"experiments/data/v1.4.1/047-D/suffix-audit.csv"
    with table.open(encoding="utf-8", newline="") as fp:
        rows = list(csv.DictReader(fp))
    keys = {(r["task"], r["condition"], int(r["request_index"])) for r in rows}
    if len(rows) != len(keys) or len(rows) != 12:
        raise ValueError("unexpected sealed suffix rows")
    for arm, target in (("D-A", (6227, 4274)), ("D-F", (17422, 3840))):
        group = [r for r in rows if r["condition"] == arm]
        if any(r["missing_usage"].lower() != "false" for r in group):
            raise ValueError("unknown sealed usage")
        split = tuple(sum(int(r["noncached_io"]) for r in group
                          if (int(r["request_index"]) == 1) == first) for first in (True, False))
        yield arm+"_first_rest", split, target, target
    dt = [int(r["ended_at"])-int(r["started_at"]) for r in rows]
    # This is an archive fingerprint. Preserve the old CSV, flag anomalies in the new report.
    counts = (sum(t < 0 for t in dt), sum(t == 0 for t in dt), sum(t > 0 for t in dt))
    yield "old_clock_fingerprint", counts, (10, 2, 0), (10, 2, 0)


def write_trace(path, events):
    path.parent.mkdir(exist_ok=True, parents=True)
    path.write_text("".join(json.dumps(e)+"\n" for e in events), encoding="utf-8")


def trace_checks(a, summary, temp):
    # Missing preconditions are deliberate. Never infer a real experiment from these fixtures.
    sealed = json.loads(summary.read_text(encoding="utf-8"))
    for row in sealed["rows"]:
        if row["triggered"]:
            name = "fixture-"+row["task"]+"-"+row["condition"]
            write_trace(temp/"cells"/name/"trace.jsonl", [
                dict(type="root_request", status="started", startedAt=2,
                     metadata=dict(inferenceSpanId="s")),
                dict(type="root_inference", spanId="s", status="completed", endedAt=1,
                     usage=dict(inputTokens=7))])
    wq = temp/"prefixes/new_multimodule_2/trace.jsonl"
    write_trace(wq, [
        dict(type="root_inference", status="completed", spanId="m",
             usage=dict(inputTokens=10, outputTokens=2, totalTokens=12)),
        dict(type="action", status="failed", metadata=dict(toolName="public_ci", exitCode=1)),
        dict(type="evaluation", status="failed", metadata=dict(criterionRef="ci",
             artifactDigest="r1", checkerDigest="c1", executed=True, exitCode=1, outcome="fail"))])
    result, rows, _ = a.audit_local(summary, temp)
    w = result["workqueue"]
    yield "failed_is_not_green", w.get("public_checks_green") is True, True, False
    # A failed check might not have reached the model. Absence of delivery evidence is unknown.
    yield "delivery_not_inferred", w.get("visible_feedback_failure") is False, True, False
    partial = rows[0]
    yield "partial_usage", (partial.get("noncached_io"), partial.get("missing_usage")), (0, False), (None, True)
    write_trace(wq, [])
    result, _, _ = a.audit_local(summary, temp)
    w = result["workqueue"]
    leak = w.get("hidden_error_available_private") is True or "LeaseError" in str(w.get("requirements_gap_evidence"))
    yield "empty_trace_no_hidden_claim", leak, True, False


def cohort():
    result = []
    for i in range(20):
        result.append(dict(id=f"task{i}", source="prospective", primary_queue=True,
                           project="p1" if i < 10 else "p2", family="toy", risk="normal",
                           duration_ms=48000, strong_io=100, outcome="pass",
                           front=dict(edited=True, prefix_io=40), finish=dict(eligible=True, io=30),
                           anchors={k: dict(observed=v, eligible=0)
                                    for k, v in (("E",60), ("T_plus",0), ("C",30), ("G",30))}))
    return result


def gate_checks(p):
    rows = cohort()
    def choose(items):
        return p.decide_routes(items)["decision"]
    yield "known_finish", choose(rows), "FINISH", "FINISH"
    yield "incident", p.decide_routes([], ["hidden_leak"])["decision"], "STOP_INCIDENT", "STOP_INCIDENT"
    for mode in ("duplicate", "unknown_project", "secondary_gap"):
        rows = cohort()
        for i, row in enumerate(rows):
            if mode == "duplicate":
                row["id"] = f"task{i%2}"
            elif mode == "unknown_project" and i >= 10:
                row.pop("project")
            elif mode == "secondary_gap":
                row["anchors"]["E"]["eligible"] = None
        old, new = ("HOLD_DATA", "FINISH") if mode == "secondary_gap" else ("FINISH", "HOLD_DATA")
        yield mode, choose(rows), old, new
    rows = cohort()
    cov = dict(decision_input_ready=True, source="prospective_registered", frozen=True,
               registry_reconciled=True, manifest_sha256=p.file_sha256(p.MANIFEST),
               input_sha256="test-hash", registered_task_ids=[r["id"] for r in rows])
    yield "direct_bad_hash", p.profile_tasks(rows, coverage=cov)["decision"]["decision"], "FINISH", "HOLD_DATA"
    del cov["registered_task_ids"]
    # Check the provenance layer itself. Any non-empty hold reason is acceptable.
    yield "registry_required", bool(p.coverage_hold_reason(rows, cov)), False, True


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--repo", type=Path, default=Path.cwd())
    ap.add_argument("--expect", choices=("baseline", "fixed"), default="fixed")
    args = ap.parse_args()
    repo = args.repo.resolve()
    sys.path.insert(0, str(repo/"tools"))
    import audit_047d as a
    import v14_profile as p
    summary = repo/"experiments/data/v1.4/047-D/summary.json"
    cases = list(public_checks(repo, a, summary))
    with tempfile.TemporaryDirectory() as tmp:
        cases.extend(trace_checks(a, summary, Path(tmp)))
    cases.extend(gate_checks(p))
    wrong = 0
    for name, actual, old, new in cases:
        expected = old if args.expect == "baseline" else new
        wrong += (actual != expected)
        print("OK" if actual == expected else "DIFF", name, "actual", actual, "expected", expected)
    print(args.expect, f"{len(cases)-wrong}/{len(cases)} matched")
    return int(wrong > 0)


if __name__ == "__main__":
    raise SystemExit(main())
