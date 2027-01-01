"""ENV-I18: consume physical records in sequence. Queries do not imply an executed job."""
from collections import Counter
from hashlib import sha256
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from i18_oracle import CASES, SCHEDULE, SOURCES, check, item, parse, passes, shape


def charges(v):
    i, o, hit, write, total, reason = v
    check(all(type(n) is int and n >= 0 for n in (i, o, hit, total)) and
          all(n is None or (type(n) is int and n >= 0) for n in (write, reason)) and
          (reason or 0) <= o <= 512 and hit+(write or 0) <= i <= 4096 and i+o == total > 0, 'usage')
    return dict(input=i, output=o, cacheRead=hit, total=total, nonCached=total-hit, usdE7=20*i+100*o-18*hit)


def summarize(row):
    p, arm = row['cell']
    source = CASES[p]['source']
    prev, record, prior = None, None, []
    cost = Counter({k: 0 for k in ['reads','objects','readBytes','previews','previewBytes','requestedReads','requestedPreviews']})
    check(1 <= len(row['frames']) <= 4, 'frames')
    for step, frame in enumerate(row['frames']):
        check(shape(p, arm, prior)['bytes'] == frame['bytes'], 'request size')
        check(type(frame['ms']) is int and 0 <= frame['ms'] <= 30001, 'request deadline')
        cost.update(charges(frame['usage']))
        cost.update(dict(requests=1, bodyBytes=frame['bytes']))
        batch = frame['batch']
        check(type(batch) is list and len(batch) <= 3 and all(c == 'V' or (type(c) is str and
              1 <= len(c) <= 3 and set(c) <= SOURCES.keys()) for c in batch), 'action scope')
        cost.update(dict(requestedPreviews=batch.count('V'), requestedReads=len(batch)-batch.count('V')))
        if step == len(row['frames'])-1:
            break  # terminal queries, including siblings of a write, produce no execution
        check(batch, 'missing query')
        for code in batch:
            objects, size = item(p, arm, code)
            if code == 'V':
                cost.update(dict(previews=1, previewBytes=size))
                if prev is None:
                    prev = step
            else:
                cost.update(dict(reads=1, objects=objects, readBytes=size))
                if record is None and any(SOURCES[c] == source for c in code):
                    record = step
        prior.append(batch)
    outcome = row['outcome']
    if outcome in ['length', 'noWrite']:
        check(not batch, 'no calls')
    elif outcome == 'exhausted':
        check(batch and len(prior) == 3, 'turn cap')
    else:
        check(outcome in ['written', 'multiple', 'characters', 'syntax', 'fields', 'value'] and
              len(batch) <= (1 if outcome == 'multiple' else 2), 'submission')
    choice = row['choice']
    check((choice is not None) == (outcome == 'written'), 'file required')
    if choice is not None:
        check(0 < row['fileBytes'] <= 512, 'file size')
    else:
        check(row['fileBytes'] == 0, 'unexpected bytes')
    check(type(row['ms']) is int and sum(r['ms'] for r in row['frames']) <= row['ms'] <= 120000, 'cell time')
    ok = passes(p, choice)
    cost.update(dict(ms=row['ms'], passed=int(ok), rework=int(not ok)))
    if prev is None:
        route = 'readOnly' if record is not None else 'neither'
    elif record is None:
        route = 'previewOnly'
    else:
        route = 'sameBatch' if record == prev else 'readFirst' if record < prev else 'previewFirst'
    return dict(cost=dict(cost), route=route, recordStep=record, previewStep=prev)


