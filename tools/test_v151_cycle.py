import hashlib
import json
import tempfile
import unittest
from pathlib import Path

import v151_cycle as cycle


def compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


class V151Cycle(unittest.TestCase):
    def test_snapshot_digest_and_manifest_validation(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            manifest = {"schema": "adaptive-pi-v1.5.1-manifest-1", "cycle_id": "c1",
                        "purpose": "descriptive_only", "source": "field_observation",
                        "project_binding": "p", "template_sha256": "t",
                        "cycle": {"started_at": "2026-12-21T00:00:00Z", "deadline_at": "2026-12-28T00:00:00Z",
                                  "timezone": "Asia/Shanghai"}}
            (root / "manifest.json").write_text(json.dumps(manifest))
            snapshot = {"schema": cycle.SNAPSHOT_SCHEMA, "snapshot_version": 1,
                        "provisional": False, "cycle": {
                            "cycle_id": "c1", "project_binding": "p", "template_sha256": "t",
                            "manifest_digest": hashlib.sha256((root / "manifest.json").read_bytes()).hexdigest(),
                            "state": "sealed", "sealed_at": "2026-12-21T01:00:00Z",
                            "started_at": "2026-12-21T00:00:00Z", "deadline_at": "2026-12-28T00:00:00Z",
                            "max_tasks": 20},
                        "enrollments": [], "bindings": [], "feedback": [], "episodes": [], "episode_tasks": []}
            snapshot["snapshot_digest"] = hashlib.sha256(compact(snapshot).encode()).hexdigest()
            (root / "snapshot.json").write_text(json.dumps(snapshot))
            with self.assertRaises(cycle.ReportError) as ctx:
                cycle.reconcile_cycle(root)
            self.assertEqual(str(ctx.exception), "sealed_empty_cycle_no_success_report")
            self.assertEqual(ctx.exception.exit_code, 1)
            snapshot["provisional"] = True
            (root / "snapshot.json").write_text(json.dumps(snapshot))
            with self.assertRaises(cycle.ReportError) as ctx:
                cycle.reconcile_cycle(root)
            self.assertEqual(str(ctx.exception), "snapshot_digest_mismatch")
            self.assertEqual(ctx.exception.exit_code, 2)
            bad_manifest = dict(manifest, cycle=dict(manifest["cycle"], timezone="Not/A_Zone"))
            (root / "manifest.json").write_text(json.dumps(bad_manifest))
            with self.assertRaises(cycle.ReportError) as ctx:
                cycle.reconcile_cycle(root)
            self.assertEqual(str(ctx.exception), "manifest_timezone_invalid")


if __name__ == "__main__":
    unittest.main()
