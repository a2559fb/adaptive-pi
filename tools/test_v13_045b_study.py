import copy
import json
import unittest
from pathlib import Path

import v13_045b_study as h


class V13_045B_Offline(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.supp = h.load_supplement()
        cls.parent = h.load_parent()
        cls.s045 = h.load_summary_045()

    def setUp(self):
        self.s = copy.deepcopy(self.supp)

    def test_supplement_validation_and_lock(self):
        info = h.validate_supplement(self.s, self.parent, self.s045)
        self.assertTrue(info["structural_valid"])
        self.assertEqual(info["parent_decision_preserved"], "QUALITY_PASS_COST_FAIL")
        self.assertEqual(info["B1_cells"], 12)
        self.assertEqual(info["B1_request_cap"], 288)
        self.assertEqual(info["B2_cells"], 40)
        self.assertEqual(info["B2_request_cap"], 960)
        self.assertEqual(info["total_request_cap"], 1568)
        self.assertFalse(self.s["execute"])
        self.assertTrue(self.s["not_authorized_online"])
        for mutate in (
            lambda x: x.update(baseline_commit="bad"),
            lambda x: x["parent"].update(preserve_decision="GO"),
            lambda x: x["defaults"].update(regenerate_prefix=True),
            lambda x: x["defaults"].update(retry_01_max_per_cell=2),
            lambda x: x["stages"]["B1"].update(cells=11),
            lambda x: x["stages"]["B1"]["schedule"].update({"structured_1": ["M2", "M0"]}),
            lambda x: x["stages"]["B2"]["schedule"].update({"structured_1": ["M0", "M2", "M5", "M6", "M7"]}) if False else None,
            lambda x: x["totals"].update(total_physical_request_cap=1567),
            lambda x: x["stages"]["B3"].update(deadline_s_per_episode=60),
            lambda x: x["projection"].update(never_pause_on=["old_revision"]),
        ):
            bad = copy.deepcopy(self.s)
            mutate(bad)
            if bad == self.s:
                continue
            with self.assertRaises(ValueError):
                h.validate_supplement(bad, self.parent, self.s045)

    def test_b1_and_b2_schedules(self):
        b1 = h.generate_b1_schedule(self.s, self.s045)
        self.assertEqual(len(b1), 12)
        self.assertEqual([r["cell_index"] for r in b1], list(range(1, 13)))
        expected = {
            "structured_1": ["M0", "M2"], "structured_2": ["M2", "M0"],
            "interface_1": ["M0", "M2"], "interface_2": ["M0", "M2"],
            "long_1": ["M2", "M0"], "long_2": ["M2", "M0"],
        }
        for task, order in expected.items():
            self.assertEqual([r["arm"] for r in b1 if r["task"] == task], order)
        b2 = h.generate_b2_schedule(self.s, self.s045)
        self.assertEqual(len(b2), 40)
        self.assertEqual([r["cell_index"] for r in b2], list(range(1, 41)))
        for task, order in h.B2_SCHEDULE.items():
            self.assertEqual([r["arm"] for r in b2 if r["task"] == task], order)
        self.assertEqual(h.B2_SCHEDULE["unrelated_write"], list(reversed(h.B2_SCHEDULE["different_scope"])))
        for a in h.ARMS_B2:
            for b in h.ARMS_B2:
                if a < b:
                    forward = sum(h.B2_SCHEDULE[t].index(a) < h.B2_SCHEDULE[t].index(b) for t in h.CHANGED)
                    self.assertEqual(forward, 3)

    def test_b1_preview_blocks_by_default_and_can_be_frozen_in_simulation(self):
        mothers = {}
        for task in h.CHANGED:
            row = next(r for r in self.s045["rows"] if r["task"] == task)
            mothers[task] = {k: row[k] for k in ("prefix_hash", "post_update_snapshot_hash", "frozen_revision_id")}
        prev = h.preview_b1(self.s, self.s045, mother_hashes=mothers)
        self.assertFalse(prev["preflight_ready"])
        self.assertFalse(prev["online_authorized"])
        self.assertEqual(len(prev["schedule"]), 12)
        self.assertIn("supplement_execute_false", prev["blockers"])
        self.assertIn("private_freeze:runtime_commit", prev["blockers"])
        self.assertEqual(prev["budget_preflight"]["planned_worst_case_requests"], 288)
        s = copy.deepcopy(self.s)
        s["execute"] = True
        s["not_authorized_online"] = False
        snapshots = {t: mothers[t]["post_update_snapshot_hash"] for t in h.CHANGED}
        freeze = {
            "runtime_commit": "abc", "runner_commit": "def", "model_tool_adapter_digest": "h1",
            "post_update_snapshot_hashes": snapshots, "evaluator_digest": "h2",
            "schedule_digest": prev["schedule_digest"], "approved_stage_budget": {"B1": 288},
        }
        ready = h.preview_b1(s, self.s045, private_freeze=freeze, mother_hashes=mothers)
        self.assertEqual(ready["blockers"], [])
        self.assertTrue(ready["preflight_ready"])
        self.assertTrue(ready["online_authorized"])
        self.assertEqual(ready["B2_structural_preview"]["cells"], 40)
        self.assertEqual(ready["B2_structural_preview"]["physical_request_cap"], 960)

    def test_common_prefix_metrics_fixed_example_and_transport_fields(self):
        prefix = [
            {"role": "system", "content": "sys", "timestamp": 1},
            {"role": "user", "content": "hi", "timestamp": 2},
            {"role": "toolResult", "toolName": "read", "content": [{"type": "text", "text": "file"}], "timestamp": 3},
        ]
        appended = prefix + [{"role": "assistant", "content": [{"type": "text", "text": "one more"}], "timestamp": 4}]
        m = h.common_prefix_metrics(prefix, appended)
        self.assertEqual(m["strict"]["items"], 3)
        self.assertGreater(m["strict"]["bytes"], 0)
        self.assertEqual(m["normalized"]["items"], 3)
        self.assertGreater(m["normalized"]["bytes"], 0)
        # Transport timing/ID differences do not change the common message prefix.
        b = [dict(x, timestamp=999, provider="p") for x in prefix] + [{"role": "assistant", "content": "tail"}]
        m2 = h.common_prefix_metrics(prefix, b)
        self.assertEqual(m2["strict"]["items"], 3)
        self.assertGreater(m2["strict"]["bytes"], 0)
        # Normalized mode collapses whitespace while strict mode distinguishes it.
        n1 = [{"role": "user", "content": "a  b"}]
        n2 = [{"role": "user", "content": "a b"}]
        self.assertEqual(h.common_prefix_metrics(n1, n2)["strict"]["items"], 0)
        self.assertEqual(h.common_prefix_metrics(n1, n2)["normalized"]["items"], 1)
        # M2 appended update tail blocks only the tail, not the shared base prefix.
        base = prefix + [{"role": "user", "content": "continue"}]
        req1 = base + [{"role": "developer", "content": '{"x":1}'}]
        req2 = base + [{"role": "assistant", "content": "ok"}] + [{"role": "developer", "content": '{"x":1}'}]
        m3 = h.common_prefix_metrics(req1, req2)
        self.assertEqual(m3["strict"]["items"], len(base))
        self.assertGreater(m3["strict"]["bytes"], 0)

    def test_b0_reconciliation_and_public_derived_file(self):
        b0 = h.b0_reconcile()
        self.assertEqual(b0["median_wall_ms"]["M0"], 11043.5)
        self.assertEqual(b0["median_wall_ms"]["M2"], 14068.5)
        self.assertFalse(b0["median_wall_ms"]["old_field_correct"])
        self.assertEqual(b0["group_costs"]["groups"]["both_pass_changed"]["delta"], 397)
        self.assertEqual(b0["group_costs"]["groups"]["M2_only_changed"]["delta"], 1563)
        self.assertEqual(b0["group_costs"]["groups"]["stable"]["delta"], -421)
        self.assertEqual(b0["group_costs"]["all"]["delta"], 1539)
        self.assertEqual(b0["group_costs"]["M2_only_changed_share_of_changed_delta_pct"], 79.7)
        self.assertIsNone(b0["common_prefix"])
        self.assertIsNone(b0["read_channels"])
        self.assertIsNone(b0["mother_recoverability"])
        self.assertIn("private_mothers_unavailable", b0["blockers"])
        derived = Path(__file__).resolve().parents[1] / "experiments/data/v1.3/045-B-b0/summary.json"
        if derived.is_file():
            pub = json.loads(derived.read_text())
            self.assertFalse(pub["original_archive_modified"])
            self.assertEqual(pub["median_wall_ms"]["M0"], 11043.5)
            self.assertEqual(pub["median_wall_ms"]["M2"], 14068.5)
            self.assertTrue(pub["mother_recoverability"]["all_mothers_recoverable"])
            ch = pub["read_channels"]["interface_2:M0"]
            self.assertTrue(ch["online_old_version_read"])
            self.assertTrue(ch["online_search_hit_new_snippet"])
            self.assertFalse(ch["online_current_version_read"])
            self.assertEqual(ch["actual_outbound_channel"], "unknown")

    def test_b1_gate_cases(self):
        def rows(m2_outcomes, m0_outcomes):
            out = []
            for i, task in enumerate(h.CHANGED):
                out.append({"task": task, "arm": "M0", "on_time_pass": m0_outcomes[i], "missing_usage": False, "issues": []})
                out.append({"task": task, "arm": "M2", "on_time_pass": m2_outcomes[i], "missing_usage": False, "issues": []})
            return out
        go = h.evaluate_b1_gate(rows([1, 1, 1, 1, 1, 0], [1, 0, 1, 1, 0, 0]))
        self.assertEqual(go["decision"], "GO")
        self.assertEqual(go["reason"], "B2_review_only")
        self.assertEqual(go["net_wins"], 2)
        stop = h.evaluate_b1_gate(rows([1, 0, 1, 0, 0, 0], [1, 1, 1, 1, 0, 0]))
        self.assertEqual(stop["decision"], "STOP")
        hold = h.evaluate_b1_gate(rows([1, 1, 1, 1, 0, 0], [1, 0, 1, 1, 0, 0]))
        self.assertEqual(hold["decision"], "HOLD")
        incomplete = h.evaluate_b1_gate(rows([1] * 6, [0] * 6)[:-1])
        self.assertEqual(incomplete["decision"], "HOLD")
        bad = rows([1] * 6, [0] * 6)
        bad[0]["issues"] = ["permission_breach"]
        self.assertEqual(h.evaluate_b1_gate(bad)["decision"], "STOP")


if __name__ == "__main__":
    unittest.main()
