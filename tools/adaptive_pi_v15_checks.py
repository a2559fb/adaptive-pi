#!/usr/bin/env python3
"""Offline compatibility probes for a trusted adaptive-pi checkout, Python 3.10+, Node 24.
No credentials, real workspaces, user transcripts or remote providers are required.
"""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

sys.dont_write_bytecode = True
NODE = r"""
import {OpportunityObserver} from './src/telemetry/opportunity.ts'
import {registerOpportunityHost} from './src/adapters/opportunity-host.ts'
import {MemoryStore} from './src/memory/store.ts'
import {isVerificationCommand as isCheck} from './src/runtime/workspace-guard.ts'
import {computeWorkspaceIdentity} from './src/telemetry/verification.ts'
import {mkdirSync,writeFileSync,readFileSync,existsSync} from 'node:fs'
import {join} from 'node:path'
const dir=process.env.PROBE_ROOT
const out={}
const testCycle=async(name,n,flushAt=0)=>{
  const cycleDir=join(dir,name)
  mkdirSync(cycleDir,{mode:0o700})
  const o=new OpportunityObserver({cycleDir,cycleId:'trial'})
  const run=join(cycleDir,'runs',o.runId)
  const put=(seq,eventKind,x={})=>o.record({runId:o.runId,branchId:'root',taskId:'toy',
    seq,monotonicMs:seq*100,clockDomain:'mock',eventKind,completeness:'complete',...x})
  if(n>0){
    const model='USTC/deepseek-flash'
    put(1,'task_open',{source:'mock',project:'p',sessionId:'s1',authorized:true,
      model,effort:'low',declaredChecks:[]})
    for(let j=0;j<n;j++){
      const id='req'+j
      const keys={attemptId:id,inferenceSpanId:id,requestId:id,batchId:'b'+j}
      put(2*j+2,'dispatch',{...keys,model,effort:'low',controlVersion:1})
      put(2*j+3,'settle',{...keys,usageSource:'message_end',status:'stop',
        usage:{inputTokens:2,outputTokens:1,cacheReadTokens:0,cacheWriteTokens:0,totalTokens:3}})
      if(flushAt && (j+1)%flushAt===0) await o.flush()
      if(j%10===9)await new Promise(resolve=>setImmediate(resolve))
    }
    put(2*n+2,'task_terminal',{status:'pass'})
  }
  await o.close()
  const file=join(run,'events.jsonl'), receipt=join(run,'close.json')
  const c=existsSync(receipt)?JSON.parse(readFileSync(receipt,'utf8')):{}
  const ev=existsSync(file)?readFileSync(file,'utf8').split('\n').filter(Boolean).map(JSON.parse):[]
  out[name]={lines:ev.length,dropped:c.dropped,closed:c.closed,
    last:ev.at(-1)?.eventKind,seq:ev.every((e,i)=>e.seq===i+1)}
}
await testCycle('long',299)
await testCycle('control',299,25)
await testCycle('idle',0)
await testCycle('short',1)
const cwd=join(dir,'project')
mkdirSync(cwd)
writeFileSync(join(cwd,'.adaptive-pi-checks.json'),JSON.stringify({
  checks:[{id:'opaque_custom_check',commandPattern:'^my-ci verify$'}]}))
const hooks={},observer=new OpportunityObserver()
const state={sessionId:'s',projectId:'a',runtime:{
  getControlState:()=>({controlVersion:1,inTransition:false})}}
const ctx={cwd,sessionManager:{getSessionId:()=>'s'},model:{provider:'USTC',id:'deepseek-flash'}}
registerOpportunityHost({on:(k,f)=>{(hooks[k]??=[]).push(f)}},{
 observer,source:'mock',allowedProjects:['a'],getState:()=>state,getEffort:()=>'low'})
const emit=async(k,v={})=>{for(const f of hooks[k]??[])await f(v,ctx)}
await emit('before_agent_start',{messageType:'user',prompt:'toy'})
await emit('before_provider_headers')
const tool={toolName:'bash',toolCallId:'c1',args:{command:'my-ci verify'}}
await emit('message_end',{message:{role:'assistant',stopReason:'toolUse',
  content:[{type:'toolCall',name:'bash',id:'c1',arguments:tool.args}],
  usage:{input:2,output:1,totalTokens:3}}})
await emit('tool_execution_start',tool)
await emit('tool_result',{...tool,input:tool.args,isError:false,content:[]})
await emit('tool_execution_end',{...tool,durationMs:1,isError:false})
const events=observer.drain()
const declared=events.find(e=>e.eventKind==='task_open')?.declaredChecks
out.custom=events.some(e=>e.eventKind==='check'&&e.declaredRequired===true&&declared?.includes(e.criterion))
out.commands=Object.fromEntries(['npm test','pnpm test','yarn test','bun test','npm run build',
  'npm run lint','make test','./gradlew test','mvn test','dotnet test','echo npm test',
  'cat test.py','git status'].map(s=>[s,isCheck(s)]))
writeFileSync(join(cwd,'source.ts'),'a')
const one=computeWorkspaceIdentity(cwd)
writeFileSync(join(cwd,'source.ts'),'b')
const two=computeWorkspaceIdentity(cwd)
out.contentChanged=one.worktreeDigest!==two.worktreeDigest
out.limitUnknown=computeWorkspaceIdentity(cwd,{maxFiles:1}).digestComplete===false
const db=join(dir,'memory.sqlite')
const a=new MemoryStore(db),b=new MemoryStore(db)
try {
  out.db={busy_ms:b.db.prepare('PRAGMA busy_timeout').get().timeout}
  a.db.exec('BEGIN IMMEDIATE')
  const start=performance.now()
  try {b.db.exec('BEGIN IMMEDIATE'); b.db.exec('ROLLBACK'); out.db.contended=false}
  catch(err){if(!/locked|busy/i.test(err.message))throw err;out.db.contended=true}
  out.db.wait_ms=Math.round((performance.now()-start)*100)/100
  a.db.exec('ROLLBACK')
  b.db.exec('BEGIN IMMEDIATE');b.db.exec('ROLLBACK')
  out.db.recovered=true
} finally {a.db.close();b.db.close()}
console.log(JSON.stringify(out))
"""


