import copy
import json
import tempfile
import unittest
from pathlib import Path

import v13_045_study as h


class V13_045Offline(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.parent = h.load_parent()
        cls.supp = h.load_supplement()

    def setUp(self):
        self.p = copy.deepcopy(self.parent)
        self.s = copy.deepcopy(self.supp)

    def test_drafts_and_cross_validation(self):
        self.assertFalse(self.supp["execute"])
        self.assertTrue(self.supp["not_authorized_online"])
        info = h.validate_supplement(self.p, self.s)
        self.assertTrue(info["structural_valid"])
        self.assertEqual(info["locked_candidate"], "M2")
        self.assertEqual(info["model"], {"id": h.ASTRA, "effort": "low"})
        self.assertEqual(info["cells"], 16)
        self.assertEqual(info["physical_request_cap"], 480)
        bad = copy.deepcopy(self.s)
        bad["locked_candidate"] = "M4"
        with self.assertRaises(ValueError):
            h.validate_supplement(self.p, bad, locked_candidate="M4")  # M2 requirement
        bad = copy.deepcopy(self.s)
        bad["tasks"][0]["order"] = ["M0", "M2"]
        with self.assertRaises(ValueError):
            h.validate_supplement(self.p, bad)
        bad = copy.deepcopy(self.s)
        bad["shared_prefix"]["allow_synthetic_prefix"] = True
        with self.assertRaises(ValueError):
            h.validate_supplement(self.p, bad)
        bad = copy.deepcopy(self.s)
        bad["projection"]["M2"]["payload"] = "mark_only"
        with self.assertRaises(ValueError):
            h.validate_supplement(self.p, bad)
        bad = copy.deepcopy(self.s)
        bad["budget"]["physical_request_cap"] = 500
        with self.assertRaises(ValueError):
            h.validate_supplement(self.p, bad)
        bad = copy.deepcopy(self.s)
        bad["gate"]["min_changed_pass"] = 4
        with self.assertRaises(ValueError):
            h.validate_supplement(self.p, bad)
        badp = copy.deepcopy(self.p)
        badp["batches"][1]["tasks"] = list(reversed(badp["batches"][1]["tasks"]))
        with self.assertRaises(ValueError):
            h.validate_supplement(badp, self.s)

    def test_schedule_orders_and_pair_isolation(self):
        rows = h.generate_045_schedule(self.p, self.s)
        self.assertEqual(len(rows), 16)
        self.assertEqual([r["cell_index"] for r in rows], list(range(1, 17)))
        expected = {
            "structured_1": ["M2", "M0"], "structured_2": ["M0", "M2"],
            "interface_1": ["M2", "M0"], "interface_2": ["M2", "M0"],
            "long_1": ["M0", "M2"], "long_2": ["M0", "M2"],
            "unrelated_write": ["M0", "M2"], "different_scope": ["M0", "M2"],
        }
        for task, order in expected.items():
            self.assertEqual([r["arm"] for r in rows if r["task"] == task], order)
        iso = h.pair_isolation_check(rows, self.s)
        self.assertTrue(iso["valid"])
        self.assertTrue(iso["stable_tasks_m0_first"])
        self.assertEqual(iso["changed_m2_first_count"], 3)
        self.assertEqual(iso["changed_m0_first_count"], 3)
        self.assertEqual(iso["prefix_physical_charge"], "once")
        self.assertEqual(iso["path_prefix_charge"], "once_per_dependent_path")
        self.assertTrue(all(p["only_m2_projects"] for p in iso["pairs"]))
        self.assertTrue(all(r["model"] == h.ASTRA and r["effort"] == "low" for r in rows))
        self.assertTrue(all(r["placement"] == "none" for r in rows if r["arm"] == "M0"))
        self.assertTrue(all(r["placement"] == "append" and r["persistence"] == "every_request"
                            for r in rows if r["arm"] == "M2"))

    def test_budget_preflight_and_preview_blockers(self):
        b = h.budget_preflight(self.p, self.s)
        self.assertEqual(b["prefix_requests_max_total"], 96)
        self.assertEqual(b["continuation_requests_max_total"], 384)
        self.assertEqual(b["planned_worst_case_requests"], 480)
        self.assertEqual(b["physical_request_cap"], 480)
        self.assertTrue(b["planned_request_width_ok"])
        self.assertFalse(b["planned_budget_reset"])
        self.assertTrue(b["retry_counts_against_cap"])
        self.assertFalse(b["unknown_usage_imputed_zero"])
        default = h.preview_045(self.p, self.s)
        self.assertFalse(default["preflight_ready"])
        self.assertFalse(default["online_authorized"])
        self.assertTrue(default["pair_isolation"]["valid"])
        self.assertEqual(len(default["schedule"]), 16)
        self.assertIn("missing_real_prefix_hash:structured_1", default["blockers"])
        self.assertIn("missing_fixture_hash:different_scope", default["blockers"])
        self.assertIn("supplement_execute_false", default["blockers"])
        self.assertIn("private_execution_freeze:runtime_commit", default["blockers"])

        # A simulated fully frozen supplement can preview online-ready without making any call.
        s = copy.deepcopy(self.s)
        s["execute"] = True
        s["not_authorized_online"] = False
        for k in s["preflight"]["private_execution_freeze"]:
            s["preflight"]["private_execution_freeze"][k] = {"dummy": k}
        for k in s["preflight"]["before_each_pair"]:
            s["preflight"]["before_each_pair"][k] = True
        maps = {t: f"{t}-hash" for t in h.TASKS_045}
        ready = h.preview_045(self.p, s, prefix_hashes=maps, before_update_snapshot_hashes=maps,
                              post_update_snapshot_hashes=maps, fixture_hashes=maps)
        self.assertEqual(ready["blockers"], [])
        self.assertTrue(ready["preflight_ready"])
        self.assertTrue(ready["online_authorized"])
        self.assertEqual(ready["order_digest"], h.canonical_sha256(ready["schedule"]))
        self.assertEqual(ready["model_mapping_digest"], h.canonical_sha256({"id": h.ASTRA, "effort": "low"}))

    def test_044_errata_recomputes_medians_cache_timing_and_update_consistency(self):
        before = h.file_sha256(h.SUMMARY_044)
        r = h.reconcile_044()
        self.assertEqual(h.file_sha256(h.SUMMARY_044), before)
        self.assertFalse(r["original_archive_modified"])
        self.assertEqual(r["candidate_locked"], "M2")
        self.assertEqual(r["median_wall_ms"]["by_arm"], {
            "M0": 16081.0, "M1": 14481.5, "M2": 12733.5, "M3": 16526.5, "M4": 12025.5,
        })
        diff = r["cache"]["M2_vs_M4"]
        self.assertEqual(diff["M2"]["strong_io"], 2824)
        self.assertEqual(diff["M2"]["total_including_cache_read"], 31524)
        self.assertEqual(diff["M4"]["strong_io"], 8663)
        self.assertEqual(diff["M4"]["total_including_cache_read"], 32887)
        self.assertEqual(diff["difference"]["strong_io_diff_M4_minus_M2"], 5839)
        self.assertEqual(diff["difference"]["input_tokens_diff_M4_minus_M2"], 5736)
        self.assertEqual(diff["difference"]["output_tokens_diff_M4_minus_M2"], 103)
        self.assertEqual(diff["difference"]["noncached_input_share_of_strong_io_diff_pct_1dp"], 98.2)
        self.assertEqual(diff["difference"]["total_including_cache_diff_M4_minus_M2"], 1363)
        upd = r["update_consistency"]
        self.assertEqual(upd["intervention_rows"], 16)
        self.assertEqual(upd["distinct_hashes"], 16)
        self.assertFalse(upd["raw_update_bytes_in_public_archive"])
        self.assertEqual(upd["cross_cell_byte_equality"], "unknown")
        timing = r["write_timing"]
        self.assertEqual(timing["rows"], 20)
        self.assertEqual(timing["last_request_index_equals_final_request_count"], 20)
        self.assertEqual(timing["time_diff_ms_min"], 0)
        self.assertEqual(timing["time_diff_ms_max"], 47)
        self.assertEqual(timing["classification"], "polling_observation_time_not_causal_producing_request")
        self.assertFalse(timing["causal_write_link_available_in_archive"])
        self.assertIsNone(r["cache"]["request_scope_cache"])

    def test_optional_request_scope_cache_from_trace(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            rows = [
                {"cell_index": 1, "task": "retry", "arm": "M2"},
                {"cell_index": 2, "task": "retry", "arm": "M4"},
            ]
            for idx, arm in ((1, "M2"), (2, "M4")):
                d = root / "cells" / f"{idx:02d}-retry-{arm}"
                d.mkdir(parents=True)
                events = [
                    {"type": "root_inference", "status": "completed", "startedAt": 10, "spanId": "a",
                     "usage": {"inputTokens": 100, "outputTokens": 5, "cacheReadTokens": 40, "cacheWriteTokens": 2}},
                    {"type": "root_inference", "status": "completed", "startedAt": 20, "spanId": "b",
                     "usage": {"inputTokens": 50, "outputTokens": 3, "cacheReadTokens": 60, "cacheWriteTokens": 0}},
                ]
                (d / "trace-online.jsonl").write_text("\n".join(json.dumps(e) for e in events) + "\n")
            out = h._trace_cache_by_request(root, rows)
            self.assertTrue(out["available"])
            self.assertEqual(out["by_arm"]["M2"]["first_request"]["strongIo"], 107)
            self.assertEqual(out["by_arm"]["M2"]["first_request"]["cacheReadTokens"], 40)
            self.assertEqual(out["by_arm"]["M2"]["subsequent_requests"]["strongIo"], 53)
            self.assertEqual(out["by_arm"]["M2"]["subsequent_requests"]["cacheReadTokens"], 60)


if __name__ == "__main__":
    unittest.main()
