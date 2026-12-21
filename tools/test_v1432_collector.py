import hashlib
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

import v1431_collect as collect
import v1432_admission
import v1432_cycle


class V1432Collector(unittest.TestCase):
    def test_evaluate_engineering_failure_priority_and_formal_boundary(self):
        req = collect.REQUIREMENTS
        complete_capture = {
            "status": "pass",
            "scenarios": {s: {"present": True, "blocking_reasons": [], "failure_reasons": []}
                          for s in req["capture_scenarios"]},
        }
        regression = {"valid": True, "kind": "repair", "case_names": req["repair_cases"],
                      "failed_ids": [], "version_status": "match"}
        evidence = {
            "capture": complete_capture,
            "timing": {"status": "pass", "failure_reasons": [], "blocking_reasons": []},
            "regressions": [regression],
            "admission": {"cases": {name: True for name in req["admission_cases"]}},
            "evidence_cases": {"status": "pass", "blocking_reasons": [], "failure_reasons": []},
            "formal_isolation": {"status": "pass"},
            "baseline": {"status": "not_run"},
            "field_start": {"enabled": False},
        }
        result = collect.evaluate_engineering(evidence, req)
        self.assertEqual(result["basic_host_loop"]["status"], "pass")
        self.assertEqual(result["field_ready"]["status"], "pass")
        self.assertEqual(result["formal_gate_verified"]["status"], "not_verified")
        self.assertEqual(result["field_started"]["status"], "not_started")
        # Fail beats blocked and preserves all known reasons.
        broken = json.loads(json.dumps(evidence))
        broken["regressions"][0]["failed_ids"] = ["cf.A0"]
        broken["capture"]["scenarios"]["S"]["blocking_reasons"] = ["capture_missing"]
        result = collect.evaluate_engineering(broken, req)
        self.assertEqual(result["basic_host_loop"]["status"], "blocked")
        self.assertEqual(result["field_ready"]["status"], "fail")
        self.assertIn("failed_case:cf.A0", result["field_ready"]["reasons"])
        # Missing capture only blocks, never passes via all([]).
        missing = json.loads(json.dumps(evidence))
        missing["capture"] = {"status": "blocked", "scenarios": {}}
        result = collect.evaluate_engineering(missing, req)
        self.assertEqual(result["basic_host_loop"]["status"], "blocked")
        self.assertEqual(result["field_ready"]["status"], "blocked")
        # Explicit field start record is the only way to leave not_started.
        started = json.loads(json.dumps(evidence))
        started["field_start"] = {"enabled": True, "started_at": "2026-12-21T00:00:00Z",
                                  "allowed_projects": ["project-a"]}
        self.assertEqual(collect.evaluate_engineering(started, req)["field_started"]["status"], "started")

    def test_regression_and_timing_validation_reject_corruption_and_missing(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            dup = root / "dup.json"
            dup.write_text(json.dumps({"mode": "fixed", "passed": 2, "total": 2, "results": [
                {"name": "a", "ok": True}, {"name": "a", "ok": True}]}))
            got = collect.validate_regression_result(dup)
            self.assertFalse(got["valid"])
            self.assertIn("duplicate_case_id", got["reasons"])
            empty = root / "empty.json"
            empty.write_text(json.dumps({"mode": "fixed", "passed": 0, "total": 0, "results": []}))
            self.assertFalse(collect.validate_regression_result(empty)["valid"])
            mismatch = root / "mismatch.json"
            mismatch.write_text(json.dumps({"candidate_commit": "0" * 40, "mode": "fixed",
                "passed": 1, "total": 1, "results": [{"name": "a", "ok": True}]}))
            got = collect.validate_regression_result(mismatch, candidate_commit="1" * 40)
            self.assertEqual(got["version_status"], "candidate_commit_mismatch")
            self.assertFalse(got["valid"])
            timing = root / "timing.json"
            raw = [{"pair": i + 1, "off_ms": 10, "on_ms": 12, "delta_ms": 2,
                    "on_dropped": 0, "on_errors": 0, "on_event_bytes": 100,
                    "same_requests": True, "same_text": True, "same_file": True} for i in range(30)]
            timing.write_text(json.dumps({"raw": raw}))
            self.assertEqual(collect.validate_timing(timing)["status"], "pass")
            raw[0]["on_dropped"] = 1
            timing.write_text(json.dumps({"raw": raw}))
            got = collect.validate_timing(timing)
            self.assertEqual(got["status"], "fail")
            self.assertIn("pair_1:dropped", got["failure_reasons"])
            summary = collect.validate_timing(timing)["summary"]
            self.assertEqual(summary["pairs"], 30)
            self.assertEqual(summary["valid_delta_samples"], 30)

    def test_independent_admission_cases_pass(self):
        result = v1432_admission.build(Path(__file__).resolve().parents[1])
        self.assertEqual(result["passed"], result["total"], result["cases"])
        self.assertEqual(result["total"], 9)


if __name__ == "__main__":
    unittest.main()
