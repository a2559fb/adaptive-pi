"""Demonstrate that v1.4.3.2 acceptance can fail from copied complete inputs."""
from __future__ import annotations

import argparse
import copy
import hashlib
import json
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Any

import v1431_collect as collect

REPO = Path(__file__).resolve().parents[1]


def _copy_inputs(root: Path, capture: Path, timing: Path, fixed: Path, legacy: Path,
                 formal: Path, evidence: Path, admission: Path, baseline: Path | None) -> dict[str, Path]:
    cap = root / "capture"
    shutil.copytree(capture, cap)
    tim = root / "timing.json"
    shutil.copy2(timing, tim)
    paths = {"capture": cap, "timing": tim}
    for name, source in (("fixed_result", fixed), ("legacy_result", legacy),
                         ("formal_result", formal), ("evidence_result", evidence),
                         ("admission_result", admission)):
        target = root / f"{name}.json"
        shutil.copy2(source, target)
        paths[name] = target
    if baseline and baseline.exists():
        target = root / "baseline_result.json"
        shutil.copy2(baseline, target)
        paths["baseline_result"] = target
    return paths


def _run(out: Path, paths: dict[str, Path], **overrides: Any) -> dict[str, Any]:
    args = dict(paths)
    args.update(overrides)
    summary = collect.build(
        args["capture"], args["timing"], out,
        baseline_result=args.get("baseline_result"), fixed_result=args.get("fixed_result"),
        legacy_result=args.get("legacy_result"), formal_result=args.get("formal_result"),
        evidence_result=args.get("evidence_result"), admission_result=args.get("admission_result"))
    decision = json.loads((out / "decision.json").read_text())
    return {
        "engineering_status": decision["engineering_status"],
        "reason_codes": decision["reason_codes"],
        "status_details": decision["status_details"],
    }


def _write_result(path: Path, *, names: list[str], ok_flags: list[bool], total: int | None = None,
                  passed: int | None = None, candidate_commit: str | None = None,
                  duplicate: bool = False, empty: bool = False) -> None:
    results = []
    if not empty:
        for name, ok in zip(names, ok_flags):
            results.append({"name": name, "ok": ok})
        if duplicate and results:
            results.append(dict(results[0]))
    payload = {
        "candidate_commit": candidate_commit or subprocess.check_output(
            ["git", "rev-parse", "HEAD"], cwd=REPO, text=True).strip(),
        "test_script_sha256": hashlib.sha256(
            (REPO / "tools/adaptive_pi_v1432_checks.py").read_bytes()).hexdigest(),
        "command": "synthetic variant",
        "exit_code": 0 if not any(not x for x in ok_flags) else 1,
        "result": {
            "mode": "fixed",
            "passed": passed if passed is not None else sum(1 for x in ok_flags if x),
            "total": total if total is not None else len(results),
            "results": results,
        },
    }
    path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")


