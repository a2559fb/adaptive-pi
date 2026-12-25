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

    def test_lowercase_ustc_and_custom_strong_cheap_resources_and_child_usage(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            run_dir = root / "runs" / "r1"
            run_dir.mkdir(parents=True)
            events = [
                {"schemaVersion": "adaptive-pi-v1.4.3.1-events-1", "runId": "r1", "taskId": "t1",
                 "branchId": "root", "seq": 1, "clockDomain": "host-monotonic", "monotonicMs": 1,
                 "eventKind": "task_open", "source": "field_observation", "project": "p",
                 "model": "Proxy/Kimi-K3.1-Pro", "effort": "high", "declaredChecks": []},
                {"schemaVersion": "adaptive-pi-v1.4.3.1-events-1", "runId": "r1", "taskId": "t1",
                 "branchId": "root", "seq": 2, "clockDomain": "host-monotonic", "monotonicMs": 2,
                 "eventKind": "dispatch", "attemptId": "a1", "inferenceSpanId": "s1",
                 "model": "Proxy/Kimi-K3.1-Pro", "effort": "high"},
                {"schemaVersion": "adaptive-pi-v1.4.3.1-events-1", "runId": "r1", "taskId": "t1",
                 "branchId": "child:consult", "seq": 3, "clockDomain": "host-monotonic", "monotonicMs": 3,
                 "eventKind": "dispatch", "attemptId": "c1", "inferenceSpanId": "c1",
                 "model": "ustc/deepseek-flash", "child": True},
                {"schemaVersion": "adaptive-pi-v1.4.3.1-events-1", "runId": "r1", "taskId": "t1",
                 "branchId": "child:consult", "seq": 4, "clockDomain": "host-monotonic", "monotonicMs": 4,
                 "eventKind": "settle", "attemptId": "c1", "inferenceSpanId": "c1", "child": True,
                 "usage": {"inputTokens": 10, "outputTokens": 5, "cacheReadTokens": 0, "cacheWriteTokens": 0},
                 "usageSource": "child_usage", "status": "completed"},
                {"schemaVersion": "adaptive-pi-v1.4.3.1-events-1", "runId": "r1", "taskId": "t1",
                 "branchId": "root", "seq": 5, "clockDomain": "host-monotonic", "monotonicMs": 5,
                 "eventKind": "settle", "attemptId": "a1", "inferenceSpanId": "s1",
                 "usage": {"inputTokens": 100, "outputTokens": 20, "cacheReadTokens": 0, "cacheWriteTokens": 0},
                 "usageSource": "message_end", "status": "stop"},
                {"schemaVersion": "adaptive-pi-v1.4.3.1-events-1", "runId": "r1", "taskId": "t1",
                 "branchId": "root", "seq": 6, "clockDomain": "host-monotonic", "monotonicMs": 6,
                 "eventKind": "task_terminal", "status": "pass"},
            ]
            raw = "".join(json.dumps(e) + "\n" for e in events).encode()
            (run_dir / "events.jsonl").write_bytes(raw)
            close = {
                "closed": True, "complete": True, "runId": "r1", "event_count": len(events),
                "events_sha256": hashlib.sha256(raw).hexdigest(), "attempted": len(events),
                "accepted": len(events), "written": len(events), "pending": 0, "dropped": 0, "errors": 0,
            }
            close_raw = json.dumps(close).encode()
            (run_dir / "close.json").write_bytes(close_raw)
            manifest = {
                "schema": "adaptive-pi-v1.5.1-manifest-1", "cycle_id": "c1",
                "purpose": "descriptive_only", "source": "field_observation",
                "project_binding": "p", "template_sha256": "t",
                "cycle": {"started_at": "2026-12-21T00:00:00Z", "deadline_at": "2026-12-28T00:00:00Z",
                          "timezone": "Asia/Shanghai"},
                "analysis": {"strong_resources": ["Proxy/Kimi-K3.1-Pro"], "cheap_resources": ["ustc/deepseek-flash"]},
            }
            (root / "manifest.json").write_text(json.dumps(manifest))
            snapshot = {
                "schema": cycle.SNAPSHOT_SCHEMA, "snapshot_version": 1, "provisional": False,
                "cycle": {
                    "cycle_id": "c1", "project_binding": "p", "template_sha256": "t",
                    "manifest_digest": hashlib.sha256((root / "manifest.json").read_bytes()).hexdigest(),
                    "state": "sealed", "sealed_at": "2026-12-21T01:00:00Z",
                    "started_at": "2026-12-21T00:00:00Z", "deadline_at": "2026-12-28T00:00:00Z",
                    "max_tasks": 20,
                },
                "enrollments": [{
                    "study_task_id": "t1", "ordinal": 1, "run_id": "r1", "project_id": "p",
                    "source": "field_observation", "owner_generation": 1,
                    "initial_resource": "Proxy/Kimi-K3.1-Pro", "initial_effort": "high", "state": "completed",
                }],
                "bindings": [{
                    "run_id": "r1", "project_id": "p", "generation": 1, "relative_dir": "runs/r1",
                    "close_receipt_digest": hashlib.sha256(close_raw).hexdigest(),
                }],
                "feedback": [], "episodes": [], "episode_tasks": [],
            }
            snapshot["snapshot_digest"] = hashlib.sha256(compact(snapshot).encode()).hexdigest()
            (root / "snapshot.json").write_text(json.dumps(snapshot))
            report = cycle.reconcile_cycle(root)
            self.assertEqual(report["counts"]["verified"], 1)
            self.assertEqual(report["counts"]["quarantined_enrolled"], 0)
            self.assertEqual(report["resources"]["totals"]["strong_io"], 120)
            self.assertEqual(report["resources"]["totals"]["flash_io"], 15)
            self.assertEqual(report["resources"]["totals"]["other_io"], 0)
            self.assertEqual(report["resources"]["totals"]["team_io"], 135)
            self.assertEqual(report["resources"]["astra_savings_ratio"], "N/A")

            # Also verify default lowercase ustc/deepseek-flash matches FLASH bucket.
            events2 = [dict(e, model="ustc/deepseek-flash") if e.get("model") == "Proxy/Kimi-K3.1-Pro" else e for e in events]
            raw2 = "".join(json.dumps(e) + "\n" for e in events2).encode()
            (run_dir / "events.jsonl").write_bytes(raw2)
            close2 = dict(close, events_sha256=hashlib.sha256(raw2).hexdigest())
            close2_raw = json.dumps(close2).encode()
            (run_dir / "close.json").write_bytes(close2_raw)
            manifest2 = {k: v for k, v in manifest.items() if k != "analysis"}
            (root / "manifest.json").write_text(json.dumps(manifest2))
            snapshot["cycle"]["manifest_digest"] = hashlib.sha256((root / "manifest.json").read_bytes()).hexdigest()
            snapshot["enrollments"][0]["initial_resource"] = "ustc/deepseek-flash"
            snapshot["bindings"][0]["close_receipt_digest"] = hashlib.sha256(close2_raw).hexdigest()
            snapshot.pop("snapshot_digest", None)
            snapshot["snapshot_digest"] = hashlib.sha256(compact(snapshot).encode()).hexdigest()
            (root / "snapshot.json").write_text(json.dumps(snapshot))
            report2 = cycle.reconcile_cycle(root)
            self.assertEqual(report2["resources"]["pure_flash_cycle"], True)
            self.assertEqual(report2["resources"]["totals"]["flash_io"], 135)
            self.assertEqual(report2["resources"]["totals"]["other_io"], 0)


if __name__ == "__main__":
    unittest.main()