class Ledger:
    def __init__(self, events, tree=None):
        self.events, self.tree = events, tree
        self.pos = self.clock = self.ordinal = self.spent = 0
        self.shapes, self.files, self.rows = [], [], []

    def take(self, key):
        check(self.pos < len(self.events), 'missing '+key)
        row = self.events[self.pos]
        self.pos += 1
        check(key == row['event'] and type(row['ms']) is int and self.clock <= row['ms'] <= 600000, 'ordering '+key)
        self.clock = row['ms']
        return row

    def cell(self, p, arm):
        entry = self.take('open')
        check(entry['p'] == p and entry['arm'] == arm, 'cell')
        start = self.clock
        prior, frames = [], []
        while True:
            turn = self.take('start')
            check(turn['ordinal'] == self.ordinal < 64 and len(prior) == turn['step'] < 4 and
                  self.clock <= 570001 and self.clock-start <= 90001 and self.spent+133120 <= 1800000, 'admission')
            sent = self.take('attempt')
            expected = shape(p, arm, prior)
            check({k:sent[k] for k in expected} == expected, 'wire')
            self.shapes.append(expected)
            self.ordinal += 1
            check(self.take('http')['status'] == 200, 'status')
            end = self.take('terminal')
            check(end['identity'] is True and end['check'] == 'valid' and (end['kind'],end['disposition']) in
                  [('completed','completed'), ('incomplete','length')], 'terminal')
            v = end['vector']
            cost = charges(v)
            i, o, hit, write, total, reason = v
            sdk = self.take('sdk')
            check(sdk['identity'] is True and sdk['vector'] == [i-hit-(write or 0), o, hit, write or 0, total, reason or 0], 'SDK')
            pay = self.take('settled')
            check(cost['usdE7'] == pay['usdE7'] <= 133120 and cost['nonCached'] == pay['nonCached'], 'settlement')
            self.spent += cost['usdE7']
            action = self.take('action')
            outcome, batch = action['outcome'], action['batch']
            check(sdk['stop'] == {'length': 'length', 'noWrite': 'stop'}.get(outcome,'toolUse') and
                  (outcome == 'length') == (end['disposition'] == 'length'), 'stop reason')
            frames.append(dict(ms=self.clock-turn['ms'], bytes=sent['bytes'], usage=v, batch=batch))
            if outcome != 'query' or len(prior) == 3:
                break
            for idx, code in enumerate(batch):
                if code == 'V':
                    check(self.take('preview')['index'] == idx, 'execution')
            check(self.take('results')['items'] == [item(p,arm,c) for c in batch], 'source results')
            prior.append(batch)
        finish = self.take('finish')
        check(finish['outcome'] == ('exhausted' if outcome == 'query' else outcome), 'finish')
        row = dict(cell=[p,arm], ms=self.clock-start, frames=frames, outcome=finish['outcome'], choice=None, fileBytes=0)
        if outcome == 'written':
            artifact = finish['artifact']
            body = artifact['content'].encode('ascii')
            choice = parse(p,body)
            check(choice == action['choice'] and len(body) == artifact['bytes'], 'write')
            if self.tree:
                path = self.tree/f'{p}-{arm}'/'rules.ini'
                check(not path.is_symlink() and path.is_file() and path.read_bytes() == body, 'disk')
            row.update(choice=choice, fileBytes=len(body))
            self.files.append(dict(p=p,arm=arm,hash=sha256(body).hexdigest(),bytes=len(body),choice=choice))
        else:
            check('artifact' not in finish and 'choice' not in action, 'invalid write')
        return row

    def inspect(self):
        self.rows = [self.cell(p,arm) for p,arm in SCHEDULE]
        stop = self.take('stop')
        check(stop['disposition'] == 'complete' and stop['requests'] == self.ordinal and self.pos == len(self.events)
              and stop['spent'] == self.spent, 'reconciliation')
        summaries = [summarize(row) for row in self.rows]
        check(sum(r['cost']['previews'] for r in summaries) == sum(e['event']=='preview' for e in self.events), 'preview tally')
        if self.tree:
            check(sorted(path.name for path in self.tree.iterdir()) == sorted(f'{p}-{a}' for p,a in SCHEDULE), 'folders')
            for p,arm in SCHEDULE:
                folder = self.tree/f'{p}-{arm}'
                check(not folder.is_symlink() and folder.is_dir(), 'directory')
                for file in folder.iterdir():
                    check(not file.is_symlink() and file.is_file() and file.stat().st_nlink == 1, 'file')
                    if file.name == 'rules.ini':
                        check(any(x['p']==p and x['arm']==arm for x in self.files), 'stray submission')
                    else:
                        f = CASES[p]
                        check(file.name in [s+'.txt' for s in SOURCES.values()], 'scope')
                        value = f['record' if arm=='R' else 'neutral'] if file.stem==f['source'] else f['files' if file.stem=='files' else 'other']
                        check(file.read_bytes() == value.encode(), 'mount')
        return summaries
