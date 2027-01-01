"""Physical events only: match each local job, file, transport and settlement before scoring."""
from hashlib import sha256
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from k1_oracle import CASES, SCHEDULE, check, output, parse, shape


def charges(vector):
    i,o,read,write,total,reason = vector
    check(all(type(x) is int and x >= 0 for x in (i,o,read,total)) and
          all(x is None or (type(x) is int and x >= 0) for x in (write,reason)) and
          read+(write or 0) <= i <= 6144 and (reason or 0) <= o <= 1536 and total == i+o > 0, 'terminal counts')
    return dict(input=i, output=o, cacheRead=read, total=total, nonCached=total-read, usdE7=20*i+100*o-18*read)


class Ledger:
    def __init__(self, events, tree=None):
        self.tree, self.events = tree, events
        self.pos = self.clock = self.spent = self.jobs = 0
        self.shapes, self.files, self.paths = [], [], {}

    def take(self, event):
        check(self.pos < len(self.events), 'missing '+event)
        e = self.events[self.pos]
        self.pos += 1
        check(e['event']==event and type(e['ms']) is int and self.clock <= e['ms'] <= 900000, 'order '+event)
        self.clock = e['ms']
        return e

    def request(self, p, engine, arm, prior, start):
        turn = self.take('start')
        check(turn['step']==len(prior)<4 and turn['ordinal']==len(self.shapes)<112, 'turn')
        attempt = self.take('attempt')
        check(self.spent+276480 <= 4200000 and self.clock <= 855001 and self.clock-start <= 135002, 'reservation')
        wire = shape(p,engine,arm,prior)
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
        check(cost['usdE7']==pay['usdE7']<=276480 and cost['nonCached']==pay['nonCached'], 'settlement')
        self.spent += cost['usdE7']
        a = self.take('action')
        result, batch = a['outcome'], a['batch']
        check(self.clock-turn['ms'] <= 45001 and result in ('query','length','noWrite','written','format','characters','multiple'), 'action')
        check(sdk['stop']=={'length':'length','noWrite':'stop'}.get(result,'toolUse') and
              (result=='length')==(end['disposition']=='length'), 'stop reason')
        check(type(batch) is list and set(batch) <= set('ETAB' if engine=='Q' else 'ET') and
              len(batch) <= {'length':0,'noWrite':0,'multiple':1,'query':3}.get(result,2) and
              (result!='query' or batch) and (result=='written')==('values' in a), 'scope')
        return dict(ms=self.clock-turn['ms'],bytes=wire['bytes'],usage=v,batch=batch), a

    def result(self, p, arm, code, step, index, times):
        if code in ('A','B'):
            job = self.take('job')
            check((job['step'],job['index'],job['code'])==(step,index,code), 'dispatch')
            self.jobs += 1
        e = self.take('result')
        value = output(p,arm,code).encode()
        check((e['step'],e['index'],e['code'])==(step,index,code) and
              len(value)==e['bytes'] and sha256(value).hexdigest()==e['hash'], 'result binding')
        if code in ('A','B'):
            check(e['rows']==CASES[p]['size'] and type(e['micros']) is int and 0 <= e['micros'] <= (1+e['ms']-job['ms'])*1000, 'SQLite')
            times.append(e['micros'])
        else:
            check('rows' not in e and 'micros' not in e, 'file is not a job')

    def segment(self, p, engine, arm, inherited=(), base=0):
        e = self.take('open')
        check((e['p'],e['engine'],e['arm'])==(p,engine,arm), 'owner')
        folder = f'{p}-{engine}-{arm}'
        self.paths[folder] = {'entries.csv':CASES[p]['entries']} if arm=='P' else {'totals.csv':CASES[p][arm]}
        start, prior, frames, times = self.clock, list(inherited), [], []
        if prior:
            for j,code in enumerate(prior[-1]):
                if code=='T':
                    self.result(p,arm,code,len(prior)-1,j,times)
        split = False
        while True:
            frame, a = self.request(p,engine,arm,prior,start-base)
            frames.append(frame)
            if a['outcome']!='query' or len(prior)==3:
                break
            batch = frame['batch']
            for j,code in enumerate(batch):
                if arm=='P' and code=='T':
                    split = True
                else:
                    self.result(p,arm,code,len(prior),j,times)
            prior.append(batch)
            if split:
                self.take('split')
                break
        choice, size = None, 0
        if split:
            outcome = 'split'
        else:
            end = self.take('finish')
            outcome = 'exhausted' if a['outcome']=='query' else a['outcome']
            check(end['outcome']==outcome and (outcome=='written')==('artifact' in end), 'finish')
            if outcome=='written':
                artifact = end['artifact']
                body = artifact['content'].encode('ascii')
                choice, size = parse(p,body), len(body)
                check(choice==a['values'] and size==artifact['bytes'], 'file')
                self.paths[folder]['report.csv'] = artifact['content']
                self.files.append(dict(p=p,engine=engine,arm=arm,hash=sha256(body).hexdigest(),bytes=size,values=choice))
        ms = self.clock-start
        check(base+ms <= 180001, 'path time')
        if split:
            check(abs(ms-self.events[self.pos-1]['inheritedMs']) <= 2, 'shared time')
        return dict(ms=ms,frames=frames,jobMicros=times,outcome=outcome,values=choice,fileBytes=size), prior if split else None

    def inspect(self):
        rows = []
        for p,engine in SCHEDULE:
            prefix, fork = self.segment(p,engine,'P')
            parts = {'P':prefix}
            if fork:
                for arm in CASES[p]['branches']:
                    parts[arm], extra = self.segment(p,engine,arm,fork,prefix['ms'])
                    check(not extra, 'recursive fork')
            rows.append(dict(p=p,engine=engine,parts=parts))
        stop = self.take('stop')
        check(stop['disposition']=='complete' and stop['requests']==len(self.shapes) and stop['spent']==self.spent
              and self.pos==len(self.events), 'complete ledger')
        if self.tree:
            check(self.tree.is_dir() and not self.tree.is_symlink() and {d.name for d in self.tree.iterdir()}==self.paths.keys(), 'directories')
            for name,files in self.paths.items():
                d = self.tree/name
                check(not d.is_symlink() and d.is_dir() and {f.name for f in d.iterdir()}==files.keys(), 'mounts')
                for file,value in files.items():
                    path = d/file
                    check(not path.is_symlink() and path.is_file() and path.stat().st_nlink==1 and path.read_bytes()==value.encode(), 'disk')
                    if file=='report.csv':
                        check(parse(int(name[0]),path.read_bytes())==next(f['values'] for f in self.files if
                              (f['p'],f['engine'],f['arm'])==(int(name[0]),name[2],name[4])), 'disk parse')
        return rows
