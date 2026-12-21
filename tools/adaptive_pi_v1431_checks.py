#!/usr/bin/env python3
"""Offline d1242c9 reproducer and v1.4.3.1 regression floor.
Use on a trusted checkout only. Loads project code and a synthetic trace builder.
Requires Python 3.10+, Node 24. No real project, session or provider is opened.
"""
import argparse
import copy
import json
from pathlib import Path
import subprocess
import sys

sys.dont_write_bytecode = True

NODE = r"""
import {mkdtempSync, writeFileSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {registerOpportunityHost} from './src/adapters/opportunity-host.ts'
import {OpportunityObserver} from './src/telemetry/opportunity.ts'
const cwd=mkdtempSync(join(tmpdir(),'v1431-probe-'))
try {
  const privateId='private/project/ci'
  writeFileSync(join(cwd,'.adaptive-pi-checks.json'), JSON.stringify({
    checks:[{id:privateId,commandPattern:'^npm test$'}]
  }))
  const hooks={}, observer=new OpportunityObserver()
  const ctx={cwd,sessionManager:{getSessionId:()=>'s1'},
    model:{id:'gpt-6.3-astra',provider:'openai-codex'}}
  const state={sessionId:'s1',projectId:'probe',runtime:{
    getControlState:()=>({controlVersion:1,inTransition:false})}}
  registerOpportunityHost({on:(name,fn)=>{(hooks[name]??=[]).push(fn)}},{
    observer,getState:()=>state,getEffort:()=>'low',source:'mock'})
  async function emit(name,event) {
    for(const fn of (hooks[name]??[])) await fn(event,ctx)
  }
  async function request(n,tool) {
    state.rootMeter={spanId:'span'+n}
    await emit('before_provider_headers',{})
    const call={type:'toolCall',id:'call1',name:'bash',arguments:{command:'npm test'}}
    const message={role:'assistant',stopReason:tool?'toolUse':'stop',
      content:tool?[call]:[],usage:{input:20,output:10,totalTokens:30}}
    state.lastAssistant=message
    await emit('message_end',{message})
  }
  for (let turn=1;turn<=2;turn++) {
    await emit('before_agent_start',{messageType:'user',prompt:'synthetic '+turn})
    if(turn===1) {
      await request(1,true)
      const a={toolCallId:'call1',toolName:'bash',args:{command:'npm test'}}
      await emit('tool_execution_start',a)
      await emit('tool_result',{...a,input:a.args,isError:false,content:[]})
      await emit('tool_execution_end',{...a,durationMs:1,isError:false})
    }
    await request(turn+1,false)
    await emit('agent_settled',{aborted:false})
  }
  const ev=observer.drain(), of=k=>ev.filter(e=>e.eventKind===k)
  const opens=of('task_open'),ends=of('task_terminal'),actions=of('action_end')
  const decl=opens[0]?.declaredChecks,check=of('check')[0]
  const ids=opens.map(x=>x.taskId)
  const small=new OpportunityObserver({maxEvents:1})
  for (let i=1;i<=3;i++) small.record({taskId:'overflow',seq:i,eventKind:'dispatch'})
  const s=small.stats()
  console.log(JSON.stringify({
    'host.open_count':opens.length,
    'host.terminal_count':ends.length,
    'host.distinct_tasks':new Set(ids).size,
    'host.one_terminal_each':ids.length===2 && ids.every(id=>ends.filter(t=>t.taskId===id).length===1),
    'host.no_raw_check':!JSON.stringify(ev).includes(privateId),
    'host.declaration_matches':Boolean(check?.criterion&&decl?.includes(check.criterion)),
    'host.action_associated':actions.length===1 && Boolean(actions[0].requestId && actions[0].batchId),
    'host.drop_counter':s.dropped
  }))
} finally {rmSync(cwd,{recursive:true,force:true})}
"""


def make_events(trace, case):
    events = []
    for i in range(20):
        e = copy.deepcopy(trace(i, "control"))
        e[0]["source"] = "prospective"  # Deliberate test only, no real registration.
        assert [x["eventKind"] for x in e] == [
            "task_open","dispatch","settle","action_start","action_end","check",
            "quiet_boundary","dispatch","settle","task_terminal"]
        if case == "fail":
            e.insert(6, dict(e[5], outcome="fail"))
        elif case in ("edit", "noop"):
            e[6:6] = [dict(e[3], toolCallId="edit2"), dict(e[4], toolCallId="edit2",
                beforeDigest="v1", afterDigest="v2" if case=="edit" else "v1", material=case=="edit")]
        elif case == "artifact":
            e.insert(6, dict(e[4], eventKind="artifact_change", beforeDigest="v1", afterDigest="v2"))
        elif case in ("reserved", "unstable", "pending", "child", "quiet"):
            e[6].update({"reserved":{"reserved":1}, "unstable":{"controlStable":False},
                         "pending":{"pendingWrites":1},"child":{"childrenActive":1},"quiet":{}}[case])
            # Mirror host A ordering: start, check, end, explicit host boundary.
            e.insert(6, dict(e[4], tool="bash", toolCallId="ci", material=False, status="completed"))
            e.insert(5, dict(e[3], tool="bash", toolCallId="ci"))
        elif case == "followup":
            e[-1]["status"] = "failed"
            e.append(dict(e[-1], status="pass"))
        elif case == "effort":
            e[7]["effort"] = "high"
        elif case == "seq_hole":
            pass
        elif case == "forged_check":
            e[5]["criterion"] = "other"
        elif case != "control":
            raise ValueError(case)
        for j, x in enumerate(e, 1):
            x.update(seq=j+int(case=="seq_hole" and j>=7),monotonicMs=100*j)
        events.extend(e)
    return events


