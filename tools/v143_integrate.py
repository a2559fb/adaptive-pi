"""v1.4.3.1 reducer/collector entry for captured real-host receipts.

Kept as a compatibility path for callers of the v1.4.3 integration script.
All values are derived from the captured events, close receipts and
comparison receipts; missing receipts remain null/unknown.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Any

import v1431_collect


def integrate(capture_dir: Path, out_dir: Path) -> dict[str, Any]:
    result = v1431_collect.build_observer(capture_dir, out_dir)
    (out_dir / "summary.json").write_text(
        json.dumps(result, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return result


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--capture", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    result = integrate(args.capture, args.out)
    print(json.dumps({
        key: {"present": value.get("present"), "events": value.get("event_count"),
              "closed": value.get("closure", {}).get("closed")}
        for key, value in result["scenarios"].items()
    }, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
