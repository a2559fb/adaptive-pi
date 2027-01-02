"""Physical events only: match each local job, file, transport and settlement before scoring."""
from hashlib import sha256
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from k7_oracle import CODES, files, SCHEDULE, check, output, parse, shape


def charges(vector):
    i,o,read,write,total,reason = vector
    check(all(type(x) is int and x >= 0 for x in (i,o,read,total)) and
          all(x is None or (type(x) is int and x >= 0) for x in (write,reason)) and
          read+(write or 0) <= i <= 8192 and (reason or 0) <= o <= 1536 and total == i+o > 0, 'terminal counts')
    return dict(input=i, output=o, cacheRead=read, total=total, nonCached=total-read, usdE7=20*i+100*o-18*read)


class Ledger:
    def __init__(self, events):
        self.events = events
        self.pos = self.clock = self.spent = self.jobs = 0
        self.shapes, self.files = [], []

    def take(self, event):
        check(self.pos < len(self.events), 'missing '+event)
        e = self.events[self.pos]
        self.pos += 1
        check(e['event']==event and type(e['ms']) is int and self.clock <= e['ms'] <= 900000, 'order '+event)
        self.clock = e['ms']
        return e

    def request(self, p, arm, prior, start):
        turn = self.take('start')
        check(turn['step']==len(prior)<4 and turn['ordinal']==len(self.shapes)<64, 'turn')
        attempt = self.take('attempt')
        check(self.spent+317440 <= 3600000 and self.clock <= 825001 and self.clock-start <= 165002, 'reservation')
        wire = shape(p,arm,prior)
        check({k:attempt[k] for k in wire} == wire, 'wire')
        self.shapes.append(wire)
        check(self.take('http')['status'] == 200, 'HTTP')
        end = self.take('terminal')
        check(end['identity'] is True and end['check']=='valid' and (end['kind'],end['disposition']) in
              [('completed','completed'),('incomplete','length')], 'terminal')
        v = end['vector']
        cost = charges(v)
        i,o,read,write,total,reason = v
        sdk = self.take('sdk')
        check(sdk['identity'] is True and sdk['vector']==[i-read-(write or 0),o,read,write or 0,total,reason or 0], 'SDK')
        pay = self.take('settled')
        check(cost['usdE7']==pay['usdE7']<=317440 and cost['nonCached']==pay['nonCached'], 'settlement')
        self.spent += cost['usdE7']
        a = self.take('action')
        result, batch = a['outcome'], a['batch']
        check(self.clock-turn['ms'] <= 75001 and result in ('query','length','noWrite','written','format','characters','multiple'), 'action')
        check(sdk['stop']=={'length':'length','noWrite':'stop'}.get(result,'toolUse') and
              (result=='length')==(end['disposition']=='length'), 'stop reason')
        check(type(batch) is list and set(batch) <= CODES[arm] and
              len(batch) <= {'length':0,'noWrite':0,'multiple':6,'query':8}.get(result,7) and
              (result!='query' or batch) and (result=='written')==('values' in a), 'scope')
        return dict(ms=self.clock-turn['ms'],bytes=wire['bytes'],usage=v,batch=batch), a

    def result(self, p, arm, code, step, index, times):
        if code[0] in ('A','B'):
            job = self.take('job')
            check((job['step'],job['index'],job['code'])==(step,index,code), 'dispatch')
            self.jobs += 1
        e = self.take('result')
        value = output(p,arm,code).encode()
        check((e['step'],e['index'],e['code'])==(step,index,code) and
              len(value)==e['bytes'] and sha256(value).hexdigest()==e['hash'], 'result binding')
        if code[0] in ('A','B'):
            check(e['rows']==files(p,arm)[int(code[1])]['csv'].count('\n') and type(e['micros']) is int and 0 <= e['micros'] <= (1+e['ms']-job['ms'])*1000, 'SQLite')
            times.append(e['micros'])
        else:
            check('rows' not in e and 'micros' not in e, 'file is not a job')

    def cell(self, p, arm):
        e = self.take('open')
        check((e['p'],e['arm'])==(p,arm), 'owner')
        start, prior, frames, times = self.clock, [], [], []
        while True:
            frame,a = self.request(p,arm,prior,start)
            frames.append(frame)
            if a['outcome']!='query' or len(prior)==3:
                break
            for j,code in enumerate(frame['batch']):
                self.result(p,arm,code,len(prior),j,times)
            prior.append(frame['batch'])
        end = self.take('finish')
        outcome = 'exhausted' if a['outcome']=='query' else a['outcome']
        check(end['outcome']==outcome and (outcome=='written')==('artifact' in end), 'finish')
        choice, size = None,0
        if outcome=='written':
            artifact = end['artifact']
            body = artifact['content'].encode('ascii')
            choice,size = parse(p,body),len(body)
            check(choice==a['values'] and size==artifact['bytes'], 'file')
            self.files.append(dict(p=p,arm=arm,bytes=size,hash=sha256(body).hexdigest(),values=choice))
        check(self.clock-start<=240000, 'cell limit')
        return dict(p=p,arm=arm,frames=frames,ms=self.clock-start,jobMicros=times,outcome=outcome,values=choice,fileBytes=size)

    def inspect(self, proof):
        rows = [self.cell(p,arm) for p,arm in SCHEDULE]
        stop = self.take('stop')
        check(stop['disposition']=='complete' and stop['requests']==len(self.shapes) and stop['spent']==self.spent
              and self.pos==len(self.events), 'complete ledger')
        check(proof==dict(status=0,directories=16,closed=16,sources=40,files=self.files), 'disk witness')
        return rows