def run(root, temp):
    sys.path.insert(0, str(root/"tools"))
    import v1432_cycle as cycle
    env={k:v for k,v in os.environ.items() if k in ("PATH","LANG","LC_ALL","SystemRoot")}
    env.update(PROBE_ROOT=str(temp),HOME=str(temp),XDG_DATA_HOME=str(temp/"data"),
               XDG_STATE_HOME=str(temp/"state"),TMPDIR=str(temp))
    proc=subprocess.run(["node","--input-type=module","-e",NODE],cwd=root,env=env,
                        capture_output=True,text=True,timeout=60)
    if proc.returncode:
        raise RuntimeError(proc.stderr[-2000:])
    got=json.loads(proc.stdout.strip().splitlines()[-1])
    tests=[]
    def add(name,value,base,fixed):
        tests.append((name,value,base,fixed))
    for key in ("short","control","long"):
        t=got[key]
        old=key=="long"
        size=4 if key=="short" else 600
        add(key+".lines",t["lines"],512 if old else size,size)
        add(key+".dropped",t["dropped"],88 if old else 0,0)
        add(key+".sealed",t["closed"],not old,True)
        add(key+".terminal",t.get("last")=="task_terminal",not old,True)
        add(key+".sequence",t["seq"],True,True)
    idle=cycle.summarize_cycle(temp/"idle")
    add("idle.not_broken",idle["unsealed_run_count"],1,0)
    add("idle.no_tasks",idle["row_count"],0,0)
    add("host.declared_custom",got["custom"],False,True)
    for cmd,value in got["commands"].items():
        add("exec."+cmd,value,cmd in ("npm test","echo npm test"),
            cmd not in ("echo npm test","cat test.py","git status"))
    for key in ("contentChanged","limitUnknown"):
        add("digest."+key,got[key],True,True)
    add("db.recovered",got["db"]["recovered"],True,True)
    return tests,got["db"]


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--repo",type=Path,default=Path.cwd())
    p.add_argument("--expect",choices=["baseline","fixed"],required=True)
    p.add_argument("--json",action="store_true")
    args=p.parse_args()
    with tempfile.TemporaryDirectory(prefix="adaptive-v15-probe-") as tmp:
        cases,db=run(args.repo.resolve(),Path(tmp))
    if len(cases)!=34 or len(set(t[0] for t in cases))!=34:
        raise ValueError("unexpected test inventory")
    results=[]
    for name,actual,before,after in cases:
        expected=before if args.expect=="baseline" else after
        ok=type(actual) is type(expected) and actual==expected
        results.append(dict(name=name,actual=actual,expected=expected,ok=ok))
        if not args.json:print("OK" if ok else "DIFF",name,actual,"expected",expected)
    n=sum(r["ok"] for r in results)
    if args.json:
        print(json.dumps(dict(synthetic_only=True,mode=args.expect,passed=n,total=len(results),
                              sqlite_diagnostic=db,results=results),indent=2))
    else:
        print("SQLite diagnostic (not a latency gate):",db)
        print(f"{args.expect}: {n}/{len(results)} matched")
    return int(n!=len(results))


if __name__=="__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        print(f"probe error: {exc}",file=sys.stderr)
        sys.exit(2)
