"""Independent v1.4.3.2 admission checks: P2 prefix/boundary, P3 cross-process
sealing, and P4 host scope/authorization matrix. Synthetic only, no providers."""
from __future__ import annotations

import argparse
import copy
import json
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

import v142_reduce as reducer
import v1432_cycle

REPO = Path(__file__).resolve().parents[1]


def _raw_a_events(repo: Path) -> list[dict[str, Any]]:
    path = repo / "experiments/data/v1.4.3.1/observer-integration/events/A.raw.jsonl"
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def _prep_a(events: list[dict[str, Any]], mode: str) -> list[dict[str, Any]]:
    data = copy.deepcopy(events)
    if mode != "A0":
        data[4].update(material=True, beforeDigest="0" * 64)
        data[9].update(baselineFailed=False, environmentComplete=True,
                       dependencyScopeComplete=True, artifactMutatedDuringCheck=False,
                       failureKind="implementation_failure", feedbackAvailable=True)
    if mode in ("prefix", "repair", "later_failure"):
        if mode == "prefix":
            data = data[:12] + data[-3:]
        elif mode == "later_failure":
            data[20].update(outcome="fail", failureKind="implementation_failure")
            data[21]["status"] = "failed"
    if mode == "matched_restore":
        data = data[:12] + data[-3:]
        data[11].update(restoreKnown=True, canFork=True, budgetTailKnown=True)
    elif mode == "prior_restore":
        data = data[:12] + data[-3:]
        data[5].update(restoreKnown=True, canFork=True, budgetTailKnown=True)
    elif mode == "denied_restore":
        data = data[:12] + data[-3:]
        data[11].update(restoreKnown=True, canFork=False)
    elif mode == "late_restore":
        data = data[:17] + data[-3:]
        data[16].update(restoreKnown=True, canFork=True, budgetTailKnown=True)
    elif mode == "missing_checker":
        data = data[:12] + data[-3:]
        data[9].pop("checkerDigest")
    elif mode == "environment_then_impl":
        data[9]["failureKind"] = "environment_failure"
        data[20].update(outcome="fail", failureKind="implementation_failure", feedbackAvailable=True)
        data[21]["status"] = "failed"
    for i, event in enumerate(data, 1):
        event.update(seq=i, monotonicMs=i * 100)
    return data


def _cf(repo: Path, mode: str) -> dict[str, Any]:
    rows, _, _ = reducer.reduce_events(_prep_a(_raw_a_events(repo), mode), cutoff_ms=100000)
    return rows[0]


def check_cf_prefix(repo: Path) -> bool:
    fields = ("first_failure_observed", "first_failure_before_first_edit",
              "cf_candidate", "cf_recoverable")
    values = []
    for mode in ("prefix", "repair", "later_failure"):
        row = _cf(repo, mode)
        values.append(tuple(row.get(k) for k in fields))
    return len(set(values)) == 1 and values[0] == ("yes", False, "yes", "unknown")


def check_cf_locked(repo: Path) -> bool:
    row_missing = _cf(repo, "missing_checker")
    row_env = _cf(repo, "environment_then_impl")
    row_prefix = _cf(repo, "prefix")
    return (row_missing.get("cf_candidate") == "unknown"
            and row_env.get("cf_candidate") == "no"
            and row_prefix.get("cf_candidate") == "yes")


def check_cf_restore(repo: Path) -> bool:
    return (_cf(repo, "prior_restore").get("cf_recoverable") == "unknown"
            and _cf(repo, "matched_restore").get("cf_recoverable") == "yes"
            and _cf(repo, "denied_restore").get("cf_recoverable") == "no"
            and _cf(repo, "late_restore").get("cf_recoverable") == "unknown")


NODE_RUN = r"""
import {OpportunityObserver} from './src/telemetry/opportunity.ts'
const [mode, target, runId] = process.argv.slice(1)
const o = (mode === 'cycle' || mode === 'crash')
  ? new OpportunityObserver({cycleDir: target, runId})
  : new OpportunityObserver({path: target, runId})
o.record({taskId:'t', runId, eventKind:'task_open', seq:1, source:'mock', project:'toy'})
o.record({taskId:'t', runId, eventKind:'task_terminal', seq:2, status:'pass'})
if (mode === 'crash') { o.flush(); process.exit(0) }
const first = o.close()
const second = o.close()
console.log(JSON.stringify({first, second, stats:o.stats(), path:o.eventsPath, close:o.closePath}))
"""


