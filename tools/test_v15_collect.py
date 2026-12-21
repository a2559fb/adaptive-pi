import json
import unittest
from pathlib import Path

import v15_collect
import v15_admission
import v15_cycle


class V15Collect(unittest.TestCase):
    def test_evaluate_v15_failure_priority_and_formal_boundary(self):
        req = v15_collect.REQUIREMENTS
        checks = {"valid": True, "version_status": "match", "failed_ids": [],
                  "case_names": req["repair_cases"]}
        legacy = [{"suite": s, "valid": True, "version_status": "match", "failed_ids": []}
                  for s in req["legacy_suites"]]
        admission = {"cases": {c: True for c in req["admission_cases"]}}
        evidence = {
            "checks": checks, "legacy": legacy,
            "capture": {"status": "pass", "reasons": []},
            "timing": {"status": "pass", "failure_reasons": [], "blocking_reasons": []},
            "admission": admission,
            "formal_isolation": {"status": "pass"},
            "baseline": {"status": "not_run"},
            "field_start": {},
        }
        result = v15_collect.evaluate_v15(evidence, req)
        self.assertEqual(result["daily_runtime_ready"]["status"], "pass")
        self.assertEqual(result["field_capture_ready"]["status"], "pass")
        self.assertEqual(result["feedback_ready"]["status"], "pass")
        self.assertEqual(result["formal_gate_verified"]["status"], "not_verified")
        self.assertEqual(result["field_started"]["status"], "not_started")
        broken = json.loads(json.dumps(evidence))
        broken["checks"]["failed_ids"] = ["long.lines"]
        broken["capture"] = {"status": "blocked", "reasons": ["missing_capture:S"]}
        result = v15_collect.evaluate_v15(broken, req)
        self.assertEqual(result["daily_runtime_ready"]["status"], "fail")
        self.assertEqual(result["field_capture_ready"]["status"], "fail")
        self.assertIn("failed_case:long.lines", result["daily_runtime_ready"]["reasons"])
        # V15 admission offline matrix (includes observer/long-task/sqlite/cycle).
        admission_result = v15_admission.build(Path(__file__).resolve().parents[1])
        self.assertEqual(admission_result["passed"], admission_result["total"], admission_result["cases"])


class V15Json:
    pass


if __name__ == "__main__":
    unittest.main()
