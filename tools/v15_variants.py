"""Negative variants demonstrating v1.5 acceptance can fail from complete copies."""
from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Any

import v15_collect as collect

REPO = Path(__file__).resolve().parents[1]


def _copy(root: Path, inputs: dict[str, Any], legacy: list[tuple[str, Path]]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    cap = root / "capture"
    shutil.copytree(inputs["capture"], cap)
    out["capture"] = cap
    tim = root / "timing.json"
    shutil.copy2(inputs["timing"], tim)
    out["timing"] = tim
    for key in ("fixed_result", "admission_result", "formal_result", "baseline_result"):
        src = inputs.get(key)
        if src and Path(src).exists():
            dst = root / f"{key}.json"
            shutil.copy2(src, dst)
            out[key] = dst
    out["legacy"] = []
    for suite, path in legacy:
        dst = root / f"legacy-{suite}.json"
        shutil.copy2(path, dst)
        out["legacy"].append((suite, dst))
    return out


def _run(root: Path, paths: dict[str, Any], **overrides: Any) -> dict[str, Any]:
    args = dict(paths)
    args.update(overrides)
    summary = collect.build(
        args["capture"], args["timing"], root / "out",
        fixed_result=args["fixed_result"], baseline_result=args.get("baseline_result"),
        legacy_results=args.get("legacy", []), admission_result=args["admission_result"],
        formal_result=args.get("formal_result"))
    decision = json.loads((root / "out" / "decision.json").read_text())
    baseline = json.loads((root / "out" / "baseline.json").read_text())
    return {"status": decision["engineering_status"], "reasons": decision["reason_codes"],
            "baseline": baseline}


def build(*, capture: Path, timing: Path, fixed: Path, legacy: list[tuple[str, Path]],
          admission: Path, formal: Path, baseline: Path | None) -> dict[str, Any]:
    inputs = {"capture": capture, "timing": timing, "fixed_result": fixed,
              "admission_result": admission, "formal_result": formal,
              "baseline_result": baseline}
    results: dict[str, Any] = {}
    with tempfile.TemporaryDirectory(prefix="v15-variants-") as td:
        root = Path(td)
        base = _copy(root / "base", inputs, legacy)
        got = _run(root / "complete", base)
        results["complete"] = {
            "status": got["status"],
            "passed": got["status"]["daily_runtime_ready"] == "pass"
            and got["status"]["field_capture_ready"] == "pass"
            and got["status"]["feedback_ready"] == "pass"
            and got["status"]["formal_gate_verified"] == "not_verified"
            and got["status"]["field_started"] == "not_started",
        }
        # missing S capture
        p = _copy(root / "missS", inputs, legacy)
        shutil.rmtree(p["capture"] / "S")
        got = _run(root / "out_missS", p)
        results["missing_S"] = {"status": got["status"], "reasons": got["reasons"],
            "passed": got["status"]["field_capture_ready"] != "pass"
            and any("capture:" in r and "S:" in r for r in got["reasons"])}
        # timing dropped sample
        p = _copy(root / "drop", inputs, legacy)
        payload = json.loads(p["timing"].read_text())
        payload["raw"][0]["on_dropped"] = 1
        p["timing"].write_text(json.dumps(payload))
        got = _run(root / "out_drop", p)
        results["timing_dropped"] = {"status": got["status"], "reasons": got["reasons"],
            "passed": got["status"]["field_capture_ready"] == "fail"
            and any("pair_1:dropped" in r for r in got["reasons"])}
        # on/off difference
        p = _copy(root / "diff", inputs, legacy)
        cp = p["capture"] / "F" / "comparison.json"
        comp = json.loads(cp.read_text()); comp["requests_equal"] = False; cp.write_text(json.dumps(comp))
        got = _run(root / "out_diff", p)
        results["on_off_request_diff"] = {"status": got["status"], "reasons": got["reasons"],
            "passed": got["status"]["field_capture_ready"] == "fail"
            and any("F:comparison_requests_equal" in r for r in got["reasons"])}
        # 13/34 failing check result
        p = _copy(root / "fail13", inputs, legacy)
        raw = json.loads(p["fixed_result"].read_text())
        base_result = raw.get("result", raw)
        names = [r["name"] for r in base_result.get("results", [])]
        candidate = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=REPO, text=True).strip()
        import hashlib
        raw["candidate_commit"] = candidate
        raw["test_script_sha256"] = hashlib.sha256((REPO / "tools/adaptive_pi_v15_checks.py").read_bytes()).hexdigest()
        raw["result"] = {"mode": "fixed", "passed": 13, "total": len(names),
                         "results": [{"name": n, "ok": i < 13} for i, n in enumerate(names)]}
        p["fixed_result"].write_text(json.dumps(raw))
        got = _run(root / "out_fail13", p)
        results["failed_13_of_34"] = {"status": got["status"], "reasons": got["reasons"],
            "passed": got["status"]["daily_runtime_ready"] == "fail"
            and any(r.startswith("failed_case:") for r in got["reasons"])}
        # duplicate case IDs
        p = _copy(root / "dup", inputs, legacy)
        raw = json.loads(p["fixed_result"].read_text())
        raw["result"]["results"].append(dict(raw["result"]["results"][0]))
        p["fixed_result"].write_text(json.dumps(raw))
        got = _run(root / "out_dup", p)
        results["duplicate_case_ids"] = {"status": got["status"], "reasons": got["reasons"],
            "passed": got["status"]["daily_runtime_ready"] == "blocked"
            and any("duplicate_case_id" in r for r in got["reasons"])}
        # version mismatch
        p = _copy(root / "ver", inputs, legacy)
        raw = json.loads(p["fixed_result"].read_text()); raw["candidate_commit"] = "0" * 40
        p["fixed_result"].write_text(json.dumps(raw))
        got = _run(root / "out_ver", p)
        results["relabeled_old_material"] = {"status": got["status"], "reasons": got["reasons"],
            "passed": got["status"]["daily_runtime_ready"] == "blocked"
            and any("candidate_commit_mismatch" in r for r in got["reasons"])}
        # missing baseline no fallback
        got = _run(root / "out_nobase", {k: v for k, v in base.items() if k != "baseline_result"})
        results["missing_baseline"] = {"status": got["status"], "baseline": got["baseline"],
            "passed": got["baseline"].get("status") == "not_run"
            and got["baseline"].get("result") is None
            and got["status"]["daily_runtime_ready"] == "pass"}
        # formal production refused replaced
        p = _copy(root / "formal", inputs, legacy)
        formal = json.loads(p["formal_result"].read_text())
        formal["cases"]["independent_test_registration"]["production_entry"]["decision"] = "FINISH"
        p["formal_result"].write_text(json.dumps(formal))
        got = _run(root / "out_formal", p)
        results["old_formal_registration_replaced"] = {"status": got["status"], "reasons": got["reasons"],
            "passed": got["status"]["field_capture_ready"] == "fail"
            and got["status"]["formal_gate_verified"] == "not_verified"
            and any("production_did_not_refuse_test_batch" in r for r in got["reasons"])}
    return {"schema": "adaptive-pi-v1.5-acceptance-variants-1", "variants": results,
            "all_expected": all(v.get("passed") is True for v in results.values()),
            "online_requests": 0, "production_default_change": False}


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--capture", type=Path, required=True)
    ap.add_argument("--timing", type=Path, required=True)
    ap.add_argument("--fixed", type=Path, required=True)
    ap.add_argument("--admission", type=Path, required=True)
    ap.add_argument("--formal", type=Path, required=True)
    ap.add_argument("--baseline", type=Path)
    ap.add_argument("--legacy", action="append", default=[])
    ap.add_argument("--out", type=Path, required=True)
    args = ap.parse_args()
    legacy = [(item.partition("=")[0], Path(item.partition("=")[2])) for item in args.legacy]
    result = build(capture=args.capture, timing=args.timing, fixed=args.fixed, legacy=legacy,
                   admission=args.admission, formal=args.formal, baseline=args.baseline)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(result, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(json.dumps({k: v["passed"] for k, v in result["variants"].items()}, indent=2))
    raise SystemExit(0 if result["all_expected"] else 1)


if __name__ == "__main__":
    raise SystemExit(main())
