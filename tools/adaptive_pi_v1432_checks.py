#!/usr/bin/env python3
"""Offline counterexamples for Adaptive Pi 52cc197. Trusted checkout only.
Requires Python >=3.10, Node 24, tools and the original v1.4.3.1 mock A trace.
No installation, user sessions, production data or model calls. Run from repo root.
"""
from __future__ import annotations

import argparse
import contextlib
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
from unittest.mock import patch

sys.dont_write_bytecode = True
BASE = "52cc197cd6474e491edae323735803950c2d95d1"

NODE = r"""
import {OpportunityObserver} from './src/telemetry/opportunity.ts'
import {registerOpportunityHost} from './src/adapters/opportunity-host.ts'
import {mkdtempSync, readFileSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
const dir=mkdtempSync(join(tmpdir(),'pi-1432-'))
const result={}
try {
  // Compatibility file API must never combine multiple runs under one receipt.
  const path=join(dir,'only.jsonl'), receipt=path+'.close.json'
  for(let n=1;n<=2;n++){
    const o=new OpportunityObserver({path})
    const meta={taskId:'task'+n, runId:'run'+n, source:'mock',project:'toy'}
    o.record({...meta,eventKind:'task_open',seq:1})
    o.record({...meta,eventKind:'task_terminal',seq:2,status:'pass'})
    o.close(receipt)
    const c=JSON.parse(readFileSync(receipt,'utf8'))
    const events=readFileSync(path,'utf8').trim().split('\n').map(s=>JSON.parse(s))
    if(n===1) result['run.initial']=c.closed===true&&c.event_count===2&&events.length===2
    else {
      result['run.no_false_close']=!(c.closed===true&&events.length!==c.event_count)
      result['run.preserve_original']=events.length===2&&events.every(e=>e.runId==='run1')
    }
  }
  for (const kind of ['normal','late','denied','midchange']) {
    const hooks={},o=new OpportunityObserver()
    const state={sessionId:'s', projectId:'a', runtime:{
      getControlState:()=>({controlVersion:1,inTransition:false})}}
    const ctx={cwd:dir,sessionManager:{getSessionId:()=>'s'},
      model:{provider:'USTC',id:'deepseek-flash'}}
    registerOpportunityHost({on:(k,f)=>{(hooks[k]??=[]).push(f)}},
      {observer:o,source:'field_observation',allowedProjects:['a'],
       getState:()=>state,getEffort:()=>'low'})
    const emit=async (k,v={})=>{for(const f of hooks[k]??[]) await f(v,ctx)}
    const open=()=>emit('before_agent_start',{messageType:'user',prompt:'toy'})
    const send=async()=>{
      await emit('before_provider_headers')
      await emit('message_end',{message:{role:'assistant',stopReason:'stop',
        content:[],usage:{input:2,output:1,totalTokens:3}}})
    }
    await open();await send()
    if(kind!=='midchange') await emit('agent_settled',{aborted:false})
    if(kind==='denied'||kind==='midchange')state.projectId='b'
    if(kind==='denied'||kind==='normal')await open()
    await send()
    if(kind==='normal')await emit('agent_settled',{aborted:false})
    const ev=o.drain(),events=k=>ev.filter(e=>e.eventKind===k)
    if(kind==='normal') {
      const ids=events('task_open').map(e=>e.taskId)
      result['host.two_tasks']=new Set(ids).size===2&&ids.every(id=>
        ['dispatch','settle','task_terminal'].every(k=>events(k).filter(e=>e.taskId===id).length===1))
    } else {
      result['host.'+kind]=events('dispatch').length<=1&&events('settle').length<=1
    }
  }
  console.log(JSON.stringify(result))
} finally {rmSync(dir,{recursive:true,force:true})}
"""


def collect_negative(root, collect):
    """Inject missing captures, no timings and failed checks. Never create real archives."""
    with tempfile.TemporaryDirectory(prefix="v1432-negative-") as td:
        p = Path(td)
        fail = p / "failed.json"
        fail.write_text(json.dumps(dict(mode="fixed",passed=13,total=44,
            results=[dict(name=f"negative_{i}",ok=i<13) for i in range(44)])))
        # A GitHub file mirror may not have .git. Stub only the HEAD read,
        # only inside this synthetic negative test. Never use this as real provenance.
        original = subprocess.check_output
        def head(cmd, *args, **kwargs):
            if cmd == ["git","rev-parse","HEAD"]:
                return BASE if kwargs.get("text") else BASE.encode()
            return original(cmd,*args,**kwargs)
        out = p/"out"
        with patch.object(subprocess,"check_output",head),contextlib.redirect_stdout(io.StringIO()):
            collect.build(p/"no-capture",p/"no-timing",out,fixed_result=fail)
        decision=json.loads((out/"decision.json").read_text())
        status=decision["engineering_status"]
        for key in ("basic_host_loop","field_ready","formal_gate_verified"):
            value=status[key]
            if value not in ("pass","fail","blocked","unknown","not_verified","not_run"):
                raise ValueError(f"unrecognized engineering status: {key}={value}")
            yield "collector."+key+"_not_pass",value!="pass",False,True
        b=out/"baseline.json"
        empty=json.loads(b.read_text()).get("result") if b.exists() else None
        yield "collector.no_fallback_success",not (
            isinstance(empty,dict) and empty.get("passed")==44 and not empty.get("results")),False,True


