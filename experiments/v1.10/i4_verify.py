"""Independent fixture and denominator check. No Pi or private session files."""
from collections import Counter
from hashlib import sha256
from itertools import product
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DATA = ROOT / 'experiments/data/v1.10'


def check(test, name):
    if not test:
        raise ValueError(name)


def load(name):
    row = json.loads((DATA / name).read_bytes())
    for path, expected in row['hashes'].items():
        check(sha256((ROOT / path).read_bytes()).hexdigest() == expected, path)
    return row


def text(line=0, digit=1, n=100):
    def render(i):
        label = 'ochrevalley' if i == 1 else 'fixture'
        return f'+{label} row {i} '.ljust(55, '.') + str(digit if line == i else 0)
    return '\n'.join(render(i) for i in range(1, n + 1))


def original(source, variant, row):
    old = text(dict(S=0, H=1, N=17, T=96, R=0)[variant])
    current = text()
    check(len(old) == len(current) == 5699, 'length')
    cutoff = dict(F=16 * 57 - 1, A=16 * 57 - 1, M=517, J=317)[source]
    same_prefix = old[:cutoff] == current[:cutoff]
    same_line = old.splitlines()[16] == current.splitlines()[16]
    same_text = old == current
    same_body = old[:3997] == current[:3997] if source == 'J' else same_text
    same_packet = same_body and (source != 'J' or sha256(old.encode()).digest()[:16] == sha256(current.encode()).digest()[:16])
    check(row['same_as_stable'] == dict(reads=True, first=same_prefix, priorBody=same_body,
          read=same_packet, after=True, continuation=True), (source, variant))
    check(row['original_line_preserved'] == same_line and row['original_text_preserved'] == same_text, 'endpoints')
    check(not row['revision_in_receipt'], 'read receipt')
    expected = dict(F=dict(same_head=True, committed_is_prior=same_text, same_working_object=same_text),
                    A=dict(old_index_matches_path=same_text, old_id_in_new_registry=False),
                    M=dict(assessment='current' if same_text else 'undisclosed'),
                    J=dict(equal_content_hash=same_text))
    check(row['evidence'] == expected[source], ('evidence', source, variant))


def journal(rows):
    cases = list(product(('off', 'refs', 'indexed'), (False, True), (False, True)))
    check([(r['mode'], r['reopen'], r['long']) for r in rows] == cases, 'journal conditions')
    totals = Counter()
    for r in rows:
        mode, reopened = r['mode'], r['reopen']
        messages = [text(96, i) if r['long'] else text(17, i, 24) for i in [0, 1, 0, 2]]
        counts = Counter(messages) if mode != 'off' else Counter()
        records = len(counts)
        refs = min(1, records) if reopened else records
        visible = [v if len(v) <= 4000 else v[:3997] + '...' for v in counts] if mode == 'indexed' else []
        check(r['entries'] == len(messages) and r['listed'] == r['ids'] == records, 'entries')
        check(r['term_hits'] == len(visible) and r['full_bodies'] == sum(v in counts for v in visible), 'term and full reads')
        check(r['bodies'] == (refs if mode == 'refs' else len(set(visible))), 'distinct projected texts')
        check(r['event_refs'] == refs and r['shared_event_refs'] == int(records > refs), 'reference counts')
        check(r['direct_entry_matches'] == 0 and r['denied'] == 4 * records, 'boundaries')
        check(r['content_hashes'] == r['distinct_match_sets'] == records, 'identities')
        check(r['multiplicities'] == sorted(counts.values()), 'occurrence counts')
        check(r['counts'] == dict(opens=5 if reopened else 2, frames=7+records, calls=2+records, receipts=2+records), 'tool pairs')
        totals.update(r['counts'])
    return totals


def controls(rows):
    cases = list(product(('refs', 'indexed'), (False, True), (False, True)))
    check([(r['mode'], r['reopen'], r['repeat']) for r in rows] == cases, 'control conditions')
    timing = Counter()
    for r in rows:
        letters = 'ABAC' if r['repeat'] else 'ABCD'
        # The first occurrence wins. Resetting a capture object restarts numbering, not deduplication.
        first = {x: letters.index(x) for x in letters}
        refs = {1 if r['reopen'] else 2*i+1 for i in first.values()}
        check(r['turns'] == len(letters), 'turns')
        for key in ('default', 'explicit'):
            exact = sum(i == first[x] for i, x in enumerate(letters)) if key == 'explicit' else 0
            check(r[key] == dict(journal_ids=len(first), message_refs=len(first) if key == 'explicit' else len(refs),
                  content_refs=len(refs), distinct_resolved=exact, exact=exact), key)
        for stage, snapshot in r['timing'].items():
            for role, n in snapshot.items():
                timing[stage, role] += n
    for stage, expected in [('before', (0, 0)), ('user_end', (0, 0)), ('assistant_end', (32, 0)), ('turn_end', (32, 32))]:
        check(tuple(timing[stage, role] for role in ('user', 'assistant')) == expected, stage)


def main():
    first, control = load('i4.json'), load('i4-controls.json')
    for s, v in product('FAMJ', 'SHNTR'):
        original(s, v, first['sources'][s][v])
    changes = first['revisions']
    for key in ['same', 'different', 'restored']:
        row = changes[key]
        check(row['assessment'] == 'changed' and not row['same_revision'] and row['old_id_same_text'], key)
        check(row['same_head_text'] == (key != 'different'), key)
    for key in ['restricted', 'delete', 'expire', 'fork']:
        check(changes[key] == {'assessment': 'undisclosed'}, key)
    check(changes['append']['assessment'] == 'current' and changes['retract']['old_id_status'] == 'retracted', 'append/retract')
    check(journal(first['journal']) == first['totals'], 'host totals')
    controls(control['rows'])
    print('I4: 20 worlds, 9 revision cases, 12 session groups, 8 timing groups verified')


if __name__ == '__main__':
    main()
