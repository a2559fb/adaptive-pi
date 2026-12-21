import json
import unittest
from pathlib import Path

import v1431_evidence


class V1431Evidence(unittest.TestCase):
    def test_python_cases_and_legacy_reserved_sensitivity(self):
        result = v1431_evidence.build(Path(__file__).resolve().parents[1])
        cases = result["cases"]
        for name in ("pass_two_checkers", "noop_writeback"):
            self.assertTrue(cases[name]["finish"]["eligible"], name)
            self.assertGreater(cases[name]["finish"]["io"], 0, name)
        for name in ("single_fail", "duplicate_fail", "missing_digest",
                     "edit_after_green_before_boundary", "quiet_before_green",
                     "no_snapshot", "pending_settle", "serial_tools_batch",
                     "edit_after_boundary"):
            finish = cases[name]["finish"]
            self.assertFalse(finish["eligible"] and isinstance(finish["io"], (int, float)) and finish["io"] > 0, name)
        self.assertEqual(cases["edit_after_boundary"]["finish"]["reason"], "material_change_after_green")
        self.assertIn("host_boundary_unqualified", cases["pending_settle"]["gaps"])
        self.assertIn("batch_unknown", cases["serial_tools_batch"]["gaps"])
        legacy = result["legacy_A_reserved_sensitivity"]
        self.assertEqual(legacy["reserved_finish_io"], 0)
        self.assertTrue(legacy["reserved_deterministic_eligibility_lost"])
        self.assertIn("host_boundary_unqualified", legacy["reserved_gaps"])

    def test_ts_shared_fixture_states(self):
        result = v1431_evidence.build(Path(__file__).resolve().parents[1])
        self.assertEqual(result["ts_evidence"]["pass_two_checkers"]["status"], "current")
        self.assertEqual(result["ts_evidence"]["single_fail"]["status"], "changed")
        self.assertEqual(result["ts_evidence"]["missing_digest"]["status"], "unknown")
        self.assertEqual(result["ts_evidence"]["missing_digest"]["reason"], "artifact_digest_missing")
        self.assertEqual(result["ts_evidence"]["edit_after_green_before_boundary"]["status"], "changed")
        self.assertEqual(result["ts_evidence"]["undeclared_ignored"]["status"], "current")
        self.assertNotIn("RAW", json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    unittest.main()
