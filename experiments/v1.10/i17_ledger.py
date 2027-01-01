"""Reconstruct an I17 append-only event sequence, without requesting any model or executing its output."""
from collections import Counter
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from i17_oracle import CASES, SOURCES, check, execute, mount, parse, shape


class Ledger:
    def __init__(self, events, tree=None):
        self.events, self.tree = events, tree
        self.pos = self.clock = 0
        self.physical = Counter()
        self.frames = []
        self.written = set()

    def take(self, kind):
        check(self.pos < len(self.events), 'missing '+kind)
        row = self.events[self.pos]
        self.pos += 1
        check(row['event'] == kind and type(row['ms']) is int and self.clock <= row['ms'] <= 600000, 'ordering '+kind)
        self.clock = row['ms']
        return row

    def request(self, p, arm, prior, start, cost):
        row = self.take('start')
        check(row['step'] == len(prior) < 4 and row['ordinal'] == self.physical['requests'] < 60, 'turn')
        check(self.physical['usdE7']+133120 <= 1800000 and self.clock <= 570001 and self.clock-start <= 90001, 'reservation')
        attempt = self.take('attempt')
        expected = shape(p, arm, prior)
        check({k: attempt[k] for k in expected} == expected, 'egress')
        self.frames.append(expected)
        check(self.take('http')['status'] == 200, 'http')
        t = self.take('terminal')
        check(t['identity'] is True and t['check'] == 'valid' and (t['kind'], t['disposition']) in
              [('completed', 'completed'), ('incomplete', 'length')], 'terminal')
        i, o, hit, write, total, reason = t['vector']
        check(all(type(n) is int and n >= 0 for n in [i, o, hit, total]) and
              all(n is None or (type(n) is int and n >= 0) for n in [write, reason]) and
              (reason or 0) <= o <= 512 and hit+(write or 0) <= i <= 4096 and i+o == total > 0, 'usage')
        sdk = self.take('sdk')
        check(sdk['identity'] is True and sdk['vector'] == [i-hit-(write or 0), o, hit, write or 0, total, reason or 0], 'SDK')
        usd = 20*i+100*o-18*hit
        settled = self.take('settled')
        check(usd == settled['usdE7'] <= 133120 and settled['nonCached'] == total-hit, 'settled')
        action = self.take('action')
        check(self.clock-row['ms'] <= 30001, 'request time')
        result = action['outcome']
        check(result in {'written', 'read', 'characters', 'syntax', 'fields', 'value', 'multiple', 'length', 'noWrite'}, 'action')
        check(sdk['stop'] == {'length': 'length', 'noWrite': 'stop'}.get(result, 'toolUse') and
              (t['disposition'] == 'length') == (result == 'length'), 'disposition')
        if result == 'read':
            check(isinstance(action['calls'], list) and 1 <= len(action['calls']) <= 3 and
                  all(isinstance(c, str) and 1 <= len(c) <= 3 and set(c) <= SOURCES.keys() for c in action['calls']), 'scope')
        if result not in ('length', 'noWrite', 'read'):
            check(type(action['siblings']) is int and 0 <= action['siblings'] <= (1 if result == 'multiple' else 2), 'siblings')
        values = dict(requests=1, input=i, output=o, cacheRead=hit, total=total, nonCached=total-hit,
                      usdE7=usd, bodyBytes=expected['bytes'], readCalls=len(action.get('calls', []))+action.get('siblings', 0))
        self.physical.update(values)
        cost.update(values)
        return action, t['vector']

    def segment(self, p, arm, inherited=(), shared_ms=0):
        row = self.take('open')
        check((row['p'], row['arm']) == (p, arm), 'path')
        start = self.clock
        prior, cost, log = [], Counter(), []

        def deliver(calls, replay):
            row = self.take('mount')
            amounts = mount(p, arm, calls)
            check(row['reads'] == amounts and row['replay'] is replay, 'mount')
            units, size = map(sum, zip(*amounts))
            self.physical.update(dict(objects=units, returnedBytes=size))
            if not replay:
                cost.update(dict(objects=units, returnedBytes=size))
            else:
                self.physical.update(dict(remounted=units, remountedBytes=size))
            prior.append(calls)

        for j, batch in enumerate(inherited):
            deliver(batch, j < len(inherited)-1)
        fork = None
        while True:
            action, usage = self.request(p, arm, prior, start-shared_ms, cost)
            outcome = action['outcome']
            frame = dict(bytes=self.frames[-1]['bytes'], usage=usage,
                         outcome=outcome, calls=action.get('calls', []), siblings=action.get('siblings', 0))
            log.append(frame)
            if outcome != 'read' or len(prior) == 3:
                break
            calls = action['calls']
            if arm == 'P' and any(SOURCES[c] == CASES[p]['source'] for call in calls for c in call):
                self.take('split')
                fork = [*prior, calls]
                break
            deliver(calls, False)
        choice = None
        if fork is None:
            finish = self.take('finish')
            outcome = 'exhausted' if outcome == 'read' else outcome
            check(finish['outcome'] == outcome, 'finish')
            if outcome == 'written':
                artifact = finish['artifact']
                body = artifact['content'].encode('ascii')
                check(len(body) == artifact['bytes'], 'file bytes')
                choice = parse(p, body)
                check(action['choice'] == choice, 'file choices')
                if self.tree:
                    folder = self.tree/f'{p}-{arm}'
                    file = folder/'rules.ini'
                    check(not folder.is_symlink() and not file.is_symlink() and file.read_bytes() == body, 'disk bytes')
                    self.written.add(file)
            else:
                check('artifact' not in finish and 'choice' not in action, 'no invented submission')
        cost['ms'] = self.clock-start
        check(cost['ms']+shared_ms <= 120000, 'path time')
        return dict(arm=arm, frames=log, cost=dict(cost), outcome='split' if fork else outcome, choice=choice), fork

    def inspect(self):
        projects = []
        for p, f in enumerate(CASES):
            prefix, fork = self.segment(p, 'P')
            parts = {'P': prefix}
            if fork:
                for arm in f['branches']:
                    child, extra = self.segment(p, arm, fork, prefix['cost']['ms'])
                    check(extra is None, 'unexpected fork')
                    parts[arm] = child
            projects.append(parts)
        stop = self.take('stop')
        check(stop['disposition'] == 'complete' and self.pos == len(self.events) and stop['spent'] == self.physical['usdE7'] and
              stop['requests'] == self.physical['requests'], 'settlement total')
        if self.tree:
            check(self.written == set(self.tree.glob('*/rules.ini')), 'disk submissions')
        self.physical['ms'] = self.clock
        return projects


def grade(projects):
    """The two requirements for N are counterfactual evaluations, not fresh requests."""
    check(len(projects) == len(CASES), 'missing project')
    rows = []
    for p, parts in enumerate(projects):
        check(set(parts) == ({'P', 'N', 'X', 'Y'} if parts['P']['outcome'] == 'split' else {'P'}), 'coverage')
        full = {}
        for arm in 'NXY':
            leaf = parts.get(arm, parts['P'])
            counts = Counter(parts['P']['cost'])
            if arm in parts:
                counts.update(leaf['cost'])
            result = execute(p, leaf['choice']) if leaf['choice'] is not None else None
            full[arm] = dict(cost=dict(counts), passed=[result == test for test in CASES[p]['test']])
        neutral = full['N']['passed']
        variants = [full['X']['passed'][0], full['Y']['passed'][1]]
        dual = full['X']['passed'] == [True, False] and full['Y']['passed'] == [False, True]
        delta = [int(v)-int(n) for v, n in zip(variants, neutral, strict=True)]
        rows.append(dict(full=full, delta=delta, dual=dual))
    return rows
