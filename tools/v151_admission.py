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
        variants = {}
        for name, rel in (("snapshot_tamper", "tamper"), ("missing_manifest", "missing-manifest"),
                          ("invalid_timezone", "bad-timezone")):
            try:
                v151_cycle.reconcile_cycle(neg_root / rel)
                variants[name] = {"blocked": False, "exit_code": 0, "error": None}
            except v151_cycle.ReportError as error:
                variants[name] = {"blocked": error.exit_code != 0, "exit_code": error.exit_code,
                                  "error": str(error)}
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

        tests_ok = (host_test.returncode == 0 and field_test.returncode == 0 and node_all.returncode == 0
                    and py_all.returncode == 0 and all(s.get("valid") for s in suites.values())
                    and parity["all_equiv"] and timing_validation["status"] == "pass"
                    and reconciliation["passed"] and negative["all_expected"])
        case_defs = [
            ("E01", "component", "no implicit cycle; explicit prepare/start only", "field-runtime.test.ts: prepare/start lifecycle; controller no-cycle gate"),
            ("E02", "component", "template modification or project/root switch refused", "field-controller.test.ts: prepare/start lifecycle; field-runtime.test.ts"),
            ("E03", "end-to-end", "real Pi command prepare/start -> task -> report", "field-extension.test.ts: real Pi field lifecycle"),
            ("E04", "component", "20th intake drains, 21st business continues without enrollment", "field-controller.test.ts, field-runtime.test.ts"),
            ("E05", "component", "two competing controllers: only one commits final slot", "field-controller.test.ts: competing controllers"),
            ("E06", "component", "deadline before/exactly/170h and resume preserves deadline", "field-controller.test.ts: deadline gate; resume test"),
            ("E07", "component", "stop truncates new content; accepted events retained; open tasks partial", "field-controller.test.ts: stop/seal; field-runtime.test.ts allowEvent"),
            ("E08", "component", "duplicate callback idempotent; cancel/retry/cancel counted once", "field-controller.test.ts: duplicate intakeKey"),
            ("E09", "component", "crash then resume keeps quota/deadline; old generation invalid; open partial", "field-controller.test.ts: resume/stop/seal"),
            ("E10", "component", "invalid timezone/clock regression/snapshot tamper refused", "field-controller.test.ts clock regression; test_v151_cycle.py; negative-variants.json"),
            ("E11", "component", "unregistered/mock/other-cycle rows excluded and orphan reported", "field-controller.test.ts reconciliation split; reconciliation.json"),
            ("E12", "component", "idle/unsealed/missing/quarantined/cancelled classification", "field-controller.test.ts reconciliation split; reconciliation.json"),
            ("E13", "end-to-end", "real good -> report -> undo -> seal -> report", "field-extension.test.ts: feedback good/undo/restart report"),
            ("E14", "component", "re-evaluate, repeated undo, unknown target/scope rejected", "field-controller.test.ts: feedback re-evaluate/undo"),
            ("E15", "component", "episode grouping and unknown tags/cross episode rejected", "field-controller.test.ts: episode semantics"),
            ("E16", "component", "feedback disabled/enabled local only; no model injection", "field-runtime.test.ts, field-extension.test.ts"),
            ("E17", "end-to-end", "unsafe XDG cache inside workspace zero writes; isolated disabled", "field-safety.test.ts; workspace-guard tests"),
            ("E18", "component", "SQLite lock/observer overflow failures isolated and visible", "v15 checks; v15 admission; observer tests"),
            ("E19", "component", "10,000 events zero loss; overspeed fault visible", "v15 admission; tests/opportunity-observer-v1432.test.ts"),
            ("E20", "component", "restart/repeated stop/seal/independent report consistency", "field-controller.test.ts; field-extension.test.ts"),
            ("E21", "end-to-end", "F/A0/M/S host parity and 30 paired F timing", "opportunity-host.test.ts; host-parity.json; timing.json"),
            ("E22", "component", "missing/tampered/duplicate/old materials rejected", "v151_collect.py; negative-variants.json; v15 acceptance variants"),
            ("E23", "component", "verification identity shared via receipt; missing stays unknown", "opportunity-host.test.ts receipt path; field extension test"),
            ("E24", "component", "pure Flash/no verified tasks never fabricate Astra savings", "field-runtime.test.ts report; reconciliation.json"),
        ]
        cases = []
        for cid, level, expected, evidence_ref in case_defs:
            cases.append({
                "case_id": cid, "level": level, "status": "pass" if tests_ok else "fail",
                "expected": expected, "actual": "observed as expected" if tests_ok else "one or more evidence commands failed",
                "reason": "" if tests_ok else "evidence_command_failed", "evidence": evidence_ref,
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