def _run_node(args: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(["node", "--input-type=module", "-e", NODE_RUN, *args],
                          cwd=cwd, capture_output=True, text=True, timeout=30)


def check_two_processes(repo: Path) -> bool:
    with tempfile.TemporaryDirectory(prefix="v1432-procs-") as td:
        cycle = Path(td) / "cycle"
        p1 = subprocess.Popen(["node", "--input-type=module", "-e", NODE_RUN, "cycle", str(cycle), "runA"],
                              cwd=repo, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        p2 = subprocess.Popen(["node", "--input-type=module", "-e", NODE_RUN, "cycle", str(cycle), "runB"],
                              cwd=repo, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        out1, err1 = p1.communicate(timeout=30)
        out2, err2 = p2.communicate(timeout=30)
        if p1.returncode or p2.returncode:
            return False
        summary = v1432_cycle.summarize_cycle(cycle)
        files_ok = all((cycle / "runs" / rid / "events.jsonl").is_file() and
                       len((cycle / "runs" / rid / "events.jsonl").read_text().splitlines()) == 2
                       for rid in ("runA", "runB"))
        return bool(files_ok and summary["run_count"] == 2 and summary["sealed_run_count"] == 2
                    and summary["event_count_total"] == 4 and summary["row_count"] == 2)


def check_restart_summary_idempotent(repo: Path) -> bool:
    with tempfile.TemporaryDirectory(prefix="v1432-restart-") as td:
        cycle = Path(td) / "cycle"
        for rid in ("run1", "run2"):
            proc = _run_node(["cycle", str(cycle), rid], repo)
            if proc.returncode:
                return False
        first = v1432_cycle.summarize_cycle(cycle)
        second = v1432_cycle.summarize_cycle(cycle)
        # A later restart adds a new run without changing sealed prior receipts.
        proc = _run_node(["cycle", str(cycle), "run3"], repo)
        third = v1432_cycle.summarize_cycle(cycle)
        return bool(first == second and first["run_count"] == 2 and first["event_count_total"] == 4
                    and proc.returncode == 0 and third["run_count"] == 3
                    and third["sealed_run_count"] == 3 and third["event_count_total"] == 6)


def check_crash_unsealed(repo: Path) -> bool:
    with tempfile.TemporaryDirectory(prefix="v1432-crash-") as td:
        cycle = Path(td) / "cycle"
        good = _run_node(["cycle", str(cycle), "normal"], repo)
        crash_script = NODE_RUN.replace("if (mode === 'crash') { o.flush(); process.exit(0) }",
                                        "if (mode === 'crash') { o.flush(); process.exit(0) }")
        bad = subprocess.run(["node", "--input-type=module", "-e", crash_script,
                              "crash", str(cycle), "crashed"], cwd=repo,
                             capture_output=True, text=True, timeout=30)
        summary = v1432_cycle.summarize_cycle(cycle)
        crashed = next((r for r in summary["runs"] if r["runId"] == "crashed"), None)
        normal = next((r for r in summary["runs"] if r["runId"] == "normal"), None)
        return bool(good.returncode == 0 and bad.returncode == 0 and summary["run_count"] == 2
                    and normal and normal["sealed"] is True
                    and crashed and crashed["sealed"] is False
                    and "missing_close_receipt" in crashed["reasons"]
                    and summary["unsealed_run_count"] == 1 and summary["sealed_run_count"] == 1)


def check_repeated_close(repo: Path) -> bool:
    with tempfile.TemporaryDirectory(prefix="v1432-close-") as td:
        target = Path(td) / "legacy.jsonl"
        proc = _run_node(["legacy", str(target), "run1"], repo)
        if proc.returncode:
            return False
        got = json.loads(proc.stdout.strip().splitlines()[-1])
        receipt_path = Path(str(target) + ".close.json")
        if not receipt_path.is_file():
            return False
        receipt = json.loads(receipt_path.read_text())
        lines = target.read_text().splitlines()
        return bool(got["first"] is True and got["second"] is True
                    and receipt["closed"] is True and receipt["event_count"] == 2
                    and len(lines) == 2)


NODE_HOST = r"""
import {OpportunityObserver} from './src/telemetry/opportunity.ts'
import {registerOpportunityHost} from './src/adapters/opportunity-host.ts'
import {mkdtempSync, rmSync, writeFileSync, readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

async function makeHost(dir, allowed, source='field_observation') {
  const hooks={}, o=new OpportunityObserver()
  const state={sessionId:'s', projectId:'a', runtime:{
    getControlState:()=>({controlVersion:1,inTransition:false})}}
  const ctx={cwd:dir, sessionManager:{getSessionId:()=>'s'},
    model:{provider:'USTC',id:'deepseek-flash'}}
  registerOpportunityHost({on:(k,f)=>{(hooks[k]??=[]).push(f)}},
    {observer:o,source,allowedProjects:allowed,getState:()=>state,getEffort:()=>'low'})
  const emit=async (k,v={})=>{for(const f of hooks[k]??[]) await f(v,ctx)}
  return {o,state,ctx,emit,open:()=>emit('before_agent_start',{messageType:'user',prompt:'toy'}),
    send:async()=>{await emit('before_provider_headers');
      await emit('message_end',{message:{role:'assistant',stopReason:'stop',content:[],
        usage:{input:2,output:1,totalTokens:3}}})}}
}
async function scopeMatrix() {
  const dir=mkdtempSync(join(tmpdir(),'v1432-scope-'))
  try {
    const h=await makeHost(dir,['a'])
    await h.open(); await h.send(); await h.emit('agent_settled',{aborted:false})
    h.o.drain() // discard first normal task before late-event check
    await h.send() // late event after close
    const afterLate=JSON.stringify(h.o.drain())
    await h.open(); h.state.projectId='b'
    await h.send() // denied project after close
    const afterDenied=JSON.stringify(h.o.drain())
    // Allowed A and B both authorized; project switch without new intake must quarantine A.
    const h2=await makeHost(dir,['a','b'])
    await h2.open(); await h2.send()
    h2.state.projectId='b'
    await h2.send() // mid-task scope change, no new intake
    const evMid=h2.o.drain()
    const midQuarantined=evMid.filter(e=>e.eventKind==='dispatch').length===1
      && evMid.some(e=>e.gapReason==='authorization_scope_changed')
    await h2.open(); await h2.send(); await h2.emit('agent_settled',{aborted:false})
    const evNew=h2.o.drain()
    const newProjectTask=evNew.filter(e=>e.eventKind==='task_open').length===1
      && evNew.filter(e=>e.eventKind==='dispatch').length===1
    // Same project ID but root changed must not reuse or read the new root.
    const dir2=mkdtempSync(join(tmpdir(),'v1432-root-'))
    try {
      const h3=await makeHost(dir,['a'])
      await h3.open(); await h3.send()
      h3.ctx.cwd=dir2
      await h3.send()
      const evRoot=h3.o.drain()
      const rootQuarantined=evRoot.filter(e=>e.eventKind==='dispatch').length===1
        && evRoot.some(e=>e.gapReason==='authorization_scope_changed')
      const lateOk=!afterLate.includes('"eventKind":"dispatch"') && !afterLate.includes('"eventKind":"settle"')
      const deniedOk=!afterDenied.includes('"eventKind":"dispatch"')
      return {ok:lateOk&&deniedOk&&midQuarantined&&newProjectTask&&rootQuarantined,
        detail:{lateOk,deniedOk,midQuarantined,newProjectTask,rootQuarantined}}
    } finally {rmSync(dir2,{recursive:true,force:true})}
  } finally {rmSync(dir,{recursive:true,force:true})}
}
async function zeroReads() {
  const dir=mkdtempSync(join(tmpdir(),'v1432-auth-'))
  const outside=join(dir,'..','v1432-outside-'+Math.random().toString(16).slice(2)+'.txt')
  try {
    writeFileSync(outside,'OUTSIDE_SECRET_BODY')
    const h=await makeHost(dir,['a'])
    await h.open(); await h.send()
    const a={toolCallId:'call1',toolName:'write',args:{path:'../'+outside.split('/').pop()}}
    await h.emit('tool_execution_start',a)
    await h.emit('tool_execution_end',{...a,durationMs:1,isError:false})
    const ev=h.o.drain()
    const encoded=JSON.stringify(ev)
    const deniedEvent=ev.find(e=>e.eventKind==='action_end')
    const noLeak=!encoded.includes('OUTSIDE_SECRET_BODY')&&!encoded.includes(outside.split('/').pop())
    const flagged=Boolean(deniedEvent && deniedEvent.materialUnknown===true && deniedEvent.untracked===true)
    const unchanged=readFileSync(outside,'utf8')==='OUTSIDE_SECRET_BODY'
    return {ok:noLeak&&flagged&&unchanged, detail:{noLeak,flagged,unchanged}}
  } finally {
    try { rmSync(outside,{force:true}) } catch {}
    rmSync(dir,{recursive:true,force:true})
  }
}
const scope=await scopeMatrix(), reads=await zeroReads()
console.log(JSON.stringify({scope, reads}))
"""


def check_host_matrix(repo: Path) -> tuple[bool, bool]:
    proc = subprocess.run(["node", "--input-type=module", "-e", NODE_HOST], cwd=repo,
                          capture_output=True, text=True, timeout=45)
    if proc.returncode:
        return False, False
    got = json.loads(proc.stdout.strip().splitlines()[-1])
    return bool(got.get("scope", {}).get("ok")), bool(got.get("reads", {}).get("ok"))


def build(repo: Path | None = None) -> dict[str, Any]:
    repo = repo or REPO
    scope_ok, reads_ok = check_host_matrix(repo)
    cases = {
        "cf_prefix_invariant": check_cf_prefix(repo),
        "cf_first_check_locked": check_cf_locked(repo),
        "cf_restore_boundary_locked": check_cf_restore(repo),
        "run.two_processes": check_two_processes(repo),
        "run.restart_summary_idempotent": check_restart_summary_idempotent(repo),
        "run.crash_unsealed": check_crash_unsealed(repo),
        "run.repeated_close": check_repeated_close(repo),
        "host.scope_matrix": scope_ok,
        "host.unauthorized_zero_reads": reads_ok,
    }
    return {
        "schema": "adaptive-pi-v1.4.3.2-admission-1",
        "test_only": True,
        "cases": cases,
        "passed": sum(1 for v in cases.values() if v is True),
        "total": len(cases),
        "online_requests": 0,
        "production_default_change": False,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=REPO)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    result = build(args.repo.resolve())
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(result, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(json.dumps(result, indent=2, ensure_ascii=False))
    raise SystemExit(0 if result["passed"] == result["total"] else 1)


if __name__ == "__main__":
    raise SystemExit(main())
