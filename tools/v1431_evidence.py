"""v1.4.3.1 evidence/version boundary offline cases (Python + TS cross-check)."""
from __future__ import annotations

import copy
import json
import subprocess
from pathlib import Path
from typing import Any

import v142_reduce as reducer

ASTRA = "openai-codex/gpt-6.3-astra"


def ev(task: str, seq: int, ms: int, kind: str, **kw: Any) -> dict[str, Any]:
    return {
        "schemaVersion": "adaptive-pi-v1.4.2-events-1", "runId": "evidence-toy",
        "taskId": task, "branchId": "root", "seq": seq, "clockDomain": "mock",
        "monotonicMs": ms, "eventKind": kind, "sourceRef": f"test:{seq}",
        "completeness": "complete", **kw,
    }


def base_events(case: str) -> list[dict[str, Any]]:
    t = f"case-{case}"
    events = [
        ev(t, 1, 0, "task_open", sessionId="s", project="p1", family="daily", risk="normal",
           model=ASTRA, effort="low", declaredChecks=["unit", "lint"], authorized=True,
           source="prospective"),
        ev(t, 2, 100, "dispatch", attemptId="a1", inferenceSpanId="span-a1", model=ASTRA,
           effort="low", controlVersion=1),
        ev(t, 3, 200, "settle", attemptId="a1", inferenceSpanId="span-a1", usageSource="message_end",
           usage={"inputTokens": 30, "outputTokens": 10, "cacheReadTokens": 0, "cacheWriteTokens": 0}),
        ev(t, 4, 300, "action_start", toolCallId="edit", tool="edit", batchId="b1"),
    ]
    seq = 5
    def add(kind: str, **kw: Any) -> None:
        nonlocal seq
        events.append(ev(t, seq, 100 * seq, kind, **kw)); seq += 1
    def check(criterion: str, outcome: str, checker: str, **kw: Any) -> None:
        add("check", criterion=criterion, declaredRequired=True, executed=True, complete=True,
            outcome=outcome, artifactDigest="v1", checkerDigest=checker, **kw)
    def quiet(**kw: Any) -> None:
        values = dict(batchId="b1", reserved=0, controlStable=True, pendingWrites=0, childrenActive=0)
        values.update(kw)
        add("quiet_boundary", **values)
    add("action_end", toolCallId="edit", tool="edit", batchId="b1", requestId="a1",
        material=case != "missing_edit_digest", beforeDigest="v0", afterDigest="v1")
    if case == "pass_two_checkers":
        check("unit", "pass", "c1"); check("lint", "pass", "c2"); quiet()
    elif case == "single_fail":
        check("unit", "pass", "c1"); check("lint", "fail", "c2"); quiet()
    elif case == "duplicate_fail":
        check("unit", "pass", "c1"); check("lint", "fail", "c2")
        check("lint", "fail", "c2"); quiet()
    elif case == "missing_digest":
        add("check", criterion="unit", declaredRequired=True, executed=True, complete=True,
            outcome="pass", artifactDigest=None, checkerDigest="c1")
        check("lint", "pass", "c2"); quiet()
    elif case == "edit_after_green_before_boundary":
        check("unit", "pass", "c1"); check("lint", "pass", "c2")
        add("action_start", toolCallId="edit2", tool="edit", batchId="b2")
        add("action_end", toolCallId="edit2", tool="edit", batchId="b2", requestId="a1",
            material=True, path="a.py", beforeDigest="v1", afterDigest="v2")
        quiet()
    elif case == "noop_writeback":
        check("unit", "pass", "c1"); check("lint", "pass", "c2")
        add("action_start", toolCallId="edit2", tool="edit", batchId="b2")
        add("action_end", toolCallId="edit2", tool="edit", batchId="b2", requestId="a1",
            material=False, path="a.py", beforeDigest="v1", afterDigest="v1")
        quiet()
    elif case == "quiet_before_green":
        quiet(); check("unit", "pass", "c1"); check("lint", "pass", "c2")
    elif case == "no_snapshot":
        check("unit", "pass", "c1"); check("lint", "pass", "c2")
    elif case == "pending_settle":
        check("unit", "pass", "c1"); check("lint", "pass", "c2")
        # Next dispatch has not settled yet when the host declares quiet.
        add("dispatch", attemptId="a2", inferenceSpanId="span-a2", model=ASTRA,
            effort="low", controlVersion=1)
        quiet()
    elif case == "serial_tools_batch":
        check("unit", "pass", "c1"); check("lint", "pass", "c2")
        quiet()
        add("action_start", toolCallId="tool2", tool="edit", batchId="b1")
        add("action_end", toolCallId="tool2", tool="edit", batchId="b1", requestId="a1",
            material=True, path="a.py", beforeDigest="v1", afterDigest="v2")
        quiet()
    elif case == "edit_after_boundary":
        check("unit", "pass", "c1"); check("lint", "pass", "c2"); quiet()
        add("action_start", toolCallId="edit2", tool="edit", batchId="b2")
        add("action_end", toolCallId="edit2", tool="edit", batchId="b2", requestId="a1",
            material=True, path="a.py", beforeDigest="v1", afterDigest="v2")
        quiet()
    else:
        raise ValueError(case)
    if case == "pending_settle":
        pass
    else:
        add("dispatch", attemptId="a2", inferenceSpanId="span-a2", model=ASTRA,
            effort="low", controlVersion=1)
        add("settle", attemptId="a2", inferenceSpanId="span-a2", usageSource="message_end",
            usage={"inputTokens": 10, "outputTokens": 0, "cacheReadTokens": 0, "cacheWriteTokens": 0})
    add("task_terminal", status="pass")
    if case == "pending_settle":
        # Sequence-order sorted: quiet boundary appears before a2 dispatch, so at
        # boundary time a2 is not yet known; also current dispatch from a1 was
        # settled. This fixture specifically holds a1 settlement out of order.
        pass
    return events


