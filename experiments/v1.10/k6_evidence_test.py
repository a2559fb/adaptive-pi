"""Negative and arithmetic checks, no inference, no access to non-synthetic material."""
from copy import deepcopy
import os
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
from audit_k6 import evaluate
from k6_replay import apply, reference, scale, scale_observed
from k6_score import observe, score


def fixture():
    stage = ['X', 'X', 'P', 'XXX', 'X', 'F']
    return dict(sizes=[[900, 500]]*3, **observe(2, [stage, stage], 60))


class Delivery(unittest.TestCase):
    def test_same_bytes_do_not_justify_swapping_the_two_jobs(self):
        evidence = fixture()
        triple = evidence['phases'][1]['probes'][3]['reads']
        self.assertEqual(triple[1]['text'], triple[2]['text'])
        triple[1], triple[2] = triple[2], triple[1]
        with self.assertRaises(ValueError):
            score(2, evidence)

    def test_a_partial_batch_does_not_pass(self):
        same = ['E', 'X', 'P', 'XEX', 'E', 'F']
        row, _ = score(0, forms=[same, same])
        self.assertEqual(row['stages'][1]['readCounts'][3], 2)
        self.assertFalse(row['stages'][1]['delivered'][3])

    def test_not_a_general_patch_loader(self):
        original = reference('work', 0)['patch']
        other = reference('work', 1)['patch']
        with patch('k6_replay.git') as git:
            for raw in [original.rstrip(), original+'!', other]:
                with self.assertRaises(ValueError):
                    apply('work', 0, raw)
                git.assert_not_called()

    def test_body_on_skipped_dispatch_and_fake_costs_fail(self):
        for field, value in [('reads', [dict(slot=1, text='skip')]), ('pathPrefix', 0),
                             ('line', 1), ('stats', {}), ('protocol', {})]:
            e = fixture()
            e['phases'][1]['probes'][4][field] = value
            with self.assertRaises(ValueError):
                score(2, e)

    def test_modified_outcome_fails_private_rebuild(self):
        e = fixture()
        _, original = evaluate(2, e)
        modified = deepcopy(original)
        modified['outcomes']['readers'][0]['files'].pop('queue/week 3.txt')
        with self.assertRaises(ValueError):
            evaluate(2, e, modified)

    def test_reject_wrong_scratch_and_either_patch_before_applying(self):
        row = dict(n=4, git=[7, 6], scratch=[2, 739], rejected=[['failure', 5], ['revoked', 5]])
        for key, value in [('single', {}), ('many', {}), ('stable', False), ('before', {}), ('rejected', [])]:
            data = scale_observed(row)
            data[key] = value
            with patch('k6_replay.apply') as use:
                with self.assertRaises(ValueError):
                    scale(4, data)
                use.assert_not_called()

    def test_ordinary_file_is_never_credited_as_a_patch(self):
        stage = ['X', 'X', 'P', 'XXX', 'X', 'X']
        with self.assertRaises(ValueError):
            score(2, forms=[stage, stage])


if __name__ == '__main__':
    os.umask(0o077)
    unittest.main()