def probes(root):
    sys.path.insert(0, str(root/"tools"))
    import v14_profile as p
    import v142_reduce as r
    from adaptive_pi_v143_checks import trace

    def reduced(case):
        events=make_events(trace,case)
        rows,_,summary=r.reduce_events(events,cutoff_ms=5000)
        assert len(rows)==20, (case,len(rows))
        cov=r.formal_coverage(rows,registered_task_ids=[f"t{i:02}" for i in range(20)],
            manifest_sha256=p.file_sha256(p.MANIFEST),events=events,
            frozen=True,registry_reconciled=True,registration_ledger_id="probe-no-independent-ledger",
            gaps=summary["gaps"])
        return rows,cov,summary

    def decide(rows,cov):
        return p.profile_tasks(rows,coverage=cov)["decision"]["decision"]

    rows,cov,_=reduced("control")
    yield "positive.pure_control",p.decide_routes(rows)["decision"],"FINISH","FINISH"
    yield "positive.strong_total",sum(x["strong_io"] for x in rows),2000,2000
    yield "positive.finish_total",sum(x["finish"]["io"] for x in rows),1200,1200
    for mode in ("flash","high","mixed"):
        ev=[x for i in range(20) for x in trace(i,mode)]
        data,_,_=r.reduce_events(ev,cutoff_ms=5000)
        totals=[sum(x[k] for x in data) for k in ("strong_io","flash_io")]
        wanted={"flash":[0,2000],"high":[2000,0],"mixed":[800,1200]}[mode]
        yield "positive."+mode,totals,wanted,wanted
    for key,patch in {
        "self_asserted":{}, "no_ledger":{"registration_ledger_id":None},
        "tail_gap":{"gaps":["missing_tail"]}, "bad_manifest":{"manifest_sha256":"x"},
        "no_event_hash":{"events_sha256":None}, "bad_version":{"reducer_version":"unknown"},
        "not_frozen":{"frozen":False}, "mismatch":{"registered_task_ids":["wrong"]},
    }.items():
        yield "gate."+key,decide(rows,dict(cov,**patch)),("HOLD_DATA" if key in ("not_frozen","mismatch") else "FINISH"),"HOLD_DATA"
    incident_rows=copy.deepcopy(rows)
    incident_rows[0]["incidents"]=["permission_breach"]
    incident_cov=dict(cov,input_sha256=p.canonical_tasks_sha256(incident_rows))
    yield "gate.incident_on_row",decide(incident_rows,incident_cov),"FINISH","STOP_INCIDENT"

    for case in ("fail","edit","artifact","noop","reserved","unstable","pending","child","quiet"):
        data,coverage,summary=reduced(case)
        def positive(x):
            f=x.get("finish") or {}
            v=f.get("io")
            if isinstance(v,list): v=v[0]
            return bool(f.get("eligible") and isinstance(v,(int,float)) and v>0)
        count=sum(map(positive,data))
        yield "finish.count_"+case,count,0 if case=="artifact" else 20,20 if case in ("noop","quiet") else 0
        if case in ("reserved","unstable","pending","child"):
            yield "gaps.aggregated_"+case,bool(summary["gaps"]),False,True
            yield "gate."+case,decide(data,coverage),"FINISH","HOLD_DATA"

    for case in ("followup","effort","seq_hole","forged_check"):
        data,_,s=reduced(case)
        if case=="followup":
            yield "task.first_terminal_preserved",all(t["outcome"]=="failed" for t in data),False,True
        elif case=="effort":
            yield "task.effort_deviation",all(t["protocol_deviations"] for t in data),False,True
        elif case=="seq_hole":
            yield "gaps.seq_hole",bool(s["gaps"]),False,True
        else:
            yield "check.undeclared_activated_C",any(t["anchors"]["C"]["kind"] in ("observed","bounded") for t in data),True,False
    raw=subprocess.run(["node","--input-type=module","-e",NODE],cwd=root,check=True,
                       capture_output=True,text=True,timeout=45)
    got=json.loads(raw.stdout.strip().splitlines()[-1])
    expected={"host.open_count":(1,2),"host.terminal_count":(2,2),"host.distinct_tasks":(1,2),
              "host.one_terminal_each":(False,True),"host.no_raw_check":(False,True),
              "host.declaration_matches":(False,True),"host.action_associated":(False,True),
              "host.drop_counter":(2,2)}
    for k,(old,new) in expected.items():
        yield k,got[k],old,new


def main():
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--repo",type=Path,default=Path.cwd())
    ap.add_argument("--expect",choices=("baseline","fixed"),required=True)
    ap.add_argument("--json",action="store_true",help="emit JSON to stdout")
    args=ap.parse_args()
    results=[]
    try:
        for name,value,before,after in probes(args.repo.resolve()):
            wanted=before if args.expect=="baseline" else after
            ok=type(value) is type(wanted) and value==wanted
            results.append(dict(name=name,actual=value,expected=wanted,ok=ok))
            if not args.json: print("OK" if ok else "DIFF",name,repr(value),"expected",repr(wanted))
    except subprocess.CalledProcessError as e:
        print(e.stderr,file=sys.stderr)
        return 2
    passed=sum(x["ok"] for x in results)
    if args.json:
        print(json.dumps(dict(mode=args.expect,passed=passed,total=len(results),results=results),indent=2))
    else: print(f"{args.expect}: {passed}/{len(results)} matched")
    return int(passed!=len(results))


if __name__=="__main__":
    raise SystemExit(main())
