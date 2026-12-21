#!/usr/bin/env python3
"""Offline probes for adaptive-pi ee17eba. Use a trusted local repository.
No provider calls, no real sessions, no edits to the repository.
Requires Python >= 3.10. See the companion plan for the compatibility interface.
"""
import argparse
import json
import os
from pathlib import Path
import sys
import tempfile

sys.dont_write_bytecode = True


def sessions(collect, root):
    out = []
    for i in range(20):
        path = root / f"{i}.jsonl"
        items = [
            dict(type="session", id=f"s{i}", cwd=f"/toy/p{i%2}"),
            dict(type="model_change", provider="openai-codex", modelId="gpt-6.3-astra"),
            dict(type="thinking_level_change", thinkingLevel="low"),
        ]
        a = dict(role="assistant", provider="openai-codex", model="gpt-6.3-astra",
                 thinkingLevel="low")
        for t, msg in [
            (0, dict(role="user", content="toy task")),
            (69, dict(a, usage=dict(input=80, output=10), stopReason="toolUse",
                      content=[dict(type="toolCall", id="e", name="edit", arguments={})])),
            (70, dict(role="toolResult", toolName="edit", toolCallId="e", isError=False)),
            (71, dict(a, usage=dict(input=5, output=5), stopReason="stop",
                      content=[dict(type="text", text="toy result")]))]:
            stamp = f"2026-12-20T00:{t//60:02d}:{t%60:02d}.000Z"
            items.append(dict(type="message", timestamp=stamp, message=msg))
        path.write_text("".join(json.dumps(x)+"\n" for x in items), encoding="utf-8")
        os.utime(path, (1700000000, 1700000000))
        out.append(collect.parse_session(path))
    return out


def cohort(prefix=40, total=100):
    # Complete synthetic events, with known ineligibility for a handoff.
    rows = []
    for i in range(20):
        anchors = {k: dict(observed=0, eligible=0) for k in ("T_plus", "E", "C", "G")}
        anchors["E"]["observed"] = total - prefix
        rows.append(dict(id=f"t{i}", project=f"p{i//10}", duration_ms=22000,
                         outcome="pass", strong_io=total, primary_queue=True,
                         anchors=anchors, front=dict(edited=True, prefix_io=prefix),
                         finish=dict(eligible=False, io=0)))
    return rows


def green(row, suffix, amount):
    for key in ("C", "G"):
        row["anchors"][key]["observed"] = suffix
    row["finish"] = dict(eligible=True, io=amount)


def probes(collect, p, root):
    old = sessions(collect, root)
    # The parser may keep descriptive estimates but must mark C/G missing.
    for k in ("C", "G"):
        h = old[0]["anchors"][k]
        v = h.get("eligible")
        missing = (v is None or
                   (isinstance(v, dict) and v.get("kind") in ("bounded", "unknown")) or
                   (isinstance(v, list) and len(v) == 2 and v[1] > 0))
        yield "archive_" + k, "unknown" if missing else "zero_or_exact", "zero_or_exact", "unknown"
    def unready(rows):
        return p.profile_tasks(rows, coverage={"decision_input_ready": False})["decision"]["decision"]
    def choose(rows):
        return p.decide_routes(rows)["decision"]
    yield "archive_gate", unready(old), "046-E", "HOLD_DATA"
    yield "explicit_gate", unready(cohort(prefix=90)), "FRONT", "HOLD_DATA"
    rows = cohort()
    for r in rows:
        del r["front"]
    yield "missing_front", choose(rows), "046-E", "HOLD_DATA"
    rows = cohort()
    for r in rows:
        for k in ("C", "G"):
            r["anchors"][k]["observed"] = 50
        del r["finish"]
    yield "missing_finish", choose(rows), "046-E", "HOLD_DATA"
    rows = cohort()
    for i, r in enumerate(rows):
        green(r, 50 if i < 10 else 10, 50 if i < 10 else [0, 10])
    yield "project_interval", choose(rows), "FINISH", "HOLD_DATA"
    rows = cohort(400000, 1000000)
    for i, r in enumerate(rows):
        v = 200000 - int(i == 0)
        green(r, v, v)
    yield "rounding_3999999_of_20000000", choose(rows), "FINISH", "046-E"
    yield "short_known_absent", choose(cohort(90)), "FRONT", "FRONT"
    rows = cohort()
    for r in rows:
        green(r, 20, 20)
    yield "exact_finish_threshold", choose(rows), "FINISH", "FINISH"
    rows = cohort()
    for r in rows:
        r["anchors"]["E"]["eligible"] = 40
    d = p.decide_routes(rows)
    yield "exact_E_threshold", (d["decision"], d.get("anchor")), ("047-D", "E"), ("047-D", "E")
    yield "known_fallback", choose(cohort()), "046-E", "046-E"
    yield "incident", p.decide_routes([], ["hidden_leak"])["decision"], "STOP_INCIDENT", "STOP_INCIDENT"


def audit(path):
    data = json.loads(path.read_text(encoding="utf-8"))
    rows = data["rows"]
    ix = {(r["task"], r["condition"]): r for r in rows}
    tasks = sorted({r["task"] for r in rows})
    if len(ix) != len(rows) or len(tasks) != 6:
        raise ValueError("047-D row integrity")
    a_total = f_total = flash = n = solved = a_pass = f_pass = 0
    for task in tasks:
        a, f = [ix[task, k] for k in ("D-A", "D-F")]
        if a["missing_usage"] or f["missing_usage"] or a["triggered"] != f["triggered"]:
            raise ValueError(task)
        if a["triggered"]:
            n += 1
            if (not a["prefix_hash"] or a["prefix_hash"] != f["prefix_hash"]
                    or a["cut_artifact_pass"] != f["cut_artifact_pass"]):
                raise ValueError(task)
            solved += int(a["cut_artifact_pass"] is True)
        elif a["usage"] != f["usage"] or a["cut_artifact_pass"] is not None or f["cut_artifact_pass"] is not None:
            raise ValueError(task)
        a_total += a["strong_io"]
        f_total += f["strong_io"]
        flash += f["flash_io"]
        a_pass += a["on_time_pass"]
        f_pass += f["on_time_pass"]
    return a_total, f_total, flash, n, solved, a_pass, f_pass


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--repo", type=Path, default=Path.cwd())
    ap.add_argument("--expect", choices=["baseline", "fixed"], default="fixed")
    args = ap.parse_args()
    root = args.repo.resolve()
    sys.path.insert(0, str(root/"tools"))
    import v14_collect as c
    import v14_profile as p
    with tempfile.TemporaryDirectory() as td:
        results = list(probes(c, p, Path(td)))
    expected = (46733, 36232, 21262, 2, 2, 5, 5)
    results.append(("047D_public", audit(root/"experiments/data/v1.4/047-D/summary.json"), expected, expected))
    mismatch = 0
    for name, actual, before, after in results:
        target = before if args.expect == "baseline" else after
        mismatch += (actual != target)
        print("OK" if actual == target else "DIFF", name, "got", actual, "want", target)
    print(f"{args.expect}: {len(results)-mismatch}/{len(results)} matched")
    return int(mismatch > 0)


if __name__ == "__main__":
    raise SystemExit(main())
