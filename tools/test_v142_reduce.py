import json
import tempfile
import unittest
from pathlib import Path

import v142_reduce as r


def ev(task, seq, kind, ms, **kw):
    return {"schemaVersion": "adaptive-pi-v1.4.2-events-1", "runId": "run", "taskId": task,
            "branchId": "root", "seq": seq, "clockDomain": "c1", "monotonicMs": ms,
            "eventKind": kind, "sourceRef": f"test:{seq}", "completeness": "complete", **kw}


def open_task(task, ms=0, **kw):
    model = kw.pop("model", "openai-codex/gpt-6.3-astra")
    effort = kw.pop("effort", "low")
    return ev(task, 1, "task_open", ms, sessionId="s", project=kw.pop("project", "p1"),
              family="daily", risk="normal", model=model, effort=effort,
              declaredChecks=kw.pop("declaredChecks", []), authorized=True, **kw)


def settle(task, seq, ms, attempt, inp, out, **kw):
    return ev(task, seq, "settle", ms, attemptId=attempt, inferenceSpanId="span-"+attempt,
              usage={"inputTokens": inp, "outputTokens": out, "cacheReadTokens": 0, "cacheWriteTokens": 0},
              usageSource="message_end", **kw)


def dispatch(task, seq, ms, attempt, model="openai-codex/gpt-6.3-astra", **kw):
    return ev(task, seq, "dispatch", ms, attemptId=attempt, inferenceSpanId="span-"+attempt,
              model=model, effort="low", controlVersion=1, **kw)