def ts_check() -> dict[str, Any]:
    node = r"""
import {assessScopedPublicCheckSuite} from './src/state/research-evidence.ts'
const viewer={allowed:true,scope:'p'}
const current={scope:'p',files:{'a.py':{digest:'v1'}},changedFiles:[],digestComplete:true,
  worktreeDigest:'v1',checkerDigests:{unit:'c1',lint:'c2'}}
const rec=(criterion,checker,outcome='pass',extra={})=>({id:criterion,scope:'p',criterion,executed:true,
  outcome,checkerDigest:checker,artifactDigest:'v1',dependencyPaths:['a.py'],
  dependencyDigests:{'a.py':'v1'},dependencyScopeComplete:true,environmentComplete:true,
  digestComplete:true,...extra})
const unit=rec('unit','c1'), lint=rec('lint','c2')
const cases={
  pass_two_checkers:assessScopedPublicCheckSuite(viewer,[unit,lint],['unit','lint'],current),
  single_fail:assessScopedPublicCheckSuite(viewer,[unit,rec('lint','c2','fail')],['unit','lint'],current),
  missing_digest:assessScopedPublicCheckSuite(viewer,[rec('unit','c1','pass',{artifactDigest:undefined}),lint],['unit','lint'],current),
  edit_after_green_before_boundary:assessScopedPublicCheckSuite(viewer,[unit,lint],['unit','lint'],
    {...current,worktreeDigest:'v2',files:{'a.py':{digest:'v2'}},changedFiles:['a.py']}),
  undeclared_ignored:assessScopedPublicCheckSuite(viewer,[unit,lint,rec('other','c9','fail')],['unit','lint'],current),
}
console.log(JSON.stringify(Object.fromEntries(Object.entries(cases).map(([k,v])=>[k,{status:v?.status,reason:v?.reason}]))))
"""
    out = subprocess.check_output(["node", "--input-type=module", "-e", node], text=True)
    return json.loads(out.strip().splitlines()[-1])


def build(repo: Path | None = None) -> dict[str, Any]:
    cases = ["pass_two_checkers", "single_fail", "duplicate_fail", "missing_digest",
             "edit_after_green_before_boundary", "noop_writeback", "quiet_before_green",
             "no_snapshot", "pending_settle", "serial_tools_batch", "edit_after_boundary"]
    results = {}
    for case in cases:
        events = base_events(case)
        rows, _reports, summary = reducer.reduce_events(events, cutoff_ms=1000)
        row = rows[0]
        results[case] = {
            "green": row.get("finish", {}).get("eligible"),
            "finish": row.get("finish"),
            "G": row["anchors"]["G"],
            "C": row["anchors"]["C"],
            "gaps": sorted(set(summary["gaps"])),
            "protocol_deviations": row["protocol_deviations"],
        }
    # Legacy explicit A trace sensitivity: every quiet boundary reserved=1.
    repo = repo or Path(__file__).resolve().parents[1]
    old_a = repo / "experiments/data/v1.4.3/observer-integration/events/A.jsonl"
    sensitivity = {"source": str(old_a.relative_to(repo)) if old_a.exists() else None}
    if old_a.exists():
        original_events, _ = reducer.load_events(old_a)
        original_rows, _, _ = reducer.reduce_events(original_events, cutoff_ms=100000)
        mutated = copy.deepcopy(original_events)
        for event in mutated:
            if event.get("eventKind") == "quiet_boundary":
                event["reserved"] = 1
        mutated_rows, _, mutated_summary = reducer.reduce_events(mutated, cutoff_ms=100000)
        sensitivity.update({
            "original_finish_io": original_rows[0].get("finish", {}).get("io"),
            "reserved_finish_io": mutated_rows[0].get("finish", {}).get("io"),
            "reserved_gaps": sorted(set(mutated_summary["gaps"])),
            "reserved_deterministic_eligibility_lost": not bool(
                mutated_rows[0].get("finish", {}).get("eligible")
                and isinstance(mutated_rows[0].get("finish", {}).get("io"), (int, float))
                and mutated_rows[0]["finish"]["io"] > 0),
        })
    return {
        "batch": "v1.4.3.1-evidence-cases",
        "schema": "adaptive-pi-v1.4.3.1-evidence-cases-1",
        "cases": results,
        "ts_evidence": ts_check(),
        "legacy_A_reserved_sensitivity": sensitivity,
        "online_requests": 0,
        "production_default_change": False,
    }


if __name__ == "__main__":
    import argparse
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--out", type=Path, required=True)
    args = ap.parse_args()
    result = build()
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(result, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(json.dumps({k: v.get("finish") for k, v in result["cases"].items()}, indent=2))
    print(result["legacy_A_reserved_sensitivity"])
