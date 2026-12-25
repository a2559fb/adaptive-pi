"""v1.5 Phase A admission checks across observer, SQLite, classifier, cycle and feedback."""
from __future__ import annotations

import argparse
import hashlib
import json
import subprocess
import tempfile
from pathlib import Path
from typing import Any

import v1432_admission
import v15_cycle

REPO = Path(__file__).resolve().parents[1]

NODE = r"""
import {OpportunityObserver} from './src/telemetry/opportunity.ts'
import {MemoryStore} from './src/memory/store.ts'
import {isVerificationCommand as isCheck} from './src/runtime/workspace-guard.ts'
import {computeWorkspaceIdentity} from './src/telemetry/verification.ts'
import {resolveRuntimePaths} from './src/runtime/paths.ts'
import {mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
const root=mkdtempSync(join(tmpdir(),'v15-admission-'))
const out={}
try {
  const runCycle=async(name,dispatches,maxEvents)=>{
    const cycleDir=join(root,name); mkdirSync(cycleDir,{mode:0o700})
    const o=new OpportunityObserver({cycleDir,cycleId:'trial',...(maxEvents?{maxEvents}:{})})
    const run=join(cycleDir,'runs',o.runId)
    const put=(seq,eventKind,x={})=>o.record({runId:o.runId,taskId:'toy',branchId:'root',seq,monotonicMs:seq,clockDomain:'mock',eventKind,...x})
    put(1,'task_open',{source:'mock',project:'p',model:'USTC/deepseek-flash',effort:'low',declaredChecks:[]})
    for(let j=0;j<dispatches;j++){
      const id='req'+j,keys={attemptId:id,inferenceSpanId:id,requestId:id,batchId:'b'+j}
      put(2*j+2,'dispatch',{...keys,model:'USTC/deepseek-flash',effort:'low',controlVersion:1})
      put(2*j+3,'settle',{...keys,usageSource:'message_end',status:'stop',usage:{inputTokens:2,outputTokens:1,cacheReadTokens:0,cacheWriteTokens:0,totalTokens:3}})
      if(j%10===9) await new Promise(r=>setImmediate(r))
    }
    put(2*dispatches+2,'task_terminal',{status:'pass'})
    await o.close()
    const c=JSON.parse(readFileSync(join(run,'close.json'),'utf8'))
    const lines=readFileSync(join(run,'events.jsonl'),'utf8').split('\n').filter(Boolean).length
    return {lines,closed:c.closed,dropped:c.dropped,written:c.written,high:o.stats().highWaterEvents}
  }
  out.long10k=await runCycle('long10k',4999)
  out.overspeed=await runCycle('overspeed',100,8)
  const cwd=join(root,'project'); mkdirSync(cwd)
  writeFileSync(join(cwd,'a.txt'),'a'); writeFileSync(join(cwd,'b.txt'),'b')
  const one=computeWorkspaceIdentity(cwd)
  writeFileSync(join(cwd,'a.txt'),'b')
  const two=computeWorkspaceIdentity(cwd)
  out.digest={changed:one.worktreeDigest!==two.worktreeDigest,limit:computeWorkspaceIdentity(cwd,{maxFiles:1}).digestComplete===false,
    hasMetrics:typeof one.scanMs==='number'&&typeof one.filesSeen==='number'&&typeof one.bytesRead==='number'}
  const commands=['npm test','pnpm test','echo npm test','cat test.py','git status','python3 -B smoke.py',
    'cat ledger.py && cat smoke.py','npm test && npm run lint','# npm test']
  out.commands=Object.fromEntries(commands.map(s=>[s,isCheck(s)]))
  const xdg=join(root,'xdg'); mkdirSync(xdg)
  const dailyEnv={HOME:xdg,XDG_CONFIG_HOME:join(xdg,'config'),XDG_DATA_HOME:join(xdg,'data'),
    XDG_STATE_HOME:join(xdg,'state'),XDG_CACHE_HOME:join(xdg,'cache'),ADAPTIVE_PI_MODE:'daily'}
  const paths=resolveRuntimePaths({cwd,env:dailyEnv,runId:'run:admit'})
  const inside=resolveRuntimePaths({cwd,env:{...dailyEnv,XDG_STATE_HOME:join(cwd,'state')},runId:'run:admit'})
  out.paths={safe:paths.safe,mode:paths.mode,
    external:['tracePath','memoryDbPath','artifactsDir','worktreesRoot'].every(k=>paths.paths[k].startsWith(xdg)),
    insideDetected:!inside.safe && inside.conflicts.some(c=>c.startsWith('runtime_path_inside_workspace:'))}
  const db=join(root,'memory.sqlite')
  const a=new MemoryStore(db),b=new MemoryStore(db)
  try {
    out.sqlite={busy_ms:b.db.prepare('PRAGMA busy_timeout').get().timeout}
    a.db.exec('BEGIN IMMEDIATE')
    try{b.db.exec('BEGIN IMMEDIATE');b.db.exec('ROLLBACK');out.sqlite.contended=false}
    catch(err){out.sqlite.contended=/locked|busy/i.test(err.message)}
    a.db.exec('ROLLBACK');b.db.exec('BEGIN IMMEDIATE');b.db.exec('ROLLBACK');out.sqlite.recovered=true
  } finally {a.db.close();b.db.close()}
  console.log(JSON.stringify(out))
} finally {rmSync(root,{recursive:true,force:true})}
"""


