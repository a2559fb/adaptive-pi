import copy
import unittest

import v13_study as h


class V13Offline(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.original = h.load_manifest()

    def setUp(self):
        self.m = copy.deepcopy(self.original)

    def test_manifest_locked_and_strong_model_override(self):
        info = h.validate_manifest(self.m)
        self.assertEqual(info["schema"], "adaptive-pi-v1.3-study-draft-1")
        self.assertFalse(info["execute"])
        self.assertEqual(info["strong"], {"id": h.ASTRA, "effort": "low"})
        self.assertEqual(info["allowed_resources"], [h.FLASH, h.ASTRA])
        self.assertEqual(info["batches"], {"044": 20, "045": 16, "046": 12, "047": 9, "048": 8})
        self.assertEqual(info["physical_request_caps"], {"044": 480, "045": 480, "046": 792, "047": 432, "048": 8})
        bad = copy.deepcopy(self.m)
        bad["defaults"]["resources"]["strong"]["id"] = "Proxy/Kimi-K3.1-Pro"
        with self.assertRaises(ValueError):
            h.validate_manifest(bad)
        bad = copy.deepcopy(self.m)
        bad["execute"] = True
        with self.assertRaises(ValueError):
            h.validate_manifest(bad)
        bad = copy.deepcopy(self.m)
        bad["defaults"]["unknown_usage_policy"]["never_impute_zero"] = False
        with self.assertRaises(ValueError):
            h.validate_manifest(bad)
        bad = copy.deepcopy(self.m)
        bad["defaults"]["preserve_stops"].remove("043")
        with self.assertRaises(ValueError):
            h.validate_manifest(bad)

    def test_044_schedule_matches_plan_preview_and_rotates(self):
        rows = h.generate_044_schedule(self.m)
        self.assertEqual(len(rows), 20)
        expected = {
            "retry": ["M2", "M4", "M0", "M3", "M1"],
            "export": ["M4", "M0", "M3", "M1", "M2"],
            "pagination": ["M0", "M3", "M1", "M2", "M4"],
            "order": ["M3", "M1", "M2", "M4", "M0"],
        }
        for task, arms in expected.items():
            self.assertEqual([r["arm"] for r in rows if r["task"] == task], arms)
        self.assertEqual([r["cell_index"] for r in rows], list(range(1, 21)))
        self.assertTrue(all(r["model"] == h.ASTRA and r["effort"] == "low" for r in rows))
        self.assertEqual(rows[0]["placement"], "append")
        self.assertEqual(rows[0]["persistence"], "every_request")

    def test_preview_blocks_missing_hashes_and_checks_budget(self):
        m = self.m
        blocked = h.preview_044(m)
        self.assertFalse(blocked["preflight_ready"])
        self.assertIn("missing_prefix_hash:retry", blocked["blockers"])
        self.assertIn("missing_fixture_hash:order", blocked["blockers"])
        self.assertEqual(blocked["budget_preflight"]["planned_requests"], 480)
        self.assertEqual(blocked["budget_preflight"]["physical_request_cap"], 480)
        self.assertEqual(blocked["budget_preflight"]["deadline_s"], 300)
        self.assertEqual(blocked["budget_preflight"]["between_cell_cooldown_s"], 65)
        hashes = {task: f"{task}-hash" for task in h.TASKS_044}
        ready = h.preview_044(m, prefix_hashes=hashes, fixture_hashes=hashes)
        self.assertTrue(ready["preflight_ready"])
        self.assertEqual(ready["blockers"], [])
        self.assertEqual(ready["order_digest"], h.canonical_sha256(ready["schedule"]))
        bad = copy.deepcopy(m)
        bad["defaults"]["deadline_s"] = 420
        # Schedule/preview validate manifest first, so a changed deadline is rejected as drift.
        with self.assertRaises(ValueError):
            h.generate_044_schedule(bad)

    def test_reconcile_old_archives(self):
        r = h.reconcile_archive()
        self.assertTrue(r["all_checks_pass"])
        self.assertEqual(r["041"]["kimi"]["rewrite_count"], 21)
        self.assertEqual(r["041"]["flash"]["rewrite_count"], 17)
        self.assertTrue(r["041"]["kimi"]["rewrites_equal_root_requests"])
        self.assertEqual(r["043"]["f0_root_io_l1_l3"], 223888)
        self.assertEqual(r["043"]["f2_root_io_l1_l3"], 173900)
        self.assertEqual(r["043"]["f2_frame_io_l1_l3"], 111712)
        self.assertEqual(r["043"]["f2_root_savings_pct"], 22.33)
        self.assertEqual(r["043"]["f1_frame_io_rows_l1_l3"], [4701, 5431, 5359])
        self.assertEqual(r["043"]["f1_frame_io_all_rows"], 15491)
        self.assertEqual(r["043"]["f1_valid_only_io"], 10790)
        self.assertEqual(r["043"]["f1_l2_l3_root_savings_pct"], 1.83)
        self.assertEqual(r["042"]["review_usage_unknown_count"], 5)
        self.assertEqual(r["042"]["guard_intercepted_request_rows"], 0)
        self.assertEqual(r["042"]["permission_breach_rows"], 0)
        self.assertEqual(r["032-W-pilot-02"]["derived_task_count"], 4)
        self.assertEqual(r["032-W-pilot-02"]["derived_cell_count"], 16)
        self.assertEqual(r["032-W-pilot-02"]["derived_decision"], "STOP")


if __name__ == "__main__":
    unittest.main()
