#!/usr/bin/env python3
"""Adaptive Pi v1.4.3 offline regression probes, Python 3.10+ and Node 24.
Run against a trusted checkout. Uses toy data and local modules only.
The compatibility interface follows d2f9df0. No real sessions or providers.
"""
import argparse
import json
from pathlib import Path
import subprocess
import sys

sys.dont_write_bytecode = True
ASTRA = "openai-codex/gpt-6.3-astra"
FLASH = "USTC/deepseek-flash"


def trace(i, mode):
    task = f"t{i:02}"
    model = FLASH if mode == "flash" else ASTRA
    effort = "high" if mode == "high" else "low"
    events = []

    def add(kind, **extra):
        seq = len(events) + 1
        events.append(dict(schemaVersion="adaptive-pi-v1.4.2-events-1", runId="toy",
                           taskId=task, branchId="root", clockDomain="mock", seq=seq,
                           monotonicMs=seq*100, eventKind=kind, completeness="complete",
                           sourceRef=f"{task}-{seq}", **extra))

    def request(suffix, resource, n):
        rid = task + suffix
        add("dispatch", attemptId=rid, inferenceSpanId=rid, model=resource,
            effort=effort, controlVersion=1)
        add("settle", attemptId=rid, inferenceSpanId=rid, usageSource="message_end",
            usage=dict(inputTokens=n-10, outputTokens=10, cacheReadTokens=0,
                       cacheWriteTokens=0, totalTokens=n))
        return rid

    add("task_open", sessionId=task, project=f"p{i%2}", family="daily", risk="normal",
        model=model, effort=effort, declaredChecks=["ci"], authorized=True)
    rid = request("-first", model, 40)
    add("action_start", toolCallId=task+"-edit", tool="edit")
    add("action_end", toolCallId=task+"-edit", tool="edit", requestId=rid,
        material=True, path="file-1", beforeDigest="v0", afterDigest="v1", executed=True)
    check = dict(criterion="ci", executed=True, complete=True, declaredRequired=True)
    if mode != "no_digests":
        check.update(artifactDigest="v1", checkerDigest="c1")
    if mode == "completion_only":
        check.update(status="completed")
    else:
        check.update(outcome="pass")
    add("check", **check)
    add("quiet_boundary", reserved=int(mode == "reserved"), controlStable=mode != "unstable",
        pendingWrites=0, childrenActive=0)
    request("-last", FLASH if mode == "mixed" else model, 60)
    if mode != "open":
        add("task_terminal", status="pass")
    return events


def probes(p, r):
    modes = ["control", "flash", "high", "mixed", "completion_only", "no_digests",
             "reserved", "unstable", "open"]
    for mode in modes:
        ids = [f"t{i:02}" for i in range(20)]
        events = [e for i in range(20) for e in trace(i, mode)]
        rows, reports, summary = r.reduce_events(events, cutoff_ms=5000)
        # Intentionally submit all IDs. The formal gate must reject unsuitable data.
        cov = r.formal_coverage(rows, registered_task_ids=ids, manifest_sha256=p.file_sha256(p.MANIFEST),
                                events=events, gaps=summary["gaps"])
        d = p.profile_tasks(rows, coverage=cov, incidents=summary["incidents"])["decision"]["decision"]
        row = rows[0]
        if mode == "control":
            yield "control_usage", row["strong_io"], 100, 100
            yield "control_finish_amount", row["finish"]["io"], 60, 60
            yield "pure_calculation", p.decide_routes(rows)["decision"], "FINISH", "FINISH"
            # The fixture lacks an independently frozen prospective registry.
            yield "synthetic_not_formal", d, "FINISH", "HOLD_DATA"
        if mode in ("flash", "high"):
            yield mode+"_primary", row["primary_queue"], True, False
        if mode in ("flash", "mixed"):
            yield mode+"_strong_io", row["strong_io"], 100, 0 if mode == "flash" else 40
        if mode in ("completion_only","no_digests","reserved","unstable"):
            finish = row.get("finish") or {}
            amount = finish.get("io")
            lo = amount[0] if isinstance(amount, list) and amount else amount
            proven = bool(finish.get("eligible") and isinstance(lo, (float, int)) and lo > 0)
            yield mode+"_positive_finish", proven, True, False
        if mode != "control":
            yield mode+"_formal", d, "FINISH", "HOLD_DATA"


NODE = r"""
import {OpportunityObserver} from "./src/telemetry/opportunity.ts"
import {assessScopedPublicCheck} from "./src/state/research-evidence.ts"
const viewer={allowed:true,scope:"t"}
const record={id:"check",scope:"t",criterion:"ci",executed:true,outcome:"pass",
  artifactDigest:"v1",checkerDigest:"c1",dependencyPaths:["file"],
  dependencyDigests:{file:"f"},dependencyScopeComplete:true,environmentComplete:true,
  digestComplete:true}
const ws={scope:"t",files:{file:{digest:"f"}},changedFiles:[],digestComplete:true,worktreeDigest:"v1"}
const o=new OpportunityObserver({maxEvents:1})
o.record({taskId:"t",eventKind:"action_end",path:"/tmp/FAKE_PATH_143",
          writes:[{content:"FAKE_BODY_143"}],prompt:"FAKE_PROMPT_143"})
const serialized=JSON.stringify(o.drain())
console.log(JSON.stringify([
 ["current_checker_unknown",assessScopedPublicCheck(viewer,record,ws)?.status,"current","unknown"],
 ["known_checker",assessScopedPublicCheck(viewer,record,{...ws,checkerDigest:"c1"})?.status,"current","current"],
 ["revoked",assessScopedPublicCheck({...viewer,allowed:false},record,ws)===undefined,true,true],
 ["raw_path",serialized.includes("FAKE_PATH_143"),true,false],
 ["nested_body",serialized.includes("FAKE_BODY_143"),true,false],
 ["prompt",serialized.includes("FAKE_PROMPT_143"),false,false]
]))
"""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", default=".", type=Path)
    parser.add_argument("--expect", choices=["baseline", "fixed"], default="fixed")
    args = parser.parse_args()
    root = args.repo.resolve()
    sys.path.insert(0, str(root/"tools"))
    import v142_reduce as r
    import v14_profile as p
    cases = list(probes(p, r))
    out = subprocess.check_output(["node", "--input-type=module", "-e", NODE], cwd=root, text=True)
    cases.extend(json.loads(out))
    bad = 0
    for key, got, before, after in cases:
        expected = before if args.expect == "baseline" else after
        ok = type(got) is type(expected) and got == expected
        bad += int(not ok)
        print("OK" if ok else "DIFF", key, "got", got, "expected", expected)
    print(args.expect, f"{len(cases)-bad}/{len(cases)} matched")
    return int(bool(bad))


if __name__ == "__main__":
    raise SystemExit(main())
