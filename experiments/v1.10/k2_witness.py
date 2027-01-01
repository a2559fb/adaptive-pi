"""Inspect a synthetic worker's closed and interrupted cells before its temporary tree is removed."""
from hashlib import sha256
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from k2_oracle import CASES, SCHEDULE, check, digest, parse


def inspect(tree, events, status):
    check(tree.is_dir() and not tree.is_symlink(), 'root')
    folders, closed, files = [], set(), []
    active = None
    for e in events:
        if e['event']=='open':
            active = e['p'],e['arm']
            check(active==SCHEDULE[len(folders)], 'cell order')
            folders.append(active)
        if e['event']=='finish':
            check(active is not None and active not in closed, 'finish')
            closed.add(active)
            if e['outcome']=='written':
                p,arm = active
                artifact = e['artifact']
                files.append((active,artifact['bytes'],sha256(artifact['content'].encode('ascii')).hexdigest()))
            active = None
    check({x.name for x in tree.iterdir()}=={f'{p}-{arm}' for p,arm in folders}, 'exact cell set')
    proof = []
    for p,arm in folders:
        folder = tree/f'{p}-{arm}'
        check(not folder.is_symlink() and folder.is_dir(), 'cell folder')
        names = {x.name for x in folder.iterdir()}
        check('entries.csv' in names and names <= {'entries.csv','report.csv'}, 'file set')
        check(all(not f.is_symlink() and f.is_file() and f.stat().st_nlink==1 for f in folder.iterdir()), 'file type')
        check((folder/'entries.csv').read_bytes()==CASES[p]['entries'].encode(), 'source snapshot')
        if 'report.csv' in names:
            path = folder/'report.csv'
            body = path.read_bytes()
            proof.append(dict(p=p,arm=arm,bytes=len(body),hash=digest(path),values=parse(p,body)))
    check([((f['p'],f['arm']),f['bytes'],f['hash']) for f in proof]==files, 'disk vs journal')
    check(len(folders)-len(closed) in (0,1), 'unexpected incomplete cells')
    return dict(status=status,directories=len(folders),closed=len(closed),files=proof)