def cf_cases(root, reducer):
    path=root/"experiments/data/v1.4.3.1/observer-integration/events/A.raw.jsonl"
    def case(mode):
        events=[json.loads(line) for line in path.read_text().splitlines() if line.strip()]
        if len(events)!=26 or [e["seq"] for e in events if e["eventKind"]=="check"]!=[10,21]:
            raise ValueError("expected the original 26-event A capture")
        if mode!="A0":
            events[4].update(material=True,beforeDigest="0"*64)
            events[9].update(baselineFailed=False,environmentComplete=True,
                dependencyScopeComplete=True,artifactMutatedDuringCheck=False,
                failureKind="implementation_failure",feedbackAvailable=True)
        if mode=="environment_then_impl":
            events[9]["failureKind"]="environment_failure"
            events[20].update(outcome="fail",failureKind="implementation_failure",feedbackAvailable=True)
            events[21]["status"]="failed"
        if mode not in ("A0","repaired","environment_then_impl","late_restore"):
            events=events[:12]+events[-3:]
        if mode=="missing_checker":events[9].pop("checkerDigest")
        if mode=="missing_baseline":events[9].pop("baselineFailed")
        if mode=="baseline_failed":events[9]["baselineFailed"]=True
        if mode=="no_feedback":events[9]["feedbackAvailable"]=False
        if mode=="invalidated":events[9]["artifactMutatedDuringCheck"]=True
        if mode=="no_exec":events[9]["executed"]=False
        if mode=="environment":events[9]["failureKind"]="environment_failure"
        if mode=="first_pass":
            events[9].update(outcome="pass",failureKind=None)
            events[10].update(status="completed")
        if mode=="late_restore":
            events=events[:17]+events[-3:]
        if mode in ("prior_restore","matched_restore","late_restore"):
            i={"prior_restore":5,"matched_restore":11,"late_restore":16}[mode]
            events[i].update(restoreKnown=True,canFork=True,budgetTailKnown=True)
        if mode=="denied_restore":events[11].update(restoreKnown=True,canFork=False)
        for i,e in enumerate(events,1):
            e.update(seq=i,monotonicMs=i*100)
        rows,_,_=reducer.reduce_events(events,cutoff_ms=100000)
        if len(rows)!=1:raise ValueError("reducer lost a mock task")
        return rows[0]
    for name,before,after in [
        ("A0","no","no"),("prefix","yes","yes"),("repaired","unknown","yes"),
        ("environment_then_impl","yes","no"),("environment","no","no"),
        ("missing_checker","yes","unknown"),("baseline_failed","yes","no"),
        ("missing_baseline","yes","unknown"),("invalidated","yes","unknown"),
        ("no_exec","unknown","unknown"),("first_pass","no","no"),
        ("no_feedback","unknown","unknown")]:
        yield "cf."+name,case(name)["cf_candidate"],before,after
    for name,before,after in [
        ("prior_restore","yes","unknown"),("matched_restore","yes","yes"),
        ("denied_restore","unknown","no"),("late_restore","yes","unknown")]:
        yield "restore."+name,case(name)["cf_recoverable"],before,after


def probes(root):
    sys.path.insert(0,str(root/"tools"))
    import v142_reduce
    import v1431_collect
    yield from collect_negative(root,v1431_collect)
    yield from cf_cases(root,v142_reduce)
    proc=subprocess.run(["node","--input-type=module","-e",NODE],cwd=root,
                        text=True,capture_output=True,timeout=45)
    if proc.returncode:
        raise RuntimeError(proc.stderr)
    host=json.loads(proc.stdout.strip().splitlines()[-1])
    for name in ("run.initial","run.no_false_close","run.preserve_original",
                 "host.two_tasks","host.late","host.denied","host.midchange"):
        yield name,host[name],name in ("run.initial","host.two_tasks"),True


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo",type=Path,default=Path.cwd())
    parser.add_argument("--expect",choices=["baseline","fixed"],required=True)
    parser.add_argument("--json",action="store_true")
    args=parser.parse_args()
    checks=[]
    try:
        for name,actual,old,new in probes(args.repo.resolve()):
            target=old if args.expect=="baseline" else new
            ok=type(actual) is type(target) and actual==target
            checks.append(dict(name=name,actual=actual,expected=target,ok=ok))
            if not args.json:print("OK" if ok else "DIFF",name,actual,"expected",target)
        if len(checks)!=27 or len({x['name'] for x in checks})!=27:
            raise RuntimeError("incomplete test inventory")
    except Exception as exc:
        print(f"probe error: {exc}",file=sys.stderr)
        return 2
    n=sum(c["ok"] for c in checks)
    if args.json:
        print(json.dumps(dict(mode=args.expect,passed=n,total=len(checks),results=checks,
                              synthetic_only=True),indent=2))
    else:print(f"{args.expect}: {n}/{len(checks)} matched")
    return int(n!=len(checks))

if __name__=="__main__":
    raise SystemExit(main())
