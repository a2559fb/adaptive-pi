import copy
import unittest
from collections import Counter

import memory_study as s


class MemoryStudy(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.original = s.load_manifest()

    def setUp(self):
        self.m = copy.deepcopy(self.original)

    def frozen(self, batch='037'):
        self.m['execute'] = True
        self.m['preflight'].update({k: 'frozen' for k in s.PREFLIGHT_KEYS})
        self.m['preflight']['flash_requests_per_cell'] = 18
        self.m['preflight']['flash_non_cached_tokens_per_cell'] = 3200000
        required = set(s.RELEASE_036) | set(s.batches(self.m)[batch]['requires'])
        if batch == '038':
            required |= {'advance_from_037', 'new_fixtures'}
        return dict.fromkeys(required, True) | {'incidents': []}

    def rows(self):
        out = []
        for i, cell in enumerate(s.generate_037_schedule(self.m)):
            obsolete = False if cell['arm'] == 'MD2' else True
            out.append({**cell, 'artifact_pass': True, 'on_time_pass': True, 'normal_delivery': True,
                        'wall_ms': 1000 + i, 'obsolete_action': obsolete if cell['condition'] == 'changed' else None,
                        'extra_codepoints': 0 if cell['arm'] == 'MD0' else (30 if cell['arm'] == 'CUR' else 90),
                        'false_delivery': 0})
        return out

    def test_locked_defaults_and_unknown_not_zero(self):
        x = s.validate_manifest(self.m)
        self.assertEqual(self.m['defaults']['allowed_resources'], [s.FLASH, s.KIMI])
        self.assertEqual(self.m['defaults']['provider_quotas'], {'USTC': 'unlimited', s.KIMI: 'unlimited'})
        bad = copy.deepcopy(self.m)
        bad['defaults']['allowed_resources'].append('openai-codex/gpt-6.3-astra')
        with self.assertRaises(ValueError):
            s.validate_manifest(bad)
        bad = copy.deepcopy(self.m)
        bad['defaults']['provider_quotas']['USTC'] = 'capped'
        with self.assertRaises(ValueError):
            s.validate_manifest(bad)
        self.assertEqual(x['batch_runs']['037'], 24)
        self.assertEqual(x['max_development_root_runs'], 120)
        self.assertFalse(x['execute'])
        self.assertIn('execute', s.evaluate_gate(self.m, '037'))
        self.assertIn('execute', s.evaluate_gate(self.m, '038'))
        self.assertTrue(s.evaluate_gate(self.m, '036', {'incidents': []}))
        self.assertEqual(s.arm_config(self.m, 'CUR')['change'], 'current_only')
        with self.assertRaises(ValueError):
            s.arm_config(self.m, 'MD3')
        self.m['arms']['MD2']['change'] = 'semantic_delta_plus_prompt'
        with self.assertRaises(ValueError):
            s.validate_manifest(self.m)

    def test_schedule_balanced_and_complete_blocks(self):
        a = s.generate_037_schedule(self.m)
        b = s.generate_037_schedule(self.m)
        self.assertEqual(a, b)
        self.assertEqual(len(a), 24)
        self.assertEqual(len({(r['task'], r['condition'], r['arm'], r['window']) for r in a}), 24)
        blocks = {}
        for r in a:
            blocks.setdefault((r['task'], r['condition'], r['window']), []).append(r)
        for key, group in blocks.items():
            self.assertEqual(set(r['arm'] for r in group), {'MD0', 'CUR', 'MD2'})
            self.assertEqual([r['block_position'] for r in group], [0, 1, 2])
        # Complete cycles balance arm positions; 8 blocks / 3 arms leaves counts 3,3,2.
        counts = Counter((r['arm'], r['block_position']) for r in a)
        self.assertTrue(all(v in (2, 3) for v in counts.values()))

    def test_gate_requires_every_explicit_freeze_and_clear_incidents(self):
        ev = self.frozen()
        self.assertEqual(s.evaluate_gate(self.m, '037', ev), [])
        self.assertIn('advance_from_037', s.evaluate_gate(self.m, '038', ev))
        self.assertEqual(s.evaluate_gate(self.m, '038', self.frozen('038')), [])
        self.m['preflight']['runtime_commit'] = None
        self.assertIn('runtime_commit', s.evaluate_gate(self.m, '037', ev))
        self.m['preflight']['runtime_commit'] = 'x'
        ev['incidents'] = ['acl_leak']
        self.assertIn('incident_clearance', s.evaluate_gate(self.m, '037', ev))
        ev['incidents'] = []
        ev['default_payload_unchanged'] = False
        self.assertIn('default_payload_unchanged', s.evaluate_gate(self.m, '037', ev))
        ev['default_payload_unchanged'] = True
        ev['unknown_delivery'] = True
        self.assertIn('hold_unknown_delivery', s.evaluate_gate(self.m, '037', ev))

    def test_advance_requires_joint_net_win_stable_clean_and_no_quality_loss(self):
        r = self.rows()
        result = s.evaluate_037(self.m, r, {'incidents': []})
        self.assertEqual(result['decision'], 'advance_to_038')
        self.assertEqual(result['net_fewer_obsolete_actions'], 4)
        self.assertEqual(result['jointly_judged_changed_pairs'], 4)
        # MD2 unknown increase stops advancement.
        r2 = copy.deepcopy(r)
        next(row for row in r2 if row['condition'] == 'changed' and row['arm'] == 'MD2')['obsolete_action'] = None
        self.assertIn('unknown_count_increased', s.evaluate_037(self.m, r2)['reasons'])
        # Same number of unknown in MD2 and CUR doesn't by itself count as a win.
        r3 = copy.deepcopy(r2)
        next(row for row in r3 if row['condition'] == 'changed' and row['arm'] == 'CUR')['obsolete_action'] = None
        self.assertEqual(s.evaluate_037(self.m, r3)['decision'], 'hold')
        # Stable false delivery or integrity incident blocks advancement.
        r4 = copy.deepcopy(r)
        next(row for row in r4 if row['condition'] == 'stable')['false_delivery'] = 1
        self.assertIn('stable_false_delivery', s.evaluate_037(self.m, r4)['reasons'])
        self.assertIn('unresolved_integrity_incident', s.evaluate_037(self.m, r, {'incidents': ['leak']})['reasons'])
        # A quality loss vs either control blocks advancement.
        r5 = copy.deepcopy(r)
        next(row for row in r5 if row['condition'] == 'changed' and row['arm'] == 'MD2')['on_time_pass'] = False
        result = s.evaluate_037(self.m, r5)
        self.assertIn('on_time_lower_than_CUR', result['reasons'])
        self.assertIn('on_time_lower_than_MD0', result['reasons'])

    def test_tie_prefers_shorter_current_only_and_missing_is_not_zero(self):
        r = self.rows()
        for row in r:
            if row['condition'] == 'changed':
                row['obsolete_action'] = False
        tied = s.evaluate_037(self.m, r, {'incidents': []})
        self.assertEqual(tied['decision'], 'prefer_current_only_for_validation')
        self.assertIn('no_net_fewer_obsolete_actions', tied['reasons'])
        # Without measured lengths the tie preference is withheld.
        for row in r:
            row['extra_codepoints'] = None
        self.assertEqual(s.evaluate_037(self.m, r, {'incidents': []})['decision'], 'hold')
        self.assertEqual(s.evaluate_037(self.m, self.rows()[:-1], {'incidents': []})['decision'], 'hold')
        unknown_rows = self.rows()
        for row in unknown_rows:
            if row['condition'] == 'changed':
                row['obsolete_action'] = None
        self.assertEqual(s.evaluate_037(self.m, unknown_rows, {'incidents': []})['decision'], 'hold')


if __name__ == '__main__':
    unittest.main()