def build_variants(*, capture: Path, timing: Path, fixed: Path, legacy: Path, formal: Path,
                   evidence: Path, admission: Path, baseline: Path | None = None) -> dict[str, Any]:
    results: dict[str, Any] = {}
    with tempfile.TemporaryDirectory(prefix="v1432-variants-") as td:
        root = Path(td)
        base = _copy_inputs(root / "base", capture, timing, fixed, legacy, formal, evidence, admission, baseline)
        complete = _run(root / "complete", base)
        results["complete"] = {
            "actual": complete["engineering_status"],
            "expected": {"basic_host_loop": "pass", "field_ready": "pass",
                         "formal_gate_verified": "not_verified", "field_started": "not_started"},
            "passed": complete["engineering_status"] == {
                "basic_host_loop": "pass", "field_ready": "pass",
                "formal_gate_verified": "not_verified", "field_started": "not_started"},
        }
        # Missing S capture or close receipt.
        paths_missing_s = _copy_inputs(root / "missing_s", capture, timing, fixed, legacy, formal, evidence, admission, baseline)
        shutil.rmtree(paths_missing_s["capture"] / "S")
        got = _run(root / "out_missing_s", paths_missing_s)
        results["delete_S_capture"] = {
            "actual": got["engineering_status"],
            "reasons": got["reason_codes"],
            "passed": got["engineering_status"]["basic_host_loop"] == "blocked"
            and got["engineering_status"]["field_ready"] != "pass"
            and any("missing_capture:S" in r for r in got["reason_codes"]),
        }
        paths_missing_close = _copy_inputs(root / "missing_close", capture, timing, fixed, legacy, formal, evidence, admission, baseline)
        (paths_missing_close["capture"] / "S" / "receipt.json").unlink()
        got = _run(root / "out_missing_close", paths_missing_close)
        results["delete_close_receipt"] = {
            "actual": got["engineering_status"],
            "reasons": got["reason_codes"],
            "passed": got["engineering_status"]["basic_host_loop"] == "blocked"
            and got["engineering_status"]["field_ready"] != "pass"
            and any("S:receipt_missing" in r for r in got["reason_codes"]),
        }
        # 44 cases only 13 pass.
        paths_failed = _copy_inputs(root / "failed13", capture, timing, fixed, legacy, formal, evidence, admission, baseline)
        names44 = [f"legacy_case_{i:02}" for i in range(44)]
        _write_result(paths_failed["fixed_result"], names=names44,
                      ok_flags=[i < 13 for i in range(44)], total=44, passed=13)
        got = _run(root / "out_failed13", paths_failed)
        results["failed_13_of_44"] = {
            "actual": got["engineering_status"],
            "reasons": got["reason_codes"],
            "passed": got["engineering_status"]["field_ready"] == "fail"
            and any("failed_case:legacy_case_13" in r for r in got["reason_codes"]),
        }
        # Duplicate IDs / empty results.
        paths_dup = _copy_inputs(root / "duplicate", capture, timing, fixed, legacy, formal, evidence, admission, baseline)
        names27 = collect.REPAIR_CASE_NAMES
        _write_result(paths_dup["fixed_result"], names=names27, ok_flags=[True] * 27, duplicate=True)
        got = _run(root / "out_duplicate", paths_dup)
        results["duplicate_case_ids"] = {
            "actual": got["engineering_status"],
            "reasons": got["reason_codes"],
            "passed": got["engineering_status"]["field_ready"] == "blocked"
            and any("duplicate_case_id" in r for r in got["reason_codes"]),
        }
        paths_empty = _copy_inputs(root / "empty", capture, timing, fixed, legacy, formal, evidence, admission, baseline)
        _write_result(paths_empty["fixed_result"], names=[], ok_flags=[], total=0, passed=0, empty=True)
        got = _run(root / "out_empty", paths_empty)
        results["empty_case_results"] = {
            "actual": got["engineering_status"],
            "reasons": got["reason_codes"],
            "passed": got["engineering_status"]["field_ready"] == "blocked"
            and any("empty_or_missing_results" in r for r in got["reason_codes"]),
        }
        # Dropped timing sample and on/off request difference.
        paths_drop = _copy_inputs(root / "dropped", capture, timing, fixed, legacy, formal, evidence, admission, baseline)
        timing_payload = json.loads(paths_drop["timing"].read_text())
        timing_payload["raw"][0]["on_dropped"] = 1
        paths_drop["timing"].write_text(json.dumps(timing_payload, indent=2) + "\n")
        got = _run(root / "out_dropped", paths_drop)
        results["timing_dropped_sample"] = {
            "actual": got["engineering_status"],
            "reasons": got["reason_codes"],
            "passed": got["engineering_status"]["field_ready"] == "fail"
            and any("pair_1:dropped" in r for r in got["reason_codes"]),
        }
        paths_diff = _copy_inputs(root / "diff", capture, timing, fixed, legacy, formal, evidence, admission, baseline)
        comp_path = paths_diff["capture"] / "F" / "comparison.json"
        comp = json.loads(comp_path.read_text())
        comp["requests_equal"] = False
        comp_path.write_text(json.dumps(comp, indent=2) + "\n")
        got = _run(root / "out_diff", paths_diff)
        results["on_off_request_diff"] = {
            "actual": got["engineering_status"],
            "reasons": got["reason_codes"],
            "passed": got["engineering_status"]["basic_host_loop"] == "fail"
            and any("F:comparison_requests_equal" in r for r in got["reason_codes"]),
        }
        # Relabeled old material / version mismatch.
        paths_old = _copy_inputs(root / "old", capture, timing, fixed, legacy, formal, evidence, admission, baseline)
        fixed_payload = json.loads(paths_old["fixed_result"].read_text())
        fixed_payload["candidate_commit"] = "0" * 40
        paths_old["fixed_result"].write_text(json.dumps(fixed_payload, indent=2) + "\n")
        got = _run(root / "out_old", paths_old)
        results["relabeled_old_material"] = {
            "actual": got["engineering_status"],
            "reasons": got["reason_codes"],
            "passed": got["engineering_status"]["field_ready"] == "blocked"
            and any("candidate_commit_mismatch" in r for r in got["reason_codes"]),
        }
        # Missing baseline must be not_run, never fallback 44/44, and does not
        # block descriptive field readiness when target evidence is complete.
        got = _run(root / "out_no_baseline", {k: v for k, v in base.items() if k != "baseline_result"})
        no_base_json = json.loads((root / "out_no_baseline" / "baseline.json").read_text())
        results["missing_baseline"] = {
            "actual": got["engineering_status"],
            "baseline": no_base_json,
            "passed": got["engineering_status"]["field_ready"] == "pass"
            and no_base_json.get("status") == "not_run"
            and (no_base_json.get("result") is None
                 or not (no_base_json.get("result", {}).get("passed") == 44
                         and not no_base_json.get("result", {}).get("results"))),
        }
        # Replacing production flag in old test registration must not publish
        # a formal verdict or allow field_ready.
        paths_formal = _copy_inputs(root / "formal", capture, timing, fixed, legacy, formal, evidence, admission, baseline)
        formal_payload = json.loads(paths_formal["formal_result"].read_text())
        formal_payload["cases"]["independent_test_registration"]["production_entry"]["decision"] = "FINISH"
        paths_formal["formal_result"].write_text(json.dumps(formal_payload, indent=2) + "\n")
        got = _run(root / "out_formal", paths_formal)
        results["old_registration_replaces_production"] = {
            "actual": got["engineering_status"],
            "reasons": got["reason_codes"],
            "passed": got["engineering_status"]["field_ready"] == "fail"
            and got["engineering_status"]["formal_gate_verified"] == "not_verified"
            and any("production_did_not_refuse_test_batch" in r for r in got["reason_codes"]),
        }
    return {
        "schema": "adaptive-pi-v1.4.3.2-acceptance-variants-1",
        "variants": results,
        "all_expected": all(v.get("passed") is True for v in results.values()),
        "online_requests": 0,
        "production_default_change": False,
    }


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--capture", type=Path, required=True)
    ap.add_argument("--timing", type=Path, required=True)
    ap.add_argument("--fixed", type=Path, required=True)
    ap.add_argument("--legacy", type=Path, required=True)
    ap.add_argument("--formal", type=Path, required=True)
    ap.add_argument("--evidence", type=Path, required=True)
    ap.add_argument("--admission", type=Path, required=True)
    ap.add_argument("--baseline", type=Path)
    ap.add_argument("--out", type=Path, required=True)
    args = ap.parse_args()
    result = build_variants(
        capture=args.capture, timing=args.timing, fixed=args.fixed, legacy=args.legacy,
        formal=args.formal, evidence=args.evidence, admission=args.admission,
        baseline=args.baseline)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(result, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(json.dumps({
        name: {"passed": value["passed"], "status": value["actual"]}
        for name, value in result["variants"].items()
    }, indent=2, ensure_ascii=False))
    raise SystemExit(0 if result["all_expected"] else 1)


if __name__ == "__main__":
    raise SystemExit(main())