class V142Reducer(unittest.TestCase):
    def test_e01_short_task_front_and_absent_window(self):
        events = [
            open_task("t1"),
            dispatch("t1", 2, 100, "a1"),
            settle("t1", 3, 300, "a1", 80, 10),
            ev("t1", 4, "action_start", 301, toolCallId="tool1", tool="edit"),
            ev("t1", 5, "action_end", 500, toolCallId="tool1", tool="edit", requestId="a1",
               material=True, path="a.py", beforeDigest="a", afterDigest="b"),
            dispatch("t1", 6, 600, "a2"),
            settle("t1", 7, 800, "a2", 10, 0),
            ev("t1", 8, "task_terminal", 22000, status="pass"),
        ]
        rows, reports, summary = r.reduce_events(events, cutoff_ms=22000)
        row = rows[0]
        self.assertEqual(row["duration_ms"], 22000)
        self.assertEqual(row["anchors"]["T_plus"]["kind"], "absent")
        self.assertEqual(row["anchors"]["T_plus"]["observed"], 0)
        self.assertEqual(row["front"], {"edited": True, "prefix_io": 90})
        self.assertEqual(row["anchors"]["E"]["observed"], 10)
        # E is bounded because restore/fork eligibility was not supplied.
        self.assertEqual(row["anchors"]["E"]["eligible"], [0, 10])
        self.assertEqual(row["finish"]["eligible"], False)

    def test_e02_two_tasks_same_session_and_overnight_gap(self):
        events = [
            open_task("a", 0), dispatch("a", 2, 10, "a1"), settle("a", 3, 20, "a1", 5, 5),
            ev("a", 4, "task_terminal", 1000, status="pass"),
            open_task("b", 86400000, effort="high", model="openai-codex/gpt-6.3-astra"),
            dispatch("b", 2, 86400100, "b1"), settle("b", 3, 86400200, "b1", 10, 2),
            ev("b", 4, "task_terminal", 86401000, status="pass"),
        ]
        rows, _, _ = r.reduce_events(events, cutoff_ms=86401000)
        self.assertEqual([row["id"] for row in rows], ["a", "b"])
        self.assertEqual(rows[0]["duration_ms"], 1000)
        self.assertEqual(rows[1]["duration_ms"], 1000)
        self.assertEqual(rows[1]["effort"], "high")

    def test_e03_initial_model_deviation_preserved(self):
        events = [
            open_task("t"),
            dispatch("t", 2, 100, "a1"),
            settle("t", 3, 200, "a1", 10, 2),
            dispatch("t", 4, 300, "a2", model="USTC/deepseek-flash"),
            settle("t", 5, 400, "a2", 5, 2),
            ev("t", 6, "task_terminal", 500, status="pass"),
        ]
        rows, _, _ = r.reduce_events(events)
        self.assertEqual(rows[0]["model"], "openai-codex/gpt-6.3-astra")
        self.assertIn("model_deviation:openai-codex/gpt-6.3-astra:USTC/deepseek-flash", rows[0]["protocol_deviations"])
        self.assertIn("protocol_deviation", rows[0]["gaps"])

    def test_e04_window_inclusive_and_t_versus_t_plus(self):
        events = [
            open_task("t"),
            dispatch("t", 2, 1000, "a1"), settle("t", 3, 2000, "a1", 90, 0),
            ev("t", 4, "action_start", 59999, toolCallId="r", tool="read"),
            ev("t", 5, "action_end", 60000, toolCallId="r", tool="read"),
            dispatch("t", 6, 60001, "a2"), settle("t", 7, 60002, "a2", 50, 0),
            ev("t", 8, "action_start", 89999, toolCallId="e", tool="edit"),
            ev("t", 9, "action_end", 90000, toolCallId="e", tool="edit", requestId="a2",
               material=True, path="a.py", beforeDigest="x", afterDigest="y"),
            ev("t", 10, "task_terminal", 100000, status="pass"),
        ]
        rows, reports, _ = r.reduce_events(events)
        anchors = rows[0]["anchors"]
        self.assertEqual(anchors["T"]["observed"], 50)
        self.assertEqual(anchors["T_plus"]["observed"], 0)
        self.assertEqual(anchors["T_plus"]["reason"], "eligibility_unknown")
        # A boundary at 90,001 ms is outside the inclusive window.
        late = [
            open_task("t2"),
            dispatch("t2", 2, 1000, "b1"), settle("t2", 3, 2000, "b1", 90, 0),
            ev("t2", 4, "action_start", 90000, toolCallId="e2", tool="edit"),
            ev("t2", 5, "action_end", 90001, toolCallId="e2", tool="edit", requestId="b1",
               material=True, path="a.py", beforeDigest="x", afterDigest="y"),
            ev("t2", 6, "task_terminal", 95000, status="pass"),
        ]
        late_rows, _, _ = r.reduce_events(late)
        self.assertEqual(late_rows[0]["anchors"]["T"]["observed"], 0)
        self.assertEqual(late_rows[0]["anchors"]["T_plus"]["observed"], 0)

    def test_e05_checks_not_moved_partial_green_invalidation(self):
        events = [
            open_task("t", declaredChecks=["unit", "lint"]),
            dispatch("t", 2, 1000, "a1"), settle("t", 3, 2000, "a1", 10, 2),
            ev("t", 4, "check", 2100, criterion="unit", declaredRequired=True, outcome="fail",
               executed=True, complete=True, artifactDigest="r1", checkerDigest="c1"),
            ev("t", 5, "action_end", 2200, toolCallId="chk1", tool="public_ci"),
            ev("t", 6, "action_start", 2300, toolCallId="ed", tool="edit"),
            ev("t", 7, "action_end", 2400, toolCallId="ed", tool="edit", requestId="a1",
               material=True, path="a.py", beforeDigest="x", afterDigest="y"),
            ev("t", 8, "check", 2500, criterion="unit", declaredRequired=True, outcome="pass",
               executed=True, complete=True, artifactDigest="r2", checkerDigest="c1"),
            ev("t", 9, "action_end", 2600, toolCallId="chk2", tool="public_ci"),
            ev("t", 10, "check", 2700, criterion="lint", declaredRequired=True, outcome="pass",
               executed=True, complete=True, artifactDigest="r2", checkerDigest="c1"),
            ev("t", 11, "action_end", 2800, toolCallId="chk3", tool="public_ci"),
            ev("t", 12, "artifact_change", 2900, path="a.py", beforeDigest="y", afterDigest="z",
               material=True, requestId="a1"),
            ev("t", 13, "check", 3000, criterion="unit", declaredRequired=True, outcome="pass",
               executed=True, complete=True, artifactDigest="r3", checkerDigest="c1"),
            ev("t", 14, "action_end", 3100, toolCallId="chk4", tool="public_ci"),
            ev("t", 15, "task_terminal", 3200, status="pass"),
        ]
        rows, reports, _ = r.reduce_events(events)
        self.assertEqual(rows[0]["anchors"]["C"]["observed"], 0)  # total usage already settled at failed check
        self.assertEqual(rows[0]["anchors"]["C"]["eligible"], [0, 0])  # before edit, not moved
        self.assertIsNotNone(rows[0]["anchors"]["G"]["observed"])
        # G was the first valid green boundary and is not replaced by the later green.
        green_boundaries = [b for b in reports[0]["boundaries"] if b.get("suite_green")]
        self.assertEqual(len(green_boundaries), 1)
        self.assertEqual(rows[0]["finish"]["eligible"], False)
        self.assertEqual(rows[0]["finish"]["reason"], "material_change_after_green")

    def test_e06_no_change_untracked_and_active_child(self):
        events = [
            open_task("nochange", project="p1"),
            dispatch("nochange", 2, 10, "a1"), settle("nochange", 3, 20, "a1", 10, 2),
            ev("nochange", 4, "action_start", 30, toolCallId="e", tool="edit"),
            ev("nochange", 5, "action_end", 40, toolCallId="e", tool="edit", path="a.py",
               beforeDigest="x", afterDigest="x", material=False),
            ev("nochange", 6, "task_terminal", 60, status="pass"),
            open_task("shell", project="p1"),
            dispatch("shell", 2, 10, "b1"), settle("shell", 3, 20, "b1", 10, 2),
            ev("shell", 4, "action_start", 30, toolCallId="sh", tool="bash"),
            ev("shell", 5, "action_end", 40, toolCallId="sh", tool="bash", untracked=True),
            ev("shell", 6, "task_terminal", 60, status="pass"),
            open_task("child", project="p1"),
            dispatch("child", 2, 10, "c1"), settle("child", 3, 20, "c1", 10, 2),
            ev("child", 4, "action_start", 30, toolCallId="x", tool="edit", child=True),
            ev("child", 5, "action_end", 40, toolCallId="other", tool="read"),
            ev("child", 6, "task_terminal", 60, status="pass"),
        ]
        rows, reports, _ = r.reduce_events(events)
        by = {row["id"]: row for row in rows}
        self.assertEqual(by["nochange"]["front"], {"edited": False, "prefix_io": 0})
        self.assertEqual(by["nochange"]["anchors"]["E"]["kind"], "absent")
        self.assertEqual(by["shell"]["anchors"]["E"]["kind"], "unknown")
        self.assertIsNone(by["shell"]["front"])
        child_report = next(rep for rep in reports if rep["taskId"] == "child")
        self.assertEqual(child_report["boundaries"], [])

    def test_e07_retry_dedupe_partial_tail_and_censored(self):
        events = [
            open_task("t"), dispatch("t", 2, 1000, "a1"), settle("t", 3, 2000, "a1", 30, 20),
            dispatch("t", 4, 3000, "a2"), settle("t", 5, 4000, "a2", 30, 20),
            ev("t", 6, "settle", 4100, attemptId="a2", inferenceSpanId="span-a2",
               usage={"inputTokens": 99, "outputTokens": 1}),
            dispatch("t", 7, 5000, "a3"),
            ev("t", 8, "settle", 6000, attemptId="a3", inferenceSpanId="span-a3",
               usage={"inputTokens": 7}),
            ev("t", 9, "task_terminal", 7000, status="pass"),
            open_task("late", project="p2"), dispatch("late", 2, 10, "l1"),
            settle("late", 3, 20, "l1", 5, 1),
        ]
        rows, _, summary = r.reduce_events(events, cutoff_ms=100)
        by = {row["id"]: row for row in rows}
        self.assertIsNone(by["t"]["strong_io"])
        self.assertTrue(by["t"]["missing_usage"])
        self.assertEqual(by["t"]["known_strong_lower_bound"], 100)
        self.assertEqual(by["t"]["unknown_attempts"], 1)
        self.assertTrue(any("duplicate_settle_ignored" in gap for gap in by["t"]["gaps"]))
        self.assertTrue(by["late"]["right_censored"])
        self.assertEqual(by["late"]["outcome"], "censored")

    def test_e10_corrupt_restart_gap_and_formal_gate(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "events.jsonl"
            events = [open_task("t"), dispatch("t", 2, 10, "a1"),
                      settle("t", 3, 20, "a1", 5, 2),
                      ev("t", 4, "task_terminal", 30, status="pass")]
            path.write_text("".join(json.dumps(e) + "\n" for e in events) + "{bad json\n", encoding="utf-8")
            parsed, errors = r.load_events(path)
            self.assertTrue(errors)
            rows, _, summary = r.reduce_events(parsed + [ev("t", 5, "gap", 31, gapReason="buffer_overflow"),
                                                         ev("t", 6, "observer_restart", 32)],
                                               parse_gaps=errors)
            self.assertTrue(any("line_" in gap for gap in summary["gaps"]))
            self.assertIn("buffer_overflow", rows[0]["gaps"])
            cov = r.formal_coverage(rows, registered_task_ids=["t"], manifest_sha256="m",
                                    events=parsed, gaps=summary["gaps"])
            self.assertFalse(cov["decision_input_ready"])
            self.assertEqual(cov["source"], "prospective_unready")

    def test_e11_clock_domains_and_order(self):
        events = [
            open_task("t"),
            ev("t", 3, "dispatch", 30, attemptId="a1", inferenceSpanId="s1", clockDomain="c2",
               model="openai-codex/gpt-6.3-astra", effort="low"),
            ev("t", 1, "settle", 10, attemptId="a1", inferenceSpanId="s1", clockDomain="c2",
               usage={"inputTokens": 5, "outputTokens": 2}),
            ev("t", 4, "task_terminal", 40, status="pass"),
            ev("t", 2, "quiet_boundary", 20, clockDomain="c1"),
        ]
        rows, _, summary = r.reduce_events(events)
        self.assertIsNone(rows[0]["duration_ms"])
        self.assertIn("cross_clock_domain_without_offset", rows[0]["gaps"])
        self.assertIn("event_out_of_order_input", summary["gaps"])

    def test_e12_revoked_and_sensitive_fields_not_disclosed(self):
        events = [
            open_task("ok", project="p1"),
            dispatch("ok", 2, 10, "a1"), settle("ok", 3, 20, "a1", 5, 2),
            ev("ok", 4, "task_terminal", 30, status="pass"),
            {**open_task("secret", project="hidden"), "content": "SENSITIVE_TEST_STRING", "secret": "TOKEN"},
            dispatch("secret", 2, 10, "s1"), settle("secret", 3, 20, "s1", 5, 2),
            ev("secret", 4, "revoke", 25, reason="permission_revoked"),
            ev("secret", 5, "task_terminal", 30, status="pass"),
            ev("ok", 5, "message_sensitive", 31, content="SENSITIVE_TEST_STRING"),
        ]
        rows, reports, summary = r.reduce_events(events)
        self.assertEqual([row["id"] for row in rows], ["ok"])
        encoded = json.dumps([rows, reports, summary], ensure_ascii=False)
        self.assertNotIn("SENSITIVE_TEST_STRING", encoded)
        self.assertNotIn("TOKEN", encoded)
        self.assertNotIn("secret", encoded)
        self.assertTrue(any(g.startswith("revoked_task_suppressed") for g in summary["gaps"]))

    def test_source_is_not_inferred_from_event_validity(self):
        events = [
            open_task("unknown"), dispatch("unknown", 2, 10, "a1"),
            settle("unknown", 3, 20, "a1", 5, 2),
            ev("unknown", 4, "task_terminal", 30, status="pass"),
            open_task("archive", source="archive"), dispatch("archive", 2, 10, "b1"),
            settle("archive", 3, 20, "b1", 5, 2),
            ev("archive", 4, "task_terminal", 30, status="pass"),
        ]
        rows, _, summary = r.reduce_events(events)
        by = {row["id"]: row for row in rows}
        self.assertEqual(by["unknown"]["source"], "unknown")
        self.assertEqual(by["archive"]["source"], "archive")
        cov = r.formal_coverage(
            rows, registered_task_ids=["unknown", "archive"], manifest_sha256="m",
            events=events, gaps=summary["gaps"], frozen=True, registry_reconciled=True,
            registration_ledger_id="test-ledger")
        self.assertFalse(cov["decision_input_ready"])

    def test_formal_coverage_ready_only_with_valid_registry_and_events(self):
        events = [
            open_task("t", declaredChecks=[], source="prospective"), dispatch("t", 2, 10, "a1"),
            settle("t", 3, 20, "a1", 90, 10),
            ev("t", 4, "action_start", 30, toolCallId="e", tool="edit"),
            ev("t", 5, "action_end", 40, toolCallId="e", tool="edit", requestId="a1",
               material=True, path="a.py", beforeDigest="a", afterDigest="b"),
            ev("t", 6, "quiet_boundary", 50, reserved=0, controlStable=True,
               pendingWrites=0, childrenActive=0),
            ev("t", 7, "task_terminal", 22000, status="pass"),
        ]
        rows, _, summary = r.reduce_events(events, cutoff_ms=22000)
        cov = r.formal_coverage(rows, registered_task_ids=["t"], manifest_sha256="manifest",
                                events=events, frozen=True, registry_reconciled=True,
                                registration_ledger_id="test-ledger")
        self.assertTrue(cov["decision_input_ready"])
        self.assertEqual(cov["source"], "prospective_registered")
        for patch in ({"registered_task_ids": ["other"]},
                      {"registration_ledger_id": None},
                      {"frozen": False},
                      {"registry_reconciled": False},
                      {"gaps": ["write_failed"]}):
            args = dict(registered_task_ids=["t"], manifest_sha256="manifest", events=events,
                        frozen=True, registry_reconciled=True, registration_ledger_id="test-ledger")
            args.update(patch)
            bad = r.formal_coverage(rows, **args)
            self.assertFalse(bad["decision_input_ready"], patch)

    def test_baseline_green_does_not_shadow_post_edit_green(self):
        # 1) Pre-edit baseline green -> edit -> post-edit green -> clean terminal.
        events = [
            open_task("t_post", declaredChecks=["unit"]),
            dispatch("t_post", 2, 10, "a1"),
            settle("t_post", 3, 20, "a1", 50, 10),
            ev("t_post", 4, "check", 30, criterion="unit", executed=True, complete=True,
               outcome="pass", artifactDigest="art1", checkerDigest="chk1"),
            ev("t_post", 5, "quiet_boundary", 40, reserved=0, controlStable=True,
               pendingWrites=0, childrenActive=0),
            ev("t_post", 6, "action_start", 50, toolCallId="e1", tool="edit"),
            ev("t_post", 7, "action_end", 60, toolCallId="e1", tool="edit", requestId="a1",
               material=True, path="a.py", beforeDigest="art1", afterDigest="art2"),
            dispatch("t_post", 8, 70, "a2"),
            settle("t_post", 9, 80, "a2", 40, 10),
            ev("t_post", 10, "check", 90, criterion="unit", executed=True, complete=True,
               outcome="pass", artifactDigest="art2", checkerDigest="chk1"),
            ev("t_post", 11, "quiet_boundary", 100, reserved=0, controlStable=True,
               pendingWrites=0, childrenActive=0),
            dispatch("t_post", 12, 110, "a3"),
            settle("t_post", 13, 120, "a3", 20, 5),
            ev("t_post", 14, "task_terminal", 130, status="pass"),
        ]
        rows, _, _ = r.reduce_events(events)
        row = rows[0]
        self.assertTrue(row["finish"]["eligible"])
        self.assertEqual(row["finish"]["reason"], "green_then_no_material_change")
        self.assertEqual(row["finish"]["io"], 25)
        self.assertEqual(row["anchors"]["G"]["evidence_ref"], "boundary:11")

        # 2) Pure read-only task with baseline green and no edit keeps green_before_material.
        readonly_events = [
            open_task("t_ro", declaredChecks=["unit"]),
            dispatch("t_ro", 2, 10, "a1"),
            settle("t_ro", 3, 20, "a1", 50, 10),
            ev("t_ro", 4, "check", 30, criterion="unit", executed=True, complete=True,
               outcome="pass", artifactDigest="art1", checkerDigest="chk1"),
            ev("t_ro", 5, "quiet_boundary", 40, reserved=0, controlStable=True,
               pendingWrites=0, childrenActive=0),
            ev("t_ro", 6, "task_terminal", 50, status="pass"),
        ]
        ro_row = r.reduce_events(readonly_events)[0][0]
        self.assertFalse(ro_row["finish"]["eligible"])
        self.assertEqual(ro_row["finish"]["reason"], "green_before_material")

        # 3) Baseline green -> edit -> post-edit green -> another edit -> check.
        after_events = [
            *events[:11],
            ev("t_post", 12, "action_start", 110, toolCallId="e2", tool="edit"),
            ev("t_post", 13, "action_end", 120, toolCallId="e2", tool="edit", requestId="a2",
               material=True, path="a.py", beforeDigest="art2", afterDigest="art3"),
            ev("t_post", 14, "check", 130, criterion="unit", executed=True, complete=True,
               outcome="pass", artifactDigest="art3", checkerDigest="chk1"),
            ev("t_post", 15, "task_terminal", 140, status="pass"),
        ]
        after_row = r.reduce_events(after_events)[0][0]
        self.assertFalse(after_row["finish"]["eligible"])
        self.assertEqual(after_row["finish"]["reason"], "material_change_after_green")


if __name__ == "__main__":
    unittest.main()
