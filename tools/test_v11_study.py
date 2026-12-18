import copy
import unittest
from collections import Counter
import v11_study as h


class R2(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.original = h.load_manifest()

    def setUp(self):
        self.m = copy.deepcopy(self.original)

    def freeze(self, batch):
        self.m['execute'] = True
        p = self.m['preflight']
        p.update(runtime_commit='abc', runner_commit='def', fixture_manifest_with_hashes={'test': 'abc'},
                 prompt_and_tool_schema_hashes={'test': 'def'}, window_a_local_range='am', window_b_local_range='pm',
                 timezone='UTC', service_concurrency_ceiling=2, flash_team_request_cap=80,
                 flash_team_io_cap=500000)
        return dict.fromkeys(p['offline_checks'] + h.batches(self.m)[batch]['requires'], True) | {'incidents': []}

    def test_locked(self):
        x = h.preview(self.m)
        self.assertEqual(216, x['validation']['main_matrix_max'])
        for k, v in x['blockers'].items():
            self.assertEqual(k == '032-A', not v)
        with self.assertRaises(ValueError):
            h.generate_batch_schedule(self.m, '035')
        self.m['verification']['frozen'] = 'K2'
        with self.assertRaises(ValueError):
            h.validate_manifest(self.m)

    def test_pilot_prefix(self):
        s = h.generate_batch_schedule(self.m, h.W)
        p = h.generate_batch_schedule(self.m, h.W, pilot_only=True)
        self.assertEqual(len(p), 16)
        self.assertEqual(s, p + h.generate_batch_schedule(self.m, h.W, continuation=True))
        self.assertEqual(set(r['task'] for r in p), {'B1','E1','V1','D1'})
        self.assertEqual(set(Counter((r['arm'],r['block_position']) for r in s).values()), {4})
        for name, size in h.ROUTES.items():
            h.batches(self.m)['035']['selected_route'] = name
            self.assertEqual(size, len(h.generate_batch_schedule(self.m, '035')))

    def test_flash_gate_independent(self):
        ev = self.freeze(h.W)
        self.assertEqual(h.evaluate_batch_gate(self.m,h.W,ev), [])
        self.assertTrue(h.evaluate_batch_gate(self.m,h.W,ev,continuation=True))
        env = h.arm_runtime_env(self.m,h.W,'W2',ev,intake_ms=1000,public_files={'seed.py':'abc'})
        self.assertEqual(env['ADAPTIVE_PI_PEER_COMMUNICATION'], 'terminal_only')
        self.assertEqual(env['ADAPTIVE_PI_ALLOWED_RESOURCES'], h.FLASH)
        self.assertNotIn('ADAPTIVE_PI_UPGRADE_TARGET', env)
        self.assertNotIn('maxCostUsd', str(env))
        ev['incidents'] = ['permission_leak']
        self.assertTrue(h.evaluate_batch_gate(self.m,h.W,ev))

    def test_unlimited_quota_does_not_authorize_other_models(self):
        self.assertEqual(self.m['defaults']['provider_quotas'], {'USTC': 'unlimited', h.KIMI: 'unlimited'})
        self.assertEqual(self.m['defaults']['allowed_resources'], [h.FLASH, h.KIMI])
        bad = copy.deepcopy(self.m)
        bad['defaults']['allowed_resources'].append('openai-codex/gpt-6.3-astra')
        with self.assertRaises(ValueError):
            h.validate_manifest(bad)
        bad = copy.deepcopy(self.m)
        bad['defaults']['provider_quotas']['USTC'] = 0
        with self.assertRaises(ValueError):
            h.validate_manifest(bad)
        for resource in ['Proxy/unlisted', 'openai-codex/gpt-6.3-astra']:
            m = copy.deepcopy(self.m)
            m['defaults']['models']['kimi']['resource'] = resource
            with self.assertRaises(ValueError):
                h.validate_manifest(m)
        self.m['defaults']['provider_quotas']['USTC'] = None
        with self.assertRaises(ValueError):
            h.validate_manifest(self.m)

    def test_kimi_upgrade_clock_pair(self):
        ev = self.freeze('032-C')
        ev.update(first_root_upgrade_without_pending_return=True, snapshot_restore=True,
                  single_writer=True, budget_atomicity=True)
        ev['kimi_effort_verified'] = False
        self.assertIn('kimi_effort_verified', h.evaluate_batch_gate(self.m,'032-C',ev))
        ev['kimi_effort_verified'] = True
        envs = [h.arm_runtime_env(self.m,'032-C',a,ev,intake_ms=100) for a in ('C0','C1')]
        self.assertEqual([k for k in envs[0] if envs[0][k] != envs[1][k]], ['ADAPTIVE_PI_REQUEST_CLOCK'])
        self.assertEqual(envs[0]['ADAPTIVE_PI_ALLOWED_RESOURCES'], f'{h.FLASH},{h.KIMI}')
        self.assertEqual(envs[0]['ADAPTIVE_PI_UPGRADE_TARGET'], 'Proxy/Kimi-K3.1-Pro')
        self.assertEqual(envs[0]['ADAPTIVE_PI_UPGRADE_EFFORT'], 'low')
        self.assertNotIn('maxCostUsd', str(envs))
        ev['baseline_clock_reconstructible'] = None
        self.assertTrue(h.evaluate_batch_gate(self.m,'032-C',ev))

    def test_first_boundary(self):
        boundary = dict(terminal=False, safe=True, restorable=True, elapsed_ms=90000)
        self.assertIsNone(h.first_snapshot([boundary | {'restorable': False}, boundary]))
        self.assertIsNone(h.first_snapshot([boundary | {'elapsed_ms': 90001}]))
        self.assertEqual(h.first_snapshot([boundary]), boundary)

    def test_actual_rescue(self):
        rows = [r | dict(prefix_hash=r['task'], remaining_ms=235000, handoff_commit=True, first_target_request=True,
                         on_time_pass=r['branch']=='force_kimi_once') for r in h.generate_batch_schedule(self.m,'032-B')]
        self.assertFalse(h.diagnostic_pairs(self.m,rows[:2])['observed_hard_rescue_032B'])
        self.assertTrue(h.diagnostic_pairs(self.m,rows)['observed_hard_rescue_032B'])
        rows[1]['remaining_ms'] -= 1
        with self.assertRaises(ValueError):
            h.diagnostic_pairs(self.m,rows)

    def test_clock_requires_takeover(self):
        rows = [r | dict(on_time_pass=r['arm']=='C1', artifact_pass=True, handoff_commit=True,
                         first_target_request=True) for r in h.generate_batch_schedule(self.m,'032-C')]
        self.assertEqual(h.select_clock(self.m,rows), 'C1')
        next(r for r in rows if r['arm']=='C1')['first_target_request'] = False
        self.assertEqual(h.select_clock(self.m,rows), 'C0')
        self.assertIsNone(h.select_clock(self.m,rows[:-1]))

    def test_f2_requires_full_allocation(self):
        rows = [r | dict(on_time_pass=False, artifact_pass=True, flash_io=12, wall_ms=123) for r in h.generate_batch_schedule(self.m,h.W)]
        def select(rs):
            return h.select_032_f2(self.m, rs)
        self.assertEqual(select(rows)['status'], 'pause_team_branch')
        for subset in (rows[:16], rows[:-1], rows + rows[:1]):
            self.assertEqual(select(subset)['status'], 'hold_selection')
        for r in rows:
            r.update(on_time_pass=True, wall_ms=180 if r['arm']=='W0' else 130)
        self.assertEqual(select(rows)['selected'], 'W2')
        w2 = next(r for r in rows if r['arm']=='W2')
        w2['flash_io'] = 13
        self.assertEqual(select(rows)['selected'], 'W3')
        w2['flash_io'] = None
        self.assertEqual(select(rows)['status'], 'hold_selection')

    def test_unknown_usage_categories_and_dual_selection(self):
        rows = [r | dict(on_time_pass=True, artifact_pass=True, flash_io=10, wall_ms=200 if r['arm']=='W0' else 150)
                for r in h.generate_batch_schedule(self.m, h.W)]
        dual = h.select_032_f2_dual(self.m, rows)
        self.assertEqual(dual['status'], 'advance_to_034')
        self.assertTrue(dual['directions_agree'])
        self.assertEqual(dual['instrumentation_missing'], 0)
        broken = copy.deepcopy(rows)
        target = next(r for r in broken if r['arm'] == 'W2' and r['task'] == 'B1')
        target.update(missing_usage=True, issues=['provider_error'], on_time_pass=False, normal_delivery=False)
        self.assertEqual(h.classify_unknown_usage(target), 'transient_provider_error')
        retry_row = next(r for r in rows if r['arm'] == 'W2' and r['task'] == 'B1')
        retry = h.make_retry_row(target, retry_row)
        self.assertEqual(retry['retry_index'], 1)
        self.assertTrue(retry['retry_id'].endswith(':retry_01'))
        dual = h.select_032_f2_dual(self.m, broken, retries=[retry])
        self.assertEqual(dual['primary']['status'], 'hold_selection')
        self.assertEqual(dual['sensitivity']['status'], 'advance_to_034')
        self.assertFalse(dual['directions_agree'])
        self.assertEqual(dual['status'], 'hold_selection')
        self.assertIn('primary_sensitivity_disagree', dual['reasons'])
        missing = h.select_032_f2_dual(self.m, broken)
        self.assertEqual(missing['status'], 'hold_selection')
        self.assertIn('missing_transient_retry', missing['reasons'])
        instr = copy.deepcopy(rows)
        instr_row = next(r for r in instr if r['arm'] == 'W3' and r['task'] == 'E1')
        instr_row.update(missing_usage=True, issues=['metering_bug'])
        self.assertEqual(h.classify_unknown_usage(instr_row), 'instrumentation_missing')
        dual_instr = h.select_032_f2_dual(self.m, instr)
        self.assertEqual(dual_instr['status'], 'hold_selection')
        self.assertEqual(dual_instr['instrumentation_missing'], 1)
        self.assertIn('instrumentation_missing', dual_instr['reasons'])
        cancelled = copy.deepcopy(target)
        cancelled.update(cancelled_with_metered_bounds=True, provider_error=False, issues=[])
        self.assertEqual(h.classify_unknown_usage(cancelled), 'cancelled_with_metered_bounds')
        with self.assertRaises(ValueError):
            h.make_retry_row(cancelled, retry_row)
        for bad in [
            lambda: h.validate_retry_rows(rows, [retry], key_fields=('batch', 'task', 'window', 'arm')),
            lambda: h.validate_retry_rows(broken, [retry, dict(retry)], key_fields=('batch', 'task', 'window', 'arm')),
            lambda: h.validate_retry_rows(broken, [retry], key_fields=('batch', 'task', 'window', 'arm'), max_per_cell=2),
        ]:
            with self.assertRaises(ValueError):
                bad()
