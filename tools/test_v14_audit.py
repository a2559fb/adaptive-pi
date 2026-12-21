import json
import tempfile
import unittest
from pathlib import Path

import audit_047d as a

ROOT = Path(__file__).resolve().parents[1]


class V14Audit(unittest.TestCase):
    def test_public_047d_reconciles_and_marks_private_gaps_unknown(self):
        summary = ROOT / "experiments/data/v1.4/047-D/summary.json"
        audit, rows = a.audit_public(summary)
        self.assertEqual((audit["path_A_strong_io"], audit["path_F_strong_io"],
                          audit["path_F_flash_io"], audit["triggered_pairs"]),
                         (46733, 36232, 21262, 2))
        self.assertEqual(audit["A_on_time_pass"], 5)
        self.assertEqual(audit["F_on_time_pass"], 5)
        self.assertIn("unavailable", audit["suffix_audit"])
        self.assertEqual(len(rows), 6)
        self.assertTrue(all(r["suffix_A_strong_io"] is None for r in rows))
        self.assertEqual(audit["physical_usage"]["requests"], 62)

    def test_public_audit_rejects_duplicate_or_missing_rows(self):
        summary = ROOT / "experiments/data/v1.4/047-D/summary.json"
        data = json.loads(summary.read_text(encoding="utf-8"))
        bad = {**data, "rows": data["rows"][:-1]}
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "summary.json"
            path.write_text(json.dumps(bad), encoding="utf-8")
            with self.assertRaises(ValueError):
                a.audit_public(path)

    def test_segment_classification_separates_modify_verify_delivery(self):
        with tempfile.TemporaryDirectory() as tmp:
            trace = Path(tmp) / "trace.jsonl"
            events = [
                {"type": "root_request", "status": "started", "startedAt": 1, "resourceId": a.ASTRA},
                {"type": "root_inference", "status": "completed", "startedAt": 1, "endedAt": 2,
                 "resourceId": a.ASTRA, "usage": {"inputTokens": 10, "outputTokens": 5},
                 "metadata": {"stopReason": "toolUse"}},
                {"type": "action", "startedAt": 2, "metadata": {"toolName": "edit", "writes": [{"kind": "file", "id": "a.py"}]}},
                {"type": "root_request", "status": "started", "startedAt": 3, "resourceId": a.ASTRA},
                {"type": "root_inference", "status": "completed", "startedAt": 3, "endedAt": 4,
                 "resourceId": a.ASTRA, "usage": {"inputTokens": 5, "outputTokens": 3},
                 "metadata": {"stopReason": "stop"}},
            ]
            trace.write_text("".join(json.dumps(e) + "\n" for e in events), encoding="utf-8")
            segments = a.parse_trace_segments(trace)
            self.assertEqual(len(segments), 2)
            cat1, _, _ = a.classify_segment(segments[0], set(), None)
            cat2, _, _ = a.classify_segment(segments[1], set(), None)
            self.assertEqual(cat1, "modify")
            self.assertEqual(cat2, "delivery")
            self.assertEqual(a._noncached(segments[0]["inference"]["usage"]), 15)


if __name__ == "__main__":
    unittest.main()