def python_cases() -> dict[str, bool]:
    tpl_path = REPO / "experiments/manifests/adaptive-pi-v1.5-field.yaml"
    tpl = v15_cycle.load_yaml(tpl_path)
    valid = v15_cycle.validate_template(tpl)["valid"]
    refused = not v15_cycle.prepare_start(tpl, project_binding="p", project_root="/tmp/p")["ready"]
    ready_tpl = json.loads(json.dumps(tpl))
    ready_tpl["scope"]["project_allowlist"] = ["p"]
    with tempfile.TemporaryDirectory(prefix="v15-admit-") as td:
        cycle = Path(td) / "cycle"
        started = v15_cycle.start_cycle(ready_tpl, cycle_dir=cycle, cycle_id="c1",
                                        project_binding="p", project_root="/tmp/project",
                                        template_path=tpl_path)["started"]
        states = []
        for i in range(20):
            got = v15_cycle.enroll_task(cycle, study_task_id=f"t{i:02}", project_binding="p",
                                        initial_resource="USTC/deepseek-flash", initial_effort="low")
            states.append(got["state"]["state"])
        extra = v15_cycle.enroll_task(cycle, study_task_id="t20", project_binding="p",
                                      initial_resource="USTC/deepseek-flash", initial_effort="low")
        duplicate = v15_cycle.enroll_task(cycle, study_task_id="t00", project_binding="p",
                                          initial_resource="USTC/deepseek-flash", initial_effort="low")
        manifest = json.loads((cycle / "manifest.json").read_text())
        from datetime import datetime, timedelta, timezone
        deadline_raw = str(manifest.get("cycle", {}).get("deadline_at") or manifest.get("deadline_at") or "")
        after_deadline = (
            datetime.fromisoformat(deadline_raw.replace("Z", "+00:00")) + timedelta(hours=1)
            if deadline_raw
            else datetime.now(timezone.utc) + timedelta(days=365)
        )
        expired = v15_cycle.cycle_state(manifest, now=after_deadline, accepted_tasks=1)["state"] == "expired"
        # Layered summary with sealed, idle, crash and missing enrollment.
        (cycle / "enrollment.jsonl").write_text("\n".join([
            json.dumps({"study_task_id": "tsealed"}), json.dumps({"study_task_id": "tcrash"}),
            json.dumps({"study_task_id": "tmissing"}),
        ]) + "\n")
        def write_run(rid, events, close=True):
            d = cycle / "runs" / rid; d.mkdir(parents=True)
            raw = "".join(json.dumps(e) + "\n" for e in events).encode()
            (d / "events.jsonl").write_bytes(raw)
            if close:
                (d / "close.json").write_text(json.dumps({
                    "closed": True, "complete": True, "runId": rid, "event_count": len(events),
                    "events_sha256": hashlib.sha256(raw).hexdigest(), "attempted": len(events),
                    "accepted": len(events), "written": len(events), "pending": 0, "dropped": 0, "errors": 0}))
        ev = [{"schemaVersion": "adaptive-pi-v1.4.3.1-events-1", "runId": "r1", "taskId": "tsealed",
               "branchId": "root", "seq": 1, "clockDomain": "mock", "monotonicMs": 1, "eventKind": "task_open",
               "source": "field_observation", "project": "p", "model": "USTC/deepseek-flash", "effort": "low", "declaredChecks": []},
              {"schemaVersion": "adaptive-pi-v1.4.3.1-events-1", "runId": "r1", "taskId": "tsealed",
               "branchId": "root", "seq": 2, "clockDomain": "mock", "monotonicMs": 2, "eventKind": "task_terminal", "status": "pass"}]
        write_run("r1", ev)
        idle = cycle / "runs" / "idle"; idle.mkdir(parents=True)
        (idle / "events.jsonl").write_bytes(b"")
        (idle / "close.json").write_text(json.dumps({
            "closed": True, "complete": True, "runId": "idle", "event_count": 0,
            "events_sha256": hashlib.sha256(b"").hexdigest(), "attempted": 0, "accepted": 0,
            "written": 0, "pending": 0, "dropped": 0, "errors": 0}))
        write_run("r2", [dict(ev[0], runId="r2", taskId="tcrash")], close=False)
        fb = cycle / "feedback"; fb.mkdir()
        (fb / "feedback.jsonl").write_text("\n".join([
            json.dumps({"feedbackId": "f1", "verdict": "good"}),
            json.dumps({"feedbackId": "f2", "verdict": "failed", "revoked": True, "supersedes": "f1"}),
        ]) + "\n")
        first = v15_cycle.summarize_cycle_v15(cycle)
        second = v15_cycle.summarize_cycle_v15(cycle)
        summary_ok = (first == second and first["verified_row_count"] == 1 and first["partial_row_count"] == 1
                      and first["idle_run_count"] == 1 and first["missing_enrollment"] == ["tmissing"]
                      and first["feedback"]["effective"] == 0 and first["feedback"]["revoked"] == 2)
    return {
        "daily.question": False,
        "field_template.valid_and_refuses_empty_allowlist": bool(valid and refused),
        "cycle.limits_20_and_expiry": bool(started and states[:19] == ["active"] * 19
                                          and states[19] == "draining" and not extra["enrolled"]
                                          and duplicate.get("duplicate") and expired),
        "cycle.layered_summary_feedback_idempotent": bool(summary_ok),
    }


