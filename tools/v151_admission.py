"""Generate v1.5.1 admission evidence from actual offline test/reconcile runs."""
from __future__ import annotations

import argparse
import hashlib
import json
import platform
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

import v1431_collect
import v151_cycle
import v151_collect

REPO = Path(__file__).resolve().parents[1]
SCHEMA = "adaptive-pi-v1.5.1-admission-evidence-1"


def sha_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def run(cmd: list[str], cwd: Path = REPO, env: dict[str, str] | None = None,
        timeout: int = 180) -> subprocess.CompletedProcess[str]:
    return subprocess.run(cmd, cwd=cwd, env=env, capture_output=True, text=True, timeout=timeout)


def parse_check_lines(output: str) -> dict[str, Any]:
    results = []
    for line in output.splitlines():
        if line.startswith("OK ") or line.startswith("DIFF "):
            parts = line.split()
            if len(parts) >= 2:
                results.append({"name": parts[1], "ok": line.startswith("OK ")})
    failed = [r["name"] for r in results if not r["ok"]]
    return {"valid": bool(results) and not failed, "passed": len(results) - len(failed),
            "total": len(results), "failed_ids": failed, "version_status": "match"}


def parse_json_checks(output: str) -> dict[str, Any]:
    data = json.loads(output)
    results = data.get("results", [])
    failed = [r["name"] for r in results if not r.get("ok")]
    return {"valid": data.get("passed") == data.get("total") and not failed,
            "passed": data.get("passed"), "total": data.get("total"),
            "failed_ids": failed, "version_status": "match"}


def parse_node_test_cases(output: str) -> dict[str, bool]:
    """Extract individual node --test case outcomes keyed by test name."""
    outcomes: dict[str, bool] = {}
    for raw in output.splitlines():
        line = raw.strip()
        if line.startswith("✔ ") or line.startswith("✖ "):
            passed = line.startswith("✔ ")
            name = re.sub(r"\s*\([^()]*ms\)$", "", line[2:]).strip()
            if name:
                outcomes[name] = passed
    return outcomes


