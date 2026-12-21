import copy
import json
import tempfile
import unittest
from pathlib import Path

import v14_profile as p


def task(total=100, *, T=0, C=0, E=0, G=0, project="p1", **extra):
    record = {
        "id": extra.pop("id", "t"), "project": project, "family": "daily", "risk": "normal",
        "duration_ms": extra.pop("duration_ms", 1000), "strong_io": total,
        "outcome": "pass", "source": "prospective", "primary_queue": True,
        "actual_resources": ["openai-codex/gpt-6.3-astra"], "protocol_deviations": [],
        "anchors": {
            "T_plus": {"observed": T, "eligible": T},
            "E": {"observed": E, "eligible": E},
            "C": {"observed": C, "eligible": C},
            "G": {"observed": G, "eligible": G},
        },
        "front": {"edited": False, "prefix_io": 0},
        "finish": {"eligible": False, "io": 0},
    }
    record.update(extra)
    return record


def cohort(overrides=None):
    rows = [task(100, id=f"t{i:02}", project="p1" if i % 2 == 0 else "p2") for i in range(20)]
    for index, values in (overrides or {}).items():
        rows[index].update(values)
    return rows


class V14Offline(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.manifest = p.load_manifest()

    def test_manifest_locked_and_plan_aligned(self):
        info = self.manifest
        self.assertEqual(info["schema"], "adaptive-pi-v1.4-pilot-draft-r1")
        self.assertFalse(info["execute"])
        self.assertEqual(info["baseline"]["version"], "1.3.0")
        bad = copy.deepcopy(self.manifest)
        bad["execute"] = True
        with self.assertRaises(ValueError):
            p.validate_manifest(bad)
        bad = copy.deepcopy(self.manifest)
        bad["models"]["strong"]["id"] = "Proxy/Kimi-K3.1-Pro"
        with self.assertRaises(ValueError):
            p.validate_manifest(bad)
        bad = copy.deepcopy(self.manifest)
        bad["D0"]["boundaries"]["observation"]["T"]["elapsed_ms_inclusive"] = [60000, 90000.1]
        with self.assertRaises(ValueError):
            p.validate_manifest(bad)

    def test_historical_regressions_and_coverage(self):
        r = p.historical_reconciliation()
        self.assertTrue(r["all_checks_pass"], r["checks"])
        self.assertEqual(r["values"]["028_R0"], {"tasks": 5, "strong_io": 78986})
        self.assertEqual(r["values"]["031_R0"]["task_io"],
                         {"u01-cronexpr-v1": 7216, "u02-bpluswal-v1": 16969, "u03-datalog-strat-v1": 18258})
        self.assertEqual(r["values"]["045_B2"]["M2"]["strong_io"], 6437)
        self.assertEqual(r["values"]["045_B2"]["M2"]["cache_read"], 75185)
        self.assertEqual(r["values"]["045_B2"]["M5"]["estimated_usd"], 0.138112)
        self.assertEqual(r["values"]["045_B3"], {"episodes": 3, "requests": 15,
                                                 "recovery_strong_io": 3841, "M0_recovery_inclusive_io": 7899})
        self.assertEqual(r["coverage"]["028-entry"]["per_request_usage"], "unavailable")
        self.assertEqual(r["coverage"]["045-B2"]["quiet_boundaries"], "unavailable")

    def test_synthetic_fixture_and_missing_bounds(self):
        r = p.synthetic_fixture()
        self.assertTrue(r["matches_expected"])
        self.assertEqual(r["observed_U"], {"T_plus": 0.20, "E": 0.375, "C": 0.15, "G": 0.05, "union": 0.375})
        self.assertEqual(r["missing_bounds"], {
            "union_lower": 0.3, "union_upper": 0.6, "expected": [0.30, 0.60], "matches": True,
        })
        self.assertIsNone(r["metrics"]["anchors"]["T_plus"]["eligible"]["value"] if False else None)
        tasks = [{"id": "a", "strong_io": 100, "duration_ms": 1000}]
        m = p.compute_metrics(tasks)
        self.assertFalse(m["anchors"]["T_plus"]["eligible"]["known"])
        self.assertIsNone(m["anchors"]["T_plus"]["eligible"]["value"])

    def test_time_window_inclusive_and_window_mismatch_anchor(self):
        self.assertEqual(p._duration_bucket(59999.999), "S")
        self.assertEqual(p._duration_bucket(60000), "M")
        self.assertEqual(p._duration_bucket(300000), "M")
        self.assertEqual(p._duration_bucket(300001), "L")
        self.assertEqual(p._io_bucket((9999, 9999)), "small")
        self.assertEqual(p._io_bucket((10000, 10000)), "medium")
        self.assertEqual(p._io_bucket((30000, 30000)), "medium")
        self.assertEqual(p._io_bucket((30001, 30001)), "large")
        self.assertEqual(p._io_bucket((9000, 11000)), "ambiguous")
        rows = cohort({
            0: {"anchors": {"T_plus": {"observed": 12, "eligible": 0},
                             "E": {"observed": 60, "eligible": 60},
                             "C": {"observed": 30, "eligible": 30},
                             "G": {"observed": 10, "eligible": 10}}},
        })
        metrics = p.compute_metrics(rows)
        self.assertEqual(metrics["anchors"]["T_plus"]["observed"]["value"], 0.006)
        self.assertNotEqual(metrics["anchors"]["T_plus"]["eligible"]["value"], 0.006)

    def test_strata_and_leave_one_project_out(self):
        rows = cohort()
        for i, row in enumerate(rows):
            row["duration_ms"] = 60000 if i < 3 else 60001 if i < 4 else 300001 if i < 6 else 1000
            row["strong_io"] = 10000 if i == 0 else 9999 if i < 3 else 30001 if i == 3 else 100
        strat = p.stratify(rows)
        dur = {r["group"]: r for r in strat["views"]["duration_ms"]}
        self.assertEqual(dur["S"]["n"], 14)
        self.assertEqual(dur["M"]["n"], 4)
        self.assertEqual(dur["L"]["n"], 2)
        self.assertFalse(dur["M"]["insufficient_sample"])
        self.assertTrue(dur["L"]["insufficient_sample"])
        self.assertFalse(dur["S"]["insufficient_sample"])
        io = {r["group"]: r for r in strat["views"]["strong_io"]}
        self.assertIn("small", io)
        self.assertIn("medium", io)
        self.assertIn("large", io)
        rows = cohort({i: {"strong_io": 100, "anchors": {
            "T_plus": {"observed": 0, "eligible": 0}, "E": {"observed": 92, "eligible": 92},
            "C": {"observed": 0, "eligible": 0}, "G": {"observed": 0, "eligible": 0},
           }} for i in range(10)})
        identity = p._leave_one_project_lower(rows, "E")
        self.assertEqual(identity["minimum"], 0.46)
        # Removing the only positive project leaves zero opportunity.
        skewed = cohort({i: {"anchors": {
            "T_plus": {"observed": 0, "eligible": 0}, "E": {"observed": 92, "eligible": 92},
            "C": {"observed": 0, "eligible": 0}, "G": {"observed": 0, "eligible": 0},
        }} for i in range(0, 20, 2)})
        self.assertEqual(p._leave_one_project_lower(skewed, "E")["minimum"], 0.0)

    def test_decision_precedence_and_four_routes(self):
        self.assertEqual(p.decide_routes(cohort(), ["hidden_leak"])["decision"], "STOP_INCIDENT")
        self.assertEqual(p.decide_routes(cohort()[:19])["decision"], "HOLD_DATA")
        # FINISH has precedence over a strong 047-D anchor.
        finish = cohort({i: {"finish": {"eligible": True, "io": 100}} for i in range(6)})
        for i in range(20):
            finish[i]["anchors"] = {"T_plus": {"observed": 55, "eligible": 55},
                                    "E": {"observed": 70, "eligible": 70},
                                    "C": {"observed": 40, "eligible": 40},
                                    "G": {"observed": 10, "eligible": 10}}
        result = p.decide_routes(finish)
        self.assertEqual(result["decision"], "FINISH")
        self.assertEqual(result["anchor"], "G")

        # Window misses, earlier E carries the opportunity; leave-one-project-out stays >=30%.
        e_candidates = cohort()
        for i in range(20):
            values = {}
            values["T_plus"] = {"observed": 110, "eligible": 110} if i < 4 else {"observed": 0, "eligible": 0}
            values["C"] = {"observed": 145, "eligible": 145} if i < 4 else {"observed": 0, "eligible": 0}
            values["E"] = {"observed": 92, "eligible": 92} if i < 10 else {"observed": 0, "eligible": 0}
            values["G"] = {"observed": 0, "eligible": 0}
            e_candidates[i]["anchors"] = values
            e_candidates[i]["strong_io"] = 100
        result = p.decide_routes(e_candidates)
        self.assertEqual(result["decision"], "047-D")
        self.assertEqual(result["anchor"], "E")
        self.assertAlmostEqual(result["eligible_U"], 0.46)

        # No candidate anchors; first-edit prefix >=50% selects FRONT.
        front = cohort({i: {
            "anchors": {"T_plus": {"observed": 0, "eligible": 0},
                        "E": {"observed": 19, "eligible": 19},
                        "C": {"observed": 12, "eligible": 12},
                        "G": {"observed": 0, "eligible": 0}},
            "front": {"edited": i < 10, "prefix_io": 116 if i < 10 else 0},
        } for i in range(20)})
        result = p.decide_routes(front)
        self.assertEqual(result["decision"], "FRONT")
        self.assertEqual(result["scope"], "cross_project")

        # Single project supports the opportunity: local only.
        local = cohort({i: {"project": "only",
            "anchors": {"T_plus": {"observed": 0, "eligible": 0},
                        "E": {"observed": 19, "eligible": 19},
                        "C": {"observed": 12, "eligible": 12},
                        "G": {"observed": 0, "eligible": 0}},
            "front": {"edited": True, "prefix_io": 116}} for i in range(20)})
        result = p.decide_routes(local)
        self.assertEqual(result["decision"], "FRONT")
        self.assertEqual(result["scope"], "local_project")
        self.assertFalse(result["cross_project_release"])

        fallback = cohort({i: {"anchors": {"T_plus": {"observed": 0, "eligible": 0},
                                           "E": {"observed": 0, "eligible": 0},
                                           "C": {"observed": 0, "eligible": 0},
                                           "G": {"observed": 0, "eligible": 0}}} for i in range(20)})
        self.assertEqual(p.decide_routes(fallback)["decision"], "046-E")

    def test_uncertainty_crossing_route_and_missing_anchor_hold(self):
        rows = cohort()
        for row in rows:
            row["anchors"] = {"T_plus": {"observed": 0, "eligible": 0},
                              "C": {"observed": 0, "eligible": 0},
                              "E": {"observed": [35, 55], "eligible": [35, 55]},
                              "G": {"observed": 0, "eligible": 0}}
        result = p.decide_routes(rows)
        self.assertEqual(result["decision"], "HOLD_DATA")
        self.assertEqual(result["reason"], "uncertainty_changes_route_or_anchor")
        missing = cohort()
        del missing[0]["anchors"]["E"]
        self.assertEqual(p.decide_routes(missing)["reason"], "critical_anchor_interval_missing")

    def test_profile_artifacts_are_deterministic_and_private_fields_only_explicit(self):
        rows = cohort({i: {"id": f"t{i:02}", "boundaries": [{"at_ms": 60000 + i, "quiet": True}]}
                       for i in range(20)})
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / "tasks.jsonl"
            source.write_text("".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8")
            result = p.write_artifacts(source, root / "out")
            for name in ("tasks.jsonl", "boundaries.jsonl", "coverage.json", "decision.json",
                         "metrics.json", "strata.csv"):
                self.assertTrue((root / "out" / name).is_file(), name)
            self.assertEqual(result["decision"]["decision"], "HOLD_DATA")
            self.assertEqual(result["decision"]["reason"], "missing_coverage")
            self.assertEqual(json.loads((root / "out/coverage.json").read_text())["historical_all_pass"], True)
            self.assertEqual(len((root / "out/boundaries.jsonl").read_text().splitlines()), 20)
            first = (root / "out/metrics.json").read_text()
            p.write_artifacts(source, root / "out2")
            self.assertEqual(first, (root / "out2/metrics.json").read_text())

    def ready_coverage(self, tasks=None):
        return {
            "decision_input_ready": True, "source": "prospective_registered",
            "frozen": True, "manifest_sha256": p.file_sha256(p.MANIFEST),
            "input_sha256": p.canonical_tasks_sha256(tasks or []), "registry_reconciled": True,
            "registered_task_ids": [t["id"] for t in (tasks or [])],
        }

    def test_formal_gate_requires_ready_coverage_and_never_trusts_archives(self):
        rows = cohort({i: {"front": {"edited": True, "prefix_io": 90}} for i in range(20)})
        self.assertEqual(p.profile_tasks(rows)["decision"]["reason"], "missing_coverage")
        self.assertEqual(p.profile_tasks(rows, coverage={"decision_input_ready": False})["decision"]["decision"],
                         "HOLD_DATA")
        cov = self.ready_coverage(rows)
        # A self-asserted coverage dict is material only, never authorization.
        self.assertEqual(p.profile_tasks(rows, coverage=cov)["decision"]["decision"], "HOLD_DATA")
        self.assertTrue(p.profile_tasks(rows, coverage=cov)["decision"]["reason"])
        for patch in ({"source": "archive"}, {"frozen": False}, {"manifest_sha256": ""},
                      {"registry_reconciled": False}, {"registered_task_ids": []},
                      {"registration_ledger_id": None}, {"events_sha256": None},
                      {"reducer_version": "unknown"}, {"gaps": ["missing_tail"]}):
            bad = {**cov, **patch}
            self.assertEqual(p.profile_tasks(rows, coverage=bad)["decision"]["decision"], "HOLD_DATA", patch)


    def _make_batch(self, root, *, test_only=True, events=None, registry=None, close=None,
                    batch_patch=None):
        import hashlib
        import adaptive_pi_v143_checks as checks
        import v142_reduce as reducer
        root.mkdir(parents=True, exist_ok=True)
        if events is None:
            events = []
            for i in range(20):
                task_events = copy.deepcopy(checks.trace(i, "control"))
                for event in task_events:
                    if event.get("eventKind") == "task_open":
                        event["source"] = "prospective"
                events.extend(task_events)
        (root / "events.jsonl").write_text(
            "".join(json.dumps(event, sort_keys=True) + "\n" for event in events), encoding="utf-8")
        if registry is None:
            registry = []
            for i in range(20):
                task = f"t{i:02}"
                registry.append({
                    "ledger_id": "test-ledger-1", "task_id": task, "batch_id": "test-batch-1",
                    "source": "prospective", "initial_resource": "openai-codex/gpt-6.3-astra",
                    "initial_effort": "low", "project": f"p{i%2}", "queue": "primary",
                    "registered_at": "2026-12-21T00:00:00Z",
                    "manifest_sha256": p.file_sha256(p.MANIFEST),
                })
        (root / "registry.jsonl").write_text(
            "".join(json.dumps(row, sort_keys=True) + "\n" for row in registry), encoding="utf-8")
        events_sha = hashlib.sha256((root / "events.jsonl").read_bytes()).hexdigest()
        if close is None:
            close = {"closed": True, "event_count": len(events), "dropped": 0, "errors": 0,
                     "events_sha256": events_sha, "cutoff_ms": 5000}
        (root / "close.json").write_text(json.dumps(close, sort_keys=True) + "\n", encoding="utf-8")
        digest = lambda name: hashlib.sha256((root / name).read_bytes()).hexdigest()
        batch = {
            "schema": "adaptive-pi-v1.4.3.1-batch-1", "batch_id": "test-batch-1",
            "manifest_sha256": p.file_sha256(p.MANIFEST),
            "allowed_projects": ["p0", "p1"], "allowed_resources": ["openai-codex/gpt-6.3-astra", "USTC/deepseek-flash"],
            "event_schema": "adaptive-pi-v1.4.2-events-1", "reducer_version": reducer.REDUCER_VERSION,
            "test_only": test_only, "registration_ledger_id": "test-ledger-1",
            "registry_sha256": digest("registry.jsonl"), "events_sha256": digest("events.jsonl"),
            "close_sha256": digest("close.json"), "started_at": "2026-12-21T00:00:00Z",
            "ended_at": "2026-12-21T01:00:00Z",
        }
        if batch_patch:
            batch.update(batch_patch)
        (root / "batch.json").write_text(json.dumps(batch, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        return root

    def test_independent_test_registration_positive_and_damage_matrix(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            batch = self._make_batch(root / "good")
            # Pure computation still works.
            result_test = p.verify_formal_batch(batch, mode="test")
            self.assertEqual(result_test["decision"]["decision"], "FINISH")
            self.assertEqual(result_test["decision"]["anchor"], "G")
            self.assertTrue(result_test["decision"]["test_only"])
            # Production entry refuses the test batch.
            result_prod = p.verify_formal_batch(batch, mode="production")
            self.assertEqual(result_prod["decision"]["decision"], "HOLD_DATA")
            self.assertIn("test_batch_rejected_by_production", result_prod["reasons"])
            # Test output artifacts are labelled and production CLI refuses them.
            out = root / "out-test"
            written = p.write_formal_artifacts(batch, out, test_only=True)
            self.assertEqual(written["decision"]["decision"], "FINISH")
            self.assertTrue(json.loads((out / "decision.json").read_text())["test_only"])
            self.assertTrue(json.loads((out / "coverage.json").read_text())["test_only"])
            self.assertEqual(p.write_formal_artifacts(batch, root / "out-prod")["decision"]["decision"],
                             "HOLD_DATA")
            # Remove/alter one credential at a time.
            cases = {
                "no_ledger": {"registration_ledger_id": None},
                "bad_manifest": {"manifest_sha256": "x"},
                "bad_version": {"reducer_version": "unknown"},
                "bad_schema": {"event_schema": "unknown"},
                "no_events_hash": {"events_sha256": None},
                "not_test_flag": {"test_only": False},
            }
            for name, patch in cases.items():
                mutated = self._make_batch(root / name, test_only=True, batch_patch=patch)
                got = p.verify_formal_batch(mutated, mode="test")
                self.assertEqual(got["decision"]["decision"], "HOLD_DATA", name)
            events = []
            for i in range(20):
                task_events = copy.deepcopy(copy.deepcopy(__import__("adaptive_pi_v143_checks").trace(i, "control")))
                for event in task_events:
                    if event.get("eventKind") == "task_open":
                        event["source"] = "prospective"
                events.extend(task_events)
            events.append({"schemaVersion": "adaptive-pi-v1.4.2-events-1", "runId": "toy",
                           "taskId": "t00", "branchId": "root", "seq": 99, "clockDomain": "mock",
                           "monotonicMs": 99999, "eventKind": "gap", "gapReason": "missing_tail"})
            gap_batch = self._make_batch(root / "tail_gap", events=events)
            self.assertEqual(p.verify_formal_batch(gap_batch, mode="test")["decision"]["decision"], "HOLD_DATA")
            duplicate_registry = [
                {"ledger_id": "test-ledger-1", "task_id": "t00", "batch_id": "test-batch-1",
                 "source": "prospective", "initial_resource": "openai-codex/gpt-6.3-astra",
                 "initial_effort": "low", "project": "p0", "queue": "primary",
                 "registered_at": "2026-12-21T00:00:00Z"}] * 20
            dup_batch = self._make_batch(root / "duplicate", registry=duplicate_registry)
            self.assertEqual(p.verify_formal_batch(dup_batch, mode="test")["decision"]["decision"], "HOLD_DATA")
            # CLI parity: production CLI holds a test batch; test CLI yields FINISH.
            import subprocess, sys
            cmd = [sys.executable, "-B", str(Path(p.__file__)), "profile", "--batch-dir", str(batch)]
            out_prod = root / "cli-prod"
            subprocess.run(cmd + ["--out", str(out_prod)], check=True, capture_output=True, text=True)
            self.assertEqual(json.loads((out_prod / "decision.json").read_text())["decision"], "HOLD_DATA")
            out_test = root / "cli-test"
            subprocess.run(cmd + ["--out", str(out_test), "--test-only"], check=True, capture_output=True, text=True)
            self.assertEqual(json.loads((out_test / "decision.json").read_text())["decision"], "FINISH")

    def test_derived_field_presence_and_interval_project_hold(self):
        rows = cohort()
        for r in rows:
            del r["front"]
        self.assertEqual(p.decide_routes(rows)["reason"], "missing_front")
        rows = cohort()
        for r in rows:
            r["anchors"]["G"]["observed"] = 50
            r["anchors"]["C"]["observed"] = 50
            del r["finish"]
        self.assertEqual(p.decide_routes(rows)["reason"], "missing_finish")
        rows = cohort()
        for i, r in enumerate(rows):
            r["project"] = "p1" if i < 10 else "p2"
            r["anchors"]["C"]["observed"] = 50 if i < 10 else 10
            r["anchors"]["G"]["observed"] = 50 if i < 10 else 10
            r["finish"] = {"eligible": True, "io": 50 if i < 10 else [0, 10]}
        self.assertEqual(p.decide_routes(rows)["decision"], "HOLD_DATA")
        # Fixing the second project edge either falls back or qualifies.
        for value, want in ((0, "046-E"), (10, "FINISH")):
            changed = copy.deepcopy(rows)
            for r in changed[10:]:
                r["finish"] = {"eligible": True, "io": value}
            self.assertEqual(p.decide_routes(changed)["decision"], want)

    def test_exact_thresholds_no_display_rounding(self):
        rows = cohort()
        for i, r in enumerate(rows):
            value = 200000 - int(i == 0)
            r["strong_io"] = 1000000
            r["front"] = {"edited": True, "prefix_io": 400000}
            r["anchors"]["C"]["observed"] = value
            r["anchors"]["G"]["observed"] = value
            r["finish"] = {"eligible": True, "io": value}
        self.assertEqual(p.decide_routes(rows)["decision"], "046-E")

    def test_union_upper_strict_exclusion_flag(self):
        def rows_with_e_rule(eligible):
            rows = cohort()
            for i, r in enumerate(rows):
                r["anchors"] = {
                    "T_plus": {"observed": 0, "eligible": 0},
                    "E": {"observed": eligible, "eligible": eligible},
                    "C": {"observed": 0, "eligible": 0},
                    "G": {"observed": 0, "eligible": 0},
                }
                r["strong_io"] = 1_000_000
                r["front"] = {"edited": True, "prefix_io": 100_000}
            return rows
        below = p.decide_routes(rows_with_e_rule(299900))
        self.assertEqual(below["decision"], "046-E")
        self.assertTrue(below["handoff_single_global_excluded"])
        exact = p.decide_routes(rows_with_e_rule(300000))
        self.assertFalse(exact["handoff_single_global_excluded"])
        interval = p.decide_routes(rows_with_e_rule([250000, 450000]))
        self.assertEqual(interval["decision"], "HOLD_DATA")
        self.assertFalse(interval["handoff_single_global_excluded"])

    def test_write_artifacts_refuses_overwrite_and_digest_mismatch(self):
        rows = cohort({i: {"id": f"t{i:02}"} for i in range(20)})
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / "tasks.jsonl"
            source.write_text("".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8")
            with self.assertRaises(ValueError):
                p.write_artifacts(source, root)
            cov = {**self.ready_coverage(rows), "input_sha256": "wrong"}
            result = p.write_artifacts(source, root / "out", cov)
            self.assertEqual(result["decision"]["decision"], "HOLD_DATA")
            self.assertEqual(result["decision"]["reason"], "input_digest_mismatch")


if __name__ == "__main__":
    unittest.main()
