"""Independent line/byte accounting from the three Git blobs, with no SDK or SQLite."""
import hashlib
import json
import re
import subprocess
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DATA = ROOT / 'experiments/data/v1.10'
STOP = set('the and for with that this from are was were not but use only all can will has have into '
           'your you our its may must should when then also'.split())


def check(condition, label):
    if not condition:
        raise ValueError(label)


def units(s):
    return len(s.encode('utf-16-le')) // 2


def eligible(term):
    return any(len(w) >= 2 and w not in STOP and not (w.isdigit() and len(w) < 3)
               for w in re.split(r'[_./:-]+', term.lower()))


def document(markdown):
    totals = Counter()
    boundaries = [m.start() for m in re.finditer(r'^#{2,3} ', markdown, re.M)] + [len(markdown)]
    for start, end in zip(boundaries, boundaries[1:]):
        body = markdown[start:end].strip()
        if not 600 <= units(body) <= 3800:
            continue
        totals['length_eligible_sections'] += 1
        terms = {w for w in re.findall(r'`([A-Za-z][A-Za-z0-9_./:-]{3,39})`', body) if eligible(w)}
        totals['sampled_sections'] += int(bool(terms))
        lines = body.split('\n')
        for term in terms:
            totals['searches'] += 1
            hits = [i for i, line in enumerate(lines) if term in line]
            first = hits[0]
            totals['repeated'] += int(len(hits) > 1)
            for source, cap in [('M', 517), ('J', 317)]:
                totals[source + '_literal'] += int(units(body[:body.index(term)] + term) <= cap)
                totals[source + '_neighborhood'] += int(units('\n'.join(lines[:first + 2])) <= cap)
            for arm, radius in [('R2', 2), ('R8', 8)]:
                lo = max(0, first - radius)
                hi = min(len(lines), first + radius + 1)
                excerpt = '\n'.join(lines[lo:hi])
                if hi < len(lines):
                    excerpt += f'\n\n[{len(lines) - hi} more lines in file. Use offset={hi + 1} to continue.]'
                params = f',"offset":{lo + 1},"limit":{hi - lo}'
                diff = len(body.encode()) - len(excerpt.encode()) - len(params)
                totals[arm + '_savings'] += diff
                totals[arm + '_heavier'] += int(diff < 0)
                if len(hits) > 1:
                    for source, cap in [('M', 517), ('J', 317)]:
                        visible = [i for i in hits if lo <= i < hi or units('\n'.join(lines[:i + 1])) <= cap]
                        totals[source + arm + '_two'] += int(len(visible) >= 2)
                        totals[source + arm + '_all'] += int(visible == hits)
    return totals


def main():
    batch = json.loads((DATA / 'i1.json').read_bytes())
    controls = json.loads((DATA / 'i1-controls.json').read_bytes())
    for metadata in [batch, controls]:
        for path, sha in metadata['hashes'].items():
            check(hashlib.sha256((ROOT / path).read_bytes()).hexdigest() == sha, path)
    total = Counter()
    for path in ['DESIGN.md', 'README.md', 'docs/v1.9-plan.md']:
        blob = subprocess.check_output(['git', 'show', f"{batch['reference']}:{path}"], cwd=ROOT)
        counts = document(blob.decode())
        total.update(counts)
        for source in ['M', 'J']:
            original = batch['sources'][source]['files'][path]
            check(hashlib.sha256(blob).hexdigest() == original['sha256'], path)
            for key in ['length_eligible_sections', 'sampled_sections', 'searches']:
                check(counts[key] == original[key], (path, source, key))
            record = controls['sources'][source]['files'][path]
            check(counts['repeated'] == record['repeated'], path)
            for arm in ['R2', 'R8']:
                check(counts[arm + '_savings'] == record['bytes']['D'] - record['bytes'][arm], (path, arm))
                check(counts[arm + '_heavier'] == record['heavier_than_D'][arm], (path, arm))
                for key in ['two', 'all']:
                    check(counts[source + arm + '_' + key] == record['coverage'][arm][key], (path, source, arm, key))
    for source in ['M', 'J']:
        prefix = batch['sources'][source]['documents']['P']
        for field in ['literal', 'neighborhood']:
            check(total[source + '_' + field] == prefix[field]['visible'], (source, field))
    print('verified:', json.dumps(dict(total), sort_keys=True))


if __name__ == '__main__':
    main()
