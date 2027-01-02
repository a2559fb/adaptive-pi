"""Offline negative controls for the K5 evidence and dual replay."""
from copy import deepcopy
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
from audit_k5 import evaluate
from k5_replay import SCHEDULE, join_pages, reference, replay, split_pages
from k5_score import escaped, project


class Evidence(unittest.TestCase):
    def test_page_boundary_is_not_the_end_of_the_patch(self):
        for arm in 'NG':
            with tempfile.TemporaryDirectory() as temp:
                raw = reference(Path(temp)/'original', 'pages', arm)[1]
            pages = split_pages(raw)
            self.assertEqual(len(pages), 2)
            self.assertEqual(join_pages(pages), raw)
            self.assertEqual(raw.endswith('\n'), arm == 'G')
            with self.assertRaises(ValueError):
                join_pages([pages[0].replace('offset=2001', 'offset=2000'), pages[1]])
            row, _ = project(SCHEDULE.index(('pages', 'daily', arm)))
            self.assertEqual(row['firstWire'], 2*escaped(pages[0]) + escaped(pages[1]))

    def test_incomplete_or_swapped_pages_are_not_applied(self):
        with tempfile.TemporaryDirectory() as temp:
            raw = reference(Path(temp)/'original', 'pages', 'G')[1]
        a, b = split_pages(raw)
        with patch('k5_replay.restore') as restore:
            for disk, pages in [(raw, [a]), (raw, [b, a]), (raw, [a, b.rstrip()]), ('changed', [a, b])]:
                with self.assertRaises(ValueError):
                    replay('pages', 'G', disk, pages)
            restore.assert_not_called()

    def test_successful_application_can_lose_files_in_both_layouts(self):
        for layout in ('daily', 'legacy'):
            for name in ('nested', 'empty', 'cancel'):
                _, native = project(SCHEDULE.index((name, layout, 'N')))
                _, git = project(SCHEDULE.index((name, layout, 'G')))
                for route in ('disk', 'read'):
                    self.assertEqual(native[route]['apply'], 0)
                    self.assertTrue(native[route]['absent'])
                    self.assertFalse(native[route]['exact'])
                    self.assertTrue(git[route]['exact'])

    def test_old_patch_is_not_a_current_patch(self):
        with tempfile.TemporaryDirectory() as temp:
            old = reference(Path(temp)/'prior', 'prior', 'N')[1]
        with self.assertRaises(ValueError):
            replay('refs', 'N', old, [old])

    def test_receivers_with_a_bare_id_are_not_credited_with_reads(self):
        i = SCHEDULE.index(('refs', 'legacy', 'G'))
        a = ['evidence', 'expanded', 'path', 'evidence', 'id', 'path']
        b = a.copy()
        b[1] = 'id'
        first, _ = project(i, forms=a)
        second, _ = project(i, forms=b)
        self.assertEqual(first['readerReads'] - second['readerReads'], 1)
        self.assertEqual(first['frames'][2] - second['frames'][2], 1)
        self.assertEqual(first['results'], second['results'])
        with self.assertRaises(ValueError):
            project(i, forms=b[:-1])

    def test_each_saved_projection_is_bound_to_actual_results(self):
        # Build a tiny no-op ledger independently. It has no writer or capture timing.
        from k4_replay import hashes
        from k5_replay import BASE, expected
        from k5_score import protocol
        i = SCHEDULE.index(('idle', 'daily', 'G'))
        with tempfile.TemporaryDirectory() as temp:
            rev = reference(Path(temp)/'empty', 'idle', 'G')[0]
        roots = dict(main=protocol('root', ['read'], [BASE['rate.txt']]), fresh=protocol('root', []))
        data = dict(id='idle', layout='daily', arm='G', revision=rev, parent=hashes(expected('idle')),
                    roots=roots, probes=[], pages=[])
        evidence = dict(data=data, before={}, raw={}, traceRows=4)
        _, record = evaluate(i, evidence, {})
        for key in ('data', 'before', 'raw', 'traceRows'):
            altered = deepcopy(record)
            altered['evidence'][key] = None
            with self.assertRaises(ValueError):
                evaluate(i, evidence, {}, altered)
        with self.assertRaises(ValueError):
            evaluate(i, evidence, {'main': 0})
        evidence['data']['roots']['fresh']['frames'] = ['spawn_agent', 'stop']
        with self.assertRaises(ValueError):
            evaluate(i, evidence, {})


if __name__ == '__main__':
    os.umask(0o077)
    unittest.main()