def build(repo: Path | None = None) -> dict[str, Any]:
    repo = repo or REPO
    proc = subprocess.run(["node", "--input-type=module", "-e", NODE], cwd=repo,
                          capture_output=True, text=True, timeout=90)
    if proc.returncode:
        raise RuntimeError(proc.stderr[-2000:])
    node = json.loads(proc.stdout.strip().splitlines()[-1])
    py = python_cases()
    v1432 = v1432_admission.build(repo)
    cases = {
        "daily.runtime_paths_external_safe": node["paths"]["safe"] and node["paths"]["mode"] == "daily"
                                            and node["paths"]["external"] and node["paths"]["insideDetected"],
        "daily.template_and_refusal": py["field_template.valid_and_refuses_empty_allowlist"],
        "cycle.limits_20_and_expiry": py["cycle.limits_20_and_expiry"],
        "cycle.layered_summary_feedback_idempotent": py["cycle.layered_summary_feedback_idempotent"],
        "observer.long_10000": node["long10k"]["lines"] == 10000 and node["long10k"]["closed"] is True
                               and node["long10k"]["dropped"] == 0 and node["long10k"]["written"] == 10000,
        "observer.overspeed_fault_visible": node["overspeed"]["dropped"] > 0 and node["overspeed"]["closed"] is False
                                            and node["overspeed"]["lines"] == 8,
        "workspace.content_and_limit": node["digest"]["changed"] and node["digest"]["limit"] and node["digest"]["hasMetrics"],
        "exec.classifier_matrix": (
            node["commands"]["npm test"] and node["commands"]["pnpm test"]
            and not node["commands"]["echo npm test"] and not node["commands"]["cat test.py"]
            and not node["commands"]["git status"] and node["commands"]["python3 -B smoke.py"]
            and not node["commands"]["cat ledger.py && cat smoke.py"]
            and node["commands"]["npm test && npm run lint"] and not node["commands"]["# npm test"]),
        "sqlite.busy_timeout_and_recovery": node["sqlite"]["busy_ms"] == 50
                                            and node["sqlite"]["contended"] and node["sqlite"]["recovered"],
        "host.authorization_matrix": v1432["cases"].get("host.scope_matrix") is True,
        "host.unauthorized_zero_reads": v1432["cases"].get("host.unauthorized_zero_reads") is True,
        "runs.two_processes": v1432["cases"].get("run.two_processes") is True,
        "runs.crash_unsealed": v1432["cases"].get("run.crash_unsealed") is True,
    }
    return {
        "schema": "adaptive-pi-v1.5-admission-1",
        "test_only": True,
        "cases": cases,
        "passed": sum(1 for v in cases.values() if v is True),
        "total": len(cases),
        "diagnostics": {"sqlite": node["sqlite"], "observer": node["long10k"]},
        "online_requests": 0, "production_default_change": False,
    }


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--repo", type=Path, default=REPO)
    ap.add_argument("--out", type=Path, required=True)
    args = ap.parse_args()
    result = build(args.repo.resolve())
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(result, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(json.dumps(result, indent=2, ensure_ascii=False))
    raise SystemExit(0 if result["passed"] == result["total"] else 1)


if __name__ == "__main__":
    raise SystemExit(main())
