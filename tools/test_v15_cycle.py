import hashlib
import json
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

import v15_cycle


class V15Cycle(unittest.TestCase):
    def template(self):
        return v15_cycle.load_yaml(Path(__file__).resolve().parents[1] / "experiments/manifests/adaptive-pi-v1.5-field.yaml")

    def test_template_validation_and_start_refusals(self):
        tpl = self.template()
        self.assertTrue(v15_cycle.validate_template(tpl)["valid"])
        bad = json.loads(json.dumps(tpl))
        bad["privacy"]["raw_content_in_research"] = True
        bad["enabled"] = True
        result = v15_cycle.validate_template(bad)
        self.assertFalse(result["valid"])
        self.assertIn("template_must_be_disabled", result["reasons"])
        now = datetime(2026, 12, 21, tzinfo=timezone.utc)
        refused = v15_cycle.prepare_start(tpl, project_binding="p", project_root="/tmp/p", now=now)
        self.assertFalse(refused["ready"])
        self.assertIn("empty_project_allowlist", refused["reasons"])
        ready_tpl = json.loads(json.dumps(tpl))
        ready_tpl["scope"]["project_allowlist"] = ["p"]
        ok = v15_cycle.prepare_start(ready_tpl, project_binding="p", project_root="/tmp/p", now=now)
        self.assertTrue(ok["ready"])
        mismatch = v15_cycle.prepare_start(ready_tpl, project_binding="other", project_root="/tmp/p", now=now)
        self.assertIn("project_not_allowlisted", mismatch["reasons"])

    def test_cycle_stop_limits_restart_and_idempotent_enrollment(self):
        tpl = self.template()
        tpl["scope"]["project_allowlist"] = ["p"]
        now = datetime(2026, 12, 21, tzinfo=timezone.utc)
        with tempfile.TemporaryDirectory() as td:
            cycle = Path(td) / "cycle"
            started = v15_cycle.start_cycle(tpl, cycle_dir=cycle, cycle_id="c1",
                                            project_binding="p", project_root="/tmp/project",
                                            now=now)
            self.assertTrue(started["started"], started)
            again = v15_cycle.start_cycle(tpl, cycle_dir=cycle, cycle_id="c1",
                                          project_binding="p", project_root="/tmp/project", now=now)
            self.assertFalse(again["started"])
            self.assertIn("collector_busy", again["reasons"])
            for i in range(19):
                got = v15_cycle.enroll_task(cycle, study_task_id=f"t{i:02}", project_binding="p",
                                            initial_resource="USTC/deepseek-flash", initial_effort="low",
                                            now=now + timedelta(minutes=i))
                self.assertTrue(got["enrolled"])
                self.assertEqual(got["state"]["state"], "active")
            twentieth = v15_cycle.enroll_task(cycle, study_task_id="t19", project_binding="p",
                                              initial_resource="USTC/deepseek-flash", initial_effort="low",
                                              now=now + timedelta(minutes=20))
            self.assertTrue(twentieth["enrolled"])
            self.assertEqual(twentieth["state"]["state"], "draining")
            extra = v15_cycle.enroll_task(cycle, study_task_id="t20", project_binding="p",
                                          initial_resource="USTC/deepseek-flash", initial_effort="low",
                                          now=now + timedelta(minutes=21))
            self.assertFalse(extra["enrolled"])
            duplicate = v15_cycle.enroll_task(cycle, study_task_id="t00", project_binding="p",
                                              initial_resource="USTC/deepseek-flash", initial_effort="low",
                                              now=now + timedelta(minutes=22))
            self.assertTrue(duplicate.get("duplicate"))
            # Restart count comes from enrollment ledger, not results.
            self.assertEqual(len(v15_cycle.load_enrollment(cycle)), 20)
            # Deadline state expires regardless of accepted count.
            manifest = json.loads((cycle / "manifest.json").read_text())
            later = v15_cycle.cycle_state(manifest, now=now + timedelta(hours=169), accepted_tasks=3)
            self.assertEqual(later["state"], "expired")
            self.assertFalse(later["can_enroll"])
            regression = v15_cycle.cycle_state(manifest, now=now - timedelta(minutes=1), accepted_tasks=0)
            self.assertEqual(regression["state"], "quarantined")

    def test_layered_summary_and_feedback_revocation(self):
        with tempfile.TemporaryDirectory() as td:
            cycle = Path(td) / "cycle"
            cycle.mkdir()
            (cycle / "manifest.json").write_text(json.dumps({
                "cycle_id": "c1", "cycle": {"started_at": "2026-12-21T00:00:00Z",
                "deadline_at": "2026-12-28T00:00:00Z", "max_accepted_tasks": 20}}))
            (cycle / "enrollment.jsonl").write_text("\n".join([
                json.dumps({"study_task_id": "tsealed"}), json.dumps({"study_task_id": "tcrash"}),
                json.dumps({"study_task_id": "tmissing"}),
            ]) + "\n")
            def write_run(run_id, events, *, close=True):
                d = cycle / "runs" / run_id
                d.mkdir(parents=True)
                raw = "".join(json.dumps(e) + "\n" for e in events).encode()
                (d / "events.jsonl").write_bytes(raw)
                if close:
                    receipt = {
                        "schema": "adaptive-pi-v1.4.3.2-close-1", "closed": True, "complete": True,
                        "runId": run_id, "event_count": len(events),
                        "events_sha256": hashlib.sha256(raw).hexdigest(),
                        "attempted": len(events), "accepted": len(events),
                        "written": len(events), "pending": 0, "dropped": 0, "errors": 0,
                    }
                    (d / "close.json").write_text(json.dumps(receipt))
            ev = [
                {"schemaVersion": "adaptive-pi-v1.4.3.1-events-1", "runId": "r1", "taskId": "tsealed",
                 "branchId": "root", "seq": 1, "clockDomain": "mock", "monotonicMs": 1,
                 "eventKind": "task_open", "source": "field_observation", "project": "p",
                 "model": "USTC/deepseek-flash", "effort": "low", "declaredChecks": []},
                {"schemaVersion": "adaptive-pi-v1.4.3.1-events-1", "runId": "r1", "taskId": "tsealed",
                 "branchId": "root", "seq": 2, "clockDomain": "mock", "monotonicMs": 2,
                 "eventKind": "task_terminal", "status": "pass"},
            ]
            write_run("r1", ev)
            # Idle sealed run: zero events and zero-count receipt.
            idle = cycle / "runs" / "idle"
            idle.mkdir(parents=True)
            empty = b""
            (idle / "events.jsonl").write_bytes(empty)
            (idle / "close.json").write_text(json.dumps({
                "closed": True, "complete": True, "runId": "idle", "event_count": 0,
                "events_sha256": hashlib.sha256(empty).hexdigest(),
                "attempted": 0, "accepted": 0, "written": 0, "pending": 0, "dropped": 0, "errors": 0}))
            crash_events = [dict(ev[0], runId="r2", taskId="tcrash")]
            write_run("r2", crash_events, close=False)
            fb = cycle / "feedback"
            fb.mkdir()
            (fb / "feedback.jsonl").write_text("\n".join([
                json.dumps({"feedbackId": "f1", "verdict": "good"}),
                json.dumps({"feedbackId": "f2", "verdict": "failed", "revoked": True, "supersedes": "f1"}),
            ]) + "\n")
            first = v15_cycle.summarize_cycle_v15(cycle)
            second = v15_cycle.summarize_cycle_v15(cycle)
            self.assertEqual(first, second)
            self.assertEqual(first["verified_row_count"], 1)
            self.assertEqual(first["partial_row_count"], 1)
            self.assertEqual(first["idle_run_count"], 1)
            self.assertEqual(first["missing_enrollment"], ["tmissing"])
            self.assertEqual(first["unenrolled_rows"], [])
            self.assertIn("tcrash", {row["taskId"] for row in first["partial_rows"]})
            self.assertEqual(first["feedback"]["effective"], 0)
            self.assertEqual(first["feedback"]["revoked"], 2)
            report = v15_cycle.render_report(first)
            self.assertIn("Primary statistics include only verified sealed rows", report)
            self.assertNotIn("Astra savings=yes", report)


if __name__ == "__main__":
    unittest.main()
