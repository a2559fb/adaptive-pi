"""Post-run regression tests, not additional task samples or part of the frozen preflight."""
from collections import Counter
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from k2_oracle import CASES, ROOT, compact, render, shape
from k2_witness import inspect


class DiskEvidence(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix='k2-witness-test-')
        self.addCleanup(tmp.cleanup)
        self.tree = Path(tmp.name).resolve()
        for arm in 'BM':
            cell = self.tree / f'0-{arm}'
            cell.mkdir(mode=0o700)
            (cell / 'entries.csv').write_text(CASES[0]['entries'])
        self.file = self.tree / '0-B' / 'report.csv'
        content = 'pier,items\nA,7\n'
        self.file.write_text(content)
        self.events = [dict(event='open', p=0, arm='B'),
                       dict(event='finish', outcome='written', artifact=dict(content=content, bytes=len(content))),
                       dict(event='open', p=0, arm='M')]

    def test_unfinished_cell_is_not_a_second_delivery(self):
        for status in (17, 124):  # injected exit statuses; no real watchdog timeout
            w = inspect(self.tree, self.events, status)
            self.assertEqual((w['status'], w['directories'], w['closed']), (status, 2, 1))
            self.assertEqual([f['values'] for f in w['files']], [{'A': 7}])

    def test_missing_or_substituted_submission_fails(self):
        self.file.write_text('pier,items\nA,8\n')
        with self.assertRaisesRegex(ValueError, 'disk vs journal'):
            inspect(self.tree, self.events, 17)
        self.file.unlink()
        with self.assertRaisesRegex(ValueError, 'disk vs journal'):
            inspect(self.tree, self.events, 17)

    def test_unfinished_write_cannot_be_credited(self):
        path = self.tree / '0-M' / 'report.csv'
        for content in ('pier,items\nA,', self.file.read_text()):
            path.write_text(content)
            with self.assertRaises(ValueError):
                inspect(self.tree, self.events, 17)

    def test_unfinished_mount_is_also_checked(self):
        path = self.tree / '0-M' / 'entries.csv'
        path.write_text(CASES[1]['entries'])
        with self.assertRaisesRegex(ValueError, 'source snapshot'):
            inspect(self.tree, self.events, 17)
        path.unlink()
        path.symlink_to(self.tree / '0-B' / 'entries.csv')
        with self.assertRaisesRegex(ValueError, 'file type'):
            inspect(self.tree, self.events, 17)


class RequestEvidence(unittest.TestCase):
    def test_all_request_bytes_including_replayed_raw_rows(self):
        data = json.loads((ROOT / 'experiments/data/v1.10/k2-live.json').read_bytes())
        parts = {arm: Counter() for arm in 'BM'}
        for row in data['rows']:
            p, arm = row['p'], row['arm']
            c = parts[arm]
            base = shape(p, 'B', [])['bytes']
            extra = shape(p, arm, [])['bytes'] - base
            prior = []
            for frame in row['frames']:
                wire = render(p, arm, prior)
                self.assertEqual(len(compact(wire).encode()), frame['bytes'])
                c['base'] += base
                c['metadata'] += extra
                for item in wire['input']:
                    if item.get('type') == 'function_call_output':
                        name = item['call_id'].split('_')[1]
                        if name == 'read':
                            c['rowCopies'] += item['output'].count('\n')
                        c[name] += len(compact(item['output']).encode()) - 2
                        item['output'] = ''
                c['framing'] += len(compact(wire).encode()) - base - extra
                prior.append(frame['batch'])
        for arm, expected in [('B', [35680, 0, 3446, 9144, 142, 327, 808]),
                              ('M', [28918, 1214, 1896, 2551, 0, 387, 224])]:
            keys = ['base', 'metadata', 'framing', 'read', 'stat', 'group', 'rowCopies']
            self.assertEqual([parts[arm][k] for k in keys], expected)
            self.assertEqual(sum(expected[:-1]), data['comparison']['columns'][arm]['bodyBytes'])


if __name__ == '__main__':
    unittest.main()
