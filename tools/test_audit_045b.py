import json
import tempfile
import unittest
from pathlib import Path

from audit_045b import DATA, reconcile, wire_counts


class ChannelAudit(unittest.TestCase):
    def setUp(self):
        self.b2, self.b3 = (json.loads((DATA / batch / "summary.json").read_text())
                            for batch in ("045-B2", "045-B3"))

    def test_public_data_does_not_prove_wire_contents(self):
        result = reconcile(self.b2, self.b3)
        self.assertEqual([r["first_io"] for r in result.values()], [4058, 6437, 5539, 8332, 8343])
        self.assertEqual(result["M0"]["with_recovery_io"], 7899)
        self.assertEqual(result["M0"]["recovered"], 3)
        for arm in ("M6", "M7"):
            self.assertIsNone(result[arm]["wire_updates_with_value"])
            self.assertEqual(result[arm]["expected_updates_with_value"], 0)
            self.assertEqual(result[arm]["legacy_value_flag_conflict_cells"], 6)
            self.assertEqual(result[arm]["changed_outbound_current_read_cells_reported"], 6)

    def test_incomplete_or_duplicate_costs_fail_closed(self):
        self.b3["episodes"][0]["missing_usage"] = True
        with self.assertRaisesRegex(ValueError, "unknown usage"):
            reconcile(self.b2, self.b3)
        self.b3["episodes"][0] = self.b3["episodes"][1]
        with self.assertRaisesRegex(ValueError, "duplicate"):
            reconcile(self.b2, self.b3)

    def test_wire_counts_fields_not_truthiness_or_read_results(self):
        row = {"wire_requests": 1, "root_requests": 1, "frozen_revision_id": "r2"}
        current = {"revisionId": "r2"}
        wire = {"request_index": 1, "wire_matched": True, "appended_count": 1,
                "appended_update": {"current": current},
                "memory_read_outputs": [{"kind": "original", "record_id": "r2", "content": "new"}]}
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "wire.jsonl"
            path.write_text(json.dumps(wire))
            self.assertEqual(wire_counts(path, row), (1, 0))
            current["value"] = False
            path.write_text(json.dumps(wire))
            self.assertEqual(wire_counts(path, row), (1, 1))
            wire["wire_matched"] = False
            path.write_text(json.dumps(wire))
            with self.assertRaisesRegex(ValueError, "unmatched"):
                wire_counts(path, row)