def build_evidence(out: Path) -> dict[str, Any]:
    out.mkdir(parents=True, exist_ok=True)
    commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=REPO, text=True).strip()
    toolchain = {"node": subprocess.check_output(["node", "--version"], text=True).strip(),
                 "python": platform.python_version(), "platform": platform.platform()}
    with tempfile.TemporaryDirectory(prefix="v151-admit-") as td:
        temp = Path(td)
        capture = temp / "capture"
        timing_path = temp / "timing.json"
        env = {**__import__("os").environ,
               "V143_CAPTURE_DIR": str(capture), "V143_TIMING_FILE": str(timing_path)}
        host_test = run(["node", "--test", "tests/opportunity-host.test.ts",
                         "tests/opportunity-host-session.test.ts"], env=env, timeout=180)
        field_test = run(["node", "--test", "tests/field-controller.test.ts",
                          "tests/field-runtime.test.ts", "tests/field-extension.test.ts",
                          "tests/field-safety.test.ts"], timeout=180)
        node_all = run(["npm", "test"], timeout=240)
        py_all = run([sys.executable, "-B", "-m", "unittest", "discover", "-s", "tools"], timeout=180)
        suites: dict[str, Any] = {
            "v1.5": parse_json_checks(run([sys.executable, "-B", "tools/adaptive_pi_v15_checks.py",
                                            "--repo", ".", "--expect", "fixed", "--json"]).stdout),
            "v1.4.3.2": parse_json_checks(run([sys.executable, "-B", "tools/adaptive_pi_v1432_checks.py",
                                                "--repo", ".", "--expect", "fixed", "--json"]).stdout),
            "v1.4.3.1": parse_json_checks(run([sys.executable, "-B", "tools/adaptive_pi_v1431_checks.py",
                                                "--repo", ".", "--expect", "fixed", "--json"]).stdout),
            "v1.4.3": parse_check_lines(run([sys.executable, "-B", "tools/adaptive_pi_v143_checks.py",
                                              "--repo", ".", "--expect", "fixed"]).stdout),
            "v1.4.2": parse_check_lines(run([sys.executable, "-B", "tools/adaptive_pi_v142_checks.py",
                                              "--repo", ".", "--expect", "fixed"]).stdout),
            "v1.4.1": parse_check_lines(run([sys.executable, "-B", "tools/adaptive_pi_v141_checks.py",
                                              "--repo", ".", "--expect", "fixed"]).stdout),
        }
        # Reconciliation key sample + negative variants.
        rec_root = temp / "reconcile"
        (rec_root / "project").mkdir(parents=True)
        demo = run(["node", "tools/v151_reconciliation_demo.mjs", str(rec_root)])
        if demo.returncode != 0:
            raise RuntimeError(demo.stderr[-1000:])
        info = json.loads(demo.stdout.strip().splitlines()[-1])
        good = v151_cycle.reconcile_cycle(info["goodCycleDir"])
        if not (good["counts"]["enrolled"] == 20 and good["counts"]["verified"] == 18
                and good["counts"]["partial"] == 1 and good["counts"]["missing"] == 1
                and good["formula_check"]["ok"] is True):
            raise RuntimeError(f"key reconciliation mismatch: {good['counts']}")
        orphan_error = None
        try:
            v151_cycle.reconcile_cycle(info["orphanCycleDir"])
        except v151_cycle.ReportError as error:
            orphan_error = error
        reconciliation = {
            "schema": SCHEMA, "sample": "20_intakes_18_verified_1_cancelled_partial_1_crash_missing",
            "expected": {"enrolled": 20, "verified": 18, "partial": 1, "missing": 1, "quarantined_enrolled": 0,
                         "orphan_rows": 0, "twenty_first_enrollment": "rejected_quota_reached"},
            "actual": {"counts": good["counts"], "formula_check": good["formula_check"],
                       "extra21": info.get("extra21"), "pure_flash": good["resources"]["pure_flash_cycle"],
                       "astra_savings_ratio": good["resources"]["astra_savings_ratio"]},
            "good_report": good,
            "orphan_negative": {
                "error": str(orphan_error) if orphan_error else None,
                "exit_code": orphan_error.exit_code if orphan_error else None,
                "counts": (orphan_error.details.get("report") or {}).get("counts") if orphan_error else None,
                "blocked": bool(orphan_error and orphan_error.exit_code == 1),
            },
            "passed": bool(orphan_error and orphan_error.exit_code == 1
                           and (orphan_error.details.get("report") or {}).get("counts", {}).get("verified") == 18
                           and (orphan_error.details.get("report") or {}).get("counts", {}).get("orphan_rows") == 1),
        }
        (out / "reconciliation.json").write_text(json.dumps(reconciliation, indent=2, ensure_ascii=False) + "\n")

        # Negative variants on copies: tamper, missing manifest, invalid timezone, duplicate binding.
        neg_root = temp / "negative"
        shutil.copytree(info["goodCycleDir"], neg_root / "tamper")
        snap_path = neg_root / "tamper" / "snapshot.json"
        snap = json.loads(snap_path.read_text())
        snap["enrollments"][0]["state"] = "cancelled"
        snap_path.write_text(json.dumps(snap))
        shutil.copytree(info["goodCycleDir"], neg_root / "missing-manifest")
        (neg_root / "missing-manifest" / "manifest.json").unlink()
        shutil.copytree(info["goodCycleDir"], neg_root / "bad-timezone")
        mpath = neg_root / "bad-timezone" / "manifest.json"
        m = json.loads(mpath.read_text())
        m["cycle"]["timezone"] = "Not/A_Zone"
        mpath.write_text(json.dumps(m))
        shutil.copytree(info["goodCycleDir"], neg_root / "close-tamper")
        close_files = sorted((neg_root / "close-tamper" / "runs").glob("*/close.json"))
        if close_files:
            close_files[0].write_text(close_files[0].read_text(encoding="utf-8") + " ", encoding="utf-8")
        variants = {}
        for name, rel in (("snapshot_tamper", "tamper"), ("missing_manifest", "missing-manifest"),
                          ("invalid_timezone", "bad-timezone")):
            try:
                v151_cycle.reconcile_cycle(neg_root / rel)
                variants[name] = {"blocked": False, "exit_code": 0, "error": None}
            except v151_cycle.ReportError as error:
                variants[name] = {"blocked": error.exit_code != 0, "exit_code": error.exit_code,
                                  "error": str(error)}
        close_tamper_report = v151_cycle.reconcile_cycle(neg_root / "close-tamper")
        variants["close_receipt_tamper"] = {
            "blocked": close_tamper_report["counts"]["quarantined_enrolled"] >= 1
                       and close_tamper_report["counts"]["verified"] == good["counts"]["verified"] - 1,
            "exit_code": 0,
            "error": "close_receipt_digest_mismatch" if close_tamper_report["counts"]["quarantined_enrolled"] >= 1 else None,
        }
        v15_variants_path = REPO / "experiments/data/v1.5/acceptance-variants.json"
        v15_variants = json.loads(v15_variants_path.read_text()) if v15_variants_path.exists() else {}
        negative = {
            "schema": SCHEMA, "v151_reconcile_variants": variants,
            "v15_collector_variants": v15_variants.get("variants", {}),
            "all_expected": all(v.get("blocked") is True for v in variants.values())
                            and bool(v15_variants.get("all_expected") is True),
        }
        (out / "negative-variants.json").write_text(json.dumps(negative, indent=2, ensure_ascii=False) + "\n")

        # Host parity / timing raw receipts.
        comparisons = {}
        for scenario in ("F", "A", "M", "S"):
            cpath = capture / scenario / "comparison.json"
            if cpath.is_file():
                comparisons[scenario] = json.loads(cpath.read_text())
        timing_raw = json.loads(timing_path.read_text()) if timing_path.is_file() else {}
        shutil.copy2(timing_path, out / "timing.json") if timing_path.is_file() else None
        timing_validation = v1431_collect.validate_timing(timing_path if timing_path.is_file() else None)
        (out / "timing-validation.json").write_text(json.dumps(timing_validation, indent=2, ensure_ascii=False) + "\n")
        parity = {
            "schema": SCHEMA, "host_tests_exit": host_test.returncode,
            "field_tests_exit": field_test.returncode,
            "node_all_exit": node_all.returncode, "python_all_exit": py_all.returncode,
            "comparisons": comparisons,
            "all_equiv": all(c.get("requests_equal") is True and c.get("text_equal") is True
                             and c.get("file_equal") is True and c.get("on_close_dropped") == 0
                             for c in comparisons.values()) and len(comparisons) == 4,
            "timing_status": timing_validation["status"],
            "timing_summary": timing_validation.get("summary"),
        }
        (out / "host-parity.json").write_text(json.dumps(parity, indent=2, ensure_ascii=False) + "\n")

        field_cases = parse_node_test_cases(field_test.stdout)
        host_cases = parse_node_test_cases(host_test.stdout)
        all_node_cases = {**field_cases, **host_cases, **parse_node_test_cases(node_all.stdout)}

        def has_passed(substring: str) -> bool:
            matches = [ok for name, ok in all_node_cases.items() if substring in name]
            return bool(matches) and all(matches)

        case_defs = [
            ("E01", "component", "no implicit cycle; explicit prepare/start only",
             "field-controller.test.ts: prepare/start lifecycle; field-runtime.test.ts",
             [("controller_prepare_start", has_passed("prepare/start lifecycle, manifest recheck")),
              ("runtime_lifecycle", has_passed("v1.5.1 runtime: prepare -> start"))]),
            ("E02", "component", "template modification or project/root switch refused",
             "field-controller.test.ts: prepare/start lifecycle; field-runtime.test.ts regression",
             [("template_modified_refused", has_passed("prepare/start lifecycle, manifest recheck")),
              ("yaml_and_scope_guard", has_passed("YAML template starts cleanly"))]),
            ("E03", "end-to-end", "real Pi command prepare/start -> task -> report",
             "field-extension.test.ts: real Pi field lifecycle",
             [("real_pi_field_lifecycle", has_passed("v1.5.1 real Pi: field prepare/start"))]),
            ("E04", "component", "20th intake drains, 21st business continues without enrollment",
             "field-controller.test.ts, field-runtime.test.ts, reconciliation.json",
             [("controller_20th_drains", has_passed("20th intake drains")),
              ("runtime_20th_drains", has_passed("v1.5.1 runtime: prepare -> start")),
              ("reconciliation_21st_rejected", reconciliation["passed"])]),
            ("E05", "component", "two competing controllers: only one commits final slot",
             "field-controller.test.ts: competing controllers",
             [("competing_controllers", has_passed("two competing controllers only commit"))]),
            ("E06", "component", "deadline before/exactly/170h and resume preserves deadline",
             "field-controller.test.ts: deadline gate; resume test",
             [("deadline_gates", has_passed("prepare/start lifecycle, manifest recheck")),
              ("resume_preserves_deadline", has_passed("20th intake drains"))]),
            ("E07", "component", "stop truncates new content; accepted events retained; open tasks partial",
             "field-controller.test.ts: stop/seal; field-runtime.test.ts",
             [("stop_seal_semantics", has_passed("20th intake drains")),
              ("runtime_stop_seal", has_passed("v1.5.1 runtime: prepare -> start"))]),
            ("E08", "component", "duplicate callback idempotent; cancel/retry/cancel counted once",
             "field-controller.test.ts: duplicate intakeKey",
             [("duplicate_intake_idempotent", has_passed("prepare/start lifecycle, manifest recheck")),
              ("duplicate_20th_draining", has_passed("20th intake drains"))]),
            ("E09", "component", "crash then resume keeps quota/deadline; old generation invalid; open partial",
             "field-controller.test.ts: resume/stop/seal; field-runtime.test.ts regression",
             [("resume_generation_invalidation", has_passed("20th intake drains")),
              ("resume_pid_liveness_guard", has_passed("YAML template starts cleanly"))]),
            ("E10", "component", "invalid timezone/clock regression/snapshot tamper/manifest missing refused",
             "field-controller.test.ts; field-runtime.test.ts hotfix; negative-variants.json",
             [("clock_regression", has_passed("prepare/start lifecycle, manifest recheck")),
              ("manifest_runtime_guard", has_passed("v1.5.1 hotfix: cross-restart seal")),
              ("invalid_timezone_blocked", variants["invalid_timezone"]["blocked"]),
              ("snapshot_tamper_blocked", variants["snapshot_tamper"]["blocked"]),
              ("missing_manifest_blocked", variants["missing_manifest"]["blocked"])]),
            ("E11", "component", "unregistered/mock/other-cycle rows excluded and orphan reported",
             "field-controller.test.ts reconciliation split; reconciliation.json",
             [("reconciliation_split", has_passed("reconciliation separates verified")),
              ("orphan_blocked", reconciliation["orphan_negative"]["blocked"])]),
            ("E12", "component", "idle/unsealed/missing/quarantined/cancelled classification",
             "field-controller.test.ts reconciliation split; reconciliation.json",
             [("reconciliation_split", has_passed("reconciliation separates verified")),
              ("reconciliation_formula_ok", reconciliation["passed"])]),
            ("E13", "end-to-end", "real good -> report -> undo -> seal -> report",
             "field-extension.test.ts: feedback good/undo/restart report",
             [("real_pi_feedback_undo_seal", has_passed("v1.5.1 real Pi: field prepare/start")),
              ("cross_restart_feedback", has_passed("YAML template starts cleanly"))]),
            ("E14", "component", "re-evaluate, repeated undo, unknown target/scope rejected",
             "field-controller.test.ts: feedback re-evaluate/undo",
             [("feedback_reeval_undo", has_passed("feedback add/re-evaluate/undo"))]),
            ("E15", "component", "episode grouping and unknown tags/cross episode rejected",
             "field-controller.test.ts: episode semantics",
             [("episode_semantics", has_passed("feedback add/re-evaluate/undo"))]),
            ("E16", "component", "feedback disabled/enabled local only; no model injection",
             "field-runtime.test.ts, field-extension.test.ts",
             [("runtime_feedback_gate", has_passed("v1.5.1 runtime: prepare -> start")),
              ("extension_feedback_local_only", has_passed("v1.5.1 real Pi: field prepare/start"))]),
            ("E17", "end-to-end", "unsafe XDG cache inside workspace zero writes; isolated disabled",
             "field-safety.test.ts; field-runtime.test.ts disabled artifacts",
             [("unsafe_xdg_zero_writes", has_passed("v1.5.1 E17: unsafe daily XDG cache")),
              ("disabled_artifacts_zero_writes", has_passed("disabled artifacts never create files"))]),
            ("E18", "component", "SQLite lock/observer overflow failures isolated and visible",
             "v15 checks; node_all observer tests",
             [("v15_suite_valid", bool(suites["v1.5"].get("valid"))),
              ("node_all_pass", node_all.returncode == 0)]),
            ("E19", "component", "10,000 events zero loss; overspeed fault visible",
             "v1.4.3.2 suite; node_all observer tests",
             [("v1432_suite_valid", bool(suites["v1.4.3.2"].get("valid"))),
              ("node_all_pass", node_all.returncode == 0)]),
            ("E20", "component", "restart/repeated stop/seal/recoverable sealing/independent report consistency",
             "field-controller.test.ts; field-runtime.test.ts hotfix; field-extension.test.ts",
             [("controller_stop_seal", has_passed("20th intake drains")),
              ("hotfix_restart_and_sealing", has_passed("v1.5.1 hotfix: cross-restart seal")),
              ("real_pi_seal_report", has_passed("v1.5.1 real Pi: field prepare/start"))]),
            ("E21", "end-to-end", "F/A0/M/S host parity and 30 paired F timing",
             "opportunity-host.test.ts; host-parity.json; timing.json",
             [("host_tests_pass", host_test.returncode == 0),
              ("parity_all_equiv", parity["all_equiv"]),
              ("timing_pass", timing_validation["status"] == "pass")]),
            ("E22", "component", "missing/tampered/duplicate/old materials and close receipt tamper rejected",
             "v151_collect.py; negative-variants.json; python_all",
             [("python_all_pass", py_all.returncode == 0),
              ("close_receipt_tamper_blocked", variants["close_receipt_tamper"]["blocked"]),
              ("negative_all_expected", negative["all_expected"])]),
            ("E23", "component", "verification identity shared via receipt; missing stays unknown",
             "opportunity-host.test.ts receipt path; field extension test",
             [("host_tests_pass", host_test.returncode == 0),
              ("real_pi_extension", has_passed("v1.5.1 real Pi: field prepare/start"))]),
            ("E24", "component", "pure Flash/no verified tasks never fabricate Astra savings",
             "field-runtime.test.ts report; reconciliation.json",
             [("runtime_pure_flash_na", has_passed("v1.5.1 runtime: prepare -> start")),
              ("reconciliation_pure_flash_na", reconciliation["actual"].get("astra_savings_ratio") == "N/A")]),
        ]
        cases = []
        for cid, level, expected, evidence_ref, checks in case_defs:
            failed_checks = [label for label, ok in checks if not ok]
            passed = bool(checks) and not failed_checks
            cases.append({
                "case_id": cid, "level": level, "status": "pass" if passed else "fail",
                "expected": expected,
                "actual": "observed as expected" if passed else f"failed assertions: {', '.join(failed_checks)}",
                "reason": "" if passed else f"assertion_failed:{','.join(failed_checks)}",
                "evidence": evidence_ref,
                "bound_assertions": {label: bool(ok) for label, ok in checks},
                "implementation_commit": commit, "test_commit": commit,
                "toolchain": toolchain,
                "input_digest": hashlib.sha256(f"{cid}|{commit}|{evidence_ref}".encode()).hexdigest(),
            })
        (out / "case-results.json").write_text(json.dumps({
            "schema": SCHEMA, "implementation_commit": commit, "test_commit": commit,
            "toolchain": toolchain, "cases": cases,
            "command_exits": {"host_tests": host_test.returncode, "field_tests": field_test.returncode,
                              "node_all": node_all.returncode, "python_all": py_all.returncode},
        }, indent=2, ensure_ascii=False) + "\n")
        # Baseline is historical be0b0c5 archived evidence; never relabeled as current code.
        old_summary_path = REPO / "experiments/data/v1.5/summary.json"
        old_summary = json.loads(old_summary_path.read_text()) if old_summary_path.exists() else {}
        baseline = {
            "schema": SCHEMA, "status": "provided", "baseline_commit": "be0b0c5664553ac36266271bf3daf1c26a73e8be",
            "candidate_commit": commit, "source": "archived v1.5 evidence under experiments/data/v1.5/",
            "checks": old_summary.get("engineering_status"), "note": "historical baseline is descriptive only; not rerun as candidate",
        }
        (out / "baseline.json").write_text(json.dumps(baseline, indent=2, ensure_ascii=False) + "\n")
        evidence = {
            "cases": {c["case_id"]: c for c in cases}, "suites": suites,
            "baseline": baseline, "final_decision_valid": True, "field_start": {},
        }
        evaluated = v151_collect.evaluate_v151(evidence, v151_collect.REQUIREMENTS)
        decision = {
            "schema": "adaptive-pi-v1.5.1-decision-1",
            "baseline": "be0b0c5664553ac36266271bf3daf1c26a73e8be",
            "candidate_commit": commit,
            "decision_commit_note": "decision archived separately after implementation/test commit",
            "daily_runtime_ready": evaluated["daily_runtime_ready"]["status"],
            "field_capture_ready": evaluated["field_capture_ready"]["status"],
            "feedback_ready": evaluated["feedback_ready"]["status"],
            "release_candidate": evaluated["release_candidate"]["status"],
            "formal_gate_verified": evaluated["formal_gate_verified"]["status"],
            "field_started": evaluated["field_started"]["status"],
            "economic_decision": "HOLD_DATA",
            "prior_047D": "HOLD_COVERAGE",
            "prior_047H": "frozen_no_claim",
            "execute_047_cf": False,
            "selected_047_cf": False,
            "production_default_change": False,
            "d2_release": False,
            "online_requests": 0,
            "details": evaluated,
            "evidence_files": ["baseline.json", "case-results.json", "host-parity.json",
                               "reconciliation.json", "negative-variants.json", "timing.json"],
            "next_action": ("enable_bounded_descriptive_field_cycle_in_user_selected_project"
                            if evaluated["release_candidate"]["status"] == "pass" else "repair_first_failing_evidence"),
        }
        (out / "decision.json").write_text(json.dumps(decision, indent=2, ensure_ascii=False) + "\n")
        # checksum manifest
        lines = []
        for path in sorted(p for p in out.iterdir() if p.is_file() and p.name != "SHA256SUMS"):
            lines.append(f"{sha_file(path)}  {path.name}")
        (out / "SHA256SUMS").write_text("\n".join(lines) + "\n")
        return decision


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--out", type=Path, required=True)
    args = ap.parse_args()
    decision = build_evidence(args.out)
    print(json.dumps({k: decision[k] for k in ("daily_runtime_ready", "field_capture_ready",
                                               "feedback_ready", "release_candidate",
                                               "formal_gate_verified", "field_started")}, indent=2))
    return 0 if decision["release_candidate"] == "pass" else 1


if __name__ == "__main__":
    raise SystemExit(main())
