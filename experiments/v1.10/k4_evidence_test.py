"""K4 replay and evidence controls. Only fresh synthetic temporary directories."""
from copy import deepcopy
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
from audit_k4 import ADDR, contract, measure, same
from k4_replay import BASE, CASES, authorized_files, grade, replay


def fixture(name):
    return next(c for c in CASES if c['id'] == name)


class Evidence(unittest.TestCase):
    def test_noop_is_not_a_failed_empty_patch(self):
        ref, patches, outcomes = replay(fixture('unchanged'))
        self.assertEqual((ref['n'], ref['g'], patches, outcomes), ('', '', {}, {}))

    def test_path_exists_is_not_completion(self):
        case = fixture('tracked')
        result = grade(BASE, BASE | case['writes'], case['writes'])
        self.assertTrue(result['present'])
        self.assertFalse(result['business'])
        self.assertFalse(result['exact'])

    def test_units_tolerate_whitespace_but_empty_flag_does_not(self):
        for name in ('trailingSpace', 'crlf', 'new', 'newEof', 'twoNew'):
            with self.subTest(name=name):
                _, _, r = replay(fixture(name))
                self.assertTrue(r['L']['business'])
                self.assertFalse(r['L']['exact'])
                self.assertTrue(r['G']['exact'])
        _, _, r = replay(fixture('empty'))
        self.assertEqual(r['L']['files']['ready.flag'], '\n')
        self.assertFalse(r['L']['business'])
        self.assertEqual(r['G']['files']['ready.flag'], '')

    def test_git_can_accept_a_strict_subset(self):
        case = fixture('nestedMix')
        _, _, r = replay(case)
        self.assertEqual((r['N']['check'], r['N']['apply']), (0, 0))
        self.assertEqual(r['N']['files']['rule.txt'], case['writes']['rule.txt'])
        self.assertEqual(r['N']['missing'], ['rates/day.txt', 'rates/night.txt'])
        self.assertFalse(r['N']['business'])
        self.assertTrue(r['G']['business'])

    def test_same_native_bytes_do_not_identify_the_change(self):
        pairs = [replay(fixture(k)) for k in ('nestedA', 'nestedB')]
        self.assertEqual(pairs[0][1]['N'], pairs[1][1]['N'])
        self.assertNotEqual(pairs[0][1]['G'], pairs[1][1]['G'])
        self.assertNotEqual(pairs[0][2]['G']['files'], pairs[1][2]['G']['files'])

    def test_no_unbound_patch_reaches_apply(self):
        case = fixture('new')
        ref, _, _ = replay(case)
        evidence = dict(native=ref['n'], witness=dict(g=ref['g']), receipt=dict(late=ref['n']))
        for field in ('native', 'g', 'late'):
            altered = deepcopy(evidence)
            target = {'native': altered, 'g': altered['witness'], 'late': altered['receipt']}[field]
            target[field] += '\n'
            with patch('k4_replay.apply') as apply:
                with self.assertRaisesRegex(ValueError, 'unbound patch'):
                    replay(case, altered)
                apply.assert_not_called()

    def test_receipt_and_replay_changes_are_detectable(self):
        i = 10
        case = fixture('nestedMix')
        ref, _, results = replay(case)
        receipt, witness = contract(i, case, ref)
        evidence = dict(receipt=receipt, witness=witness, native=ref['n'], revision=ref['revision'],
                        claims=4, traceRows=24, rootBytes=20, addressBytes=20 + len('/case-10/project/' + ADDR))
        record = dict(evidence=evidence, results=results)
        measure(i, evidence, record)
        for keys in [('claims',), ('traceRows',), ('revision',), ('addressBytes',),
                     ('receipt', 'late'), ('receipt', 'index', 'hash'), ('receipt', 'index', 'cross'),
                     ('receipt', 'inspectable'), ('receipt', 'parent', 'rule.txt'), ('witness', 'added'),
                     ('witness', 'before', 'rates/day.txt', 'hash'), ('witness', 'stable')]:
            altered = deepcopy(evidence)
            target = altered
            for field in keys[:-1]:
                target = target[field]
            target[keys[-1]] = None
            self.assertFalse(same(altered, evidence))
            with self.assertRaises(ValueError):
                contract(i, case, ref, altered)
        record['results']['N']['exact'] = True
        with self.assertRaisesRegex(ValueError, 'changed replay'):
            measure(i, evidence, record)

    def test_reject_links_and_extra_files(self):
        with tempfile.TemporaryDirectory() as d:
            folder = Path(d).resolve()
            original = folder / 'one'
            original.write_text('abc')
            link = folder / 'two'
            link.symlink_to(original)
            for hard in (False, True):
                if hard:
                    link.unlink()
                    link.hardlink_to(original)
                with self.assertRaises(ValueError):
                    authorized_files(folder, {'one', 'two'})
            link.unlink()
            link.write_text('abc')
            with self.assertRaises(ValueError):
                authorized_files(folder, {'one'})


if __name__ == '__main__':
    os.umask(0o077)
    unittest.main()
