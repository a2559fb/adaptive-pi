"""Safe local .adaptive-pi -> XDG v1.5 migration utility.

Reads legacy state, creates a verified SQLite backup at the XDG destination,
preserves an untouched raw backup under the XDG migration directory, then
removes the legacy directory only after verification. Archived experiment
snapshots under adaptive-pi-experiments/rounds are excluded by default.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import sqlite3
import stat
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def canonical(path: Path) -> Path:
    try:
        return path.resolve()
    except OSError:
        return path.absolute()


def project_root_for(legacy: Path, home: Path) -> Path:
    if legacy == home / ".adaptive-pi":
        return canonical(home)
    parent = legacy.parent.resolve()
    try:
        top = subprocess.check_output(["git", "-C", str(parent), "rev-parse", "--show-toplevel"],
                                      text=True, stderr=subprocess.DEVNULL).strip()
        return canonical(Path(top))
    except Exception:  # noqa: BLE001
        return parent


def xdg_layout(home: Path, root: Path, env: dict[str, str]) -> dict[str, Path]:
    def root_env(key: str, default: Path) -> Path:
        raw = env.get(key, "").strip()
        if raw and os.path.isabs(raw):
            return Path(raw)
        return default
    config = root_env("XDG_CONFIG_HOME", home / ".config")
    data = root_env("XDG_DATA_HOME", home / ".local" / "share")
    state = root_env("XDG_STATE_HOME", home / ".local" / "state")
    cache = root_env("XDG_CACHE_HOME", home / ".cache")
    key = "project-" + hashlib.sha256(str(root).encode()).hexdigest()[:16]
    project_data = data / "adaptive-pi" / "projects" / key
    project_state = state / "adaptive-pi" / "projects" / key
    legacy_run = project_state / "runs" / "legacy-pre-v1.5"
    return {
        "storage_key": key,
        "config": config / "adaptive-pi",
        "data_root": data / "adaptive-pi",
        "state_root": state / "adaptive-pi",
        "cache_root": cache / "adaptive-pi",
        "project_data": project_data,
        "project_state": project_state,
        "artifacts": project_data / "artifacts",
        "memory_db": project_data / "memory.sqlite",
        "legacy_backup_file": project_data / "memory.sqlite.v05.bak",
        "trace": legacy_run / "trace.jsonl",
        "migration_record": project_state / "migration.json",
    }


def chmod_private(path: Path, directory: bool = False) -> None:
    try:
        os.chmod(path, 0o700 if directory else 0o600)
    except OSError:
        pass


def mkdir_private(path: Path) -> None:
    path.mkdir(parents=True, exist_ok=True)
    chmod_private(path, True)


def table_counts(con: sqlite3.Connection) -> dict[str, int]:
    rows = con.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").fetchall()
    counts: dict[str, int] = {}
    for (name,) in rows:
        try:
            counts[name] = int(con.execute(f'SELECT COUNT(*) FROM "{name.replace(chr(34), chr(34)*2)}"').fetchone()[0])
        except sqlite3.Error:
            counts[name] = -1
    return counts


def sqlite_backup(source: Path, destination: Path) -> dict[str, Any]:
    if destination.exists():
        raise RuntimeError(f"destination already exists: {destination}")
    mkdir_private(destination.parent)
    fd, temp_name = tempfile.mkstemp(prefix=".memory.", suffix=".sqlite", dir=destination.parent)
    os.close(fd)
    temp = Path(temp_name)
    try:
        src = sqlite3.connect(f"file:{source}?mode=ro", uri=True)
        try:
            dst = sqlite3.connect(temp)
            try:
                src.backup(dst)
                dst.commit()
                integrity = dst.execute("PRAGMA integrity_check").fetchone()[0]
                source_counts = table_counts(src)
                dest_counts = table_counts(dst)
            finally:
                dst.close()
        finally:
            src.close()
        if integrity != "ok":
            raise RuntimeError(f"destination integrity_check failed: {integrity}")
        if source_counts != dest_counts:
            raise RuntimeError("table row count mismatch after backup")
        chmod_private(temp)
        os.replace(temp, destination)
        chmod_private(destination)
        return {"source_bytes": source.stat().st_size, "destination_bytes": destination.stat().st_size,
                "integrity_check": integrity, "table_rows": dest_counts,
                "tables": len(dest_counts), "sha256": sha256_file(destination)}
    except Exception:
        try:
            temp.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def copy_file_verified(source: Path, destination: Path) -> dict[str, Any]:
    mkdir_private(destination.parent)
    if destination.exists():
        raise RuntimeError(f"destination already exists: {destination}")
    temp = destination.parent / f".{destination.name}.tmp-{os.getpid()}"
    shutil.copyfile(source, temp)
    chmod_private(temp)
    source_sha = sha256_file(source)
    dest_sha = sha256_file(temp)
    if source_sha != dest_sha:
        temp.unlink(missing_ok=True)
        raise RuntimeError(f"copy verification failed for {source}")
    os.replace(temp, destination)
    chmod_private(destination)
    return {"source": str(source), "destination": str(destination), "bytes": destination.stat().st_size,
            "sha256": source_sha}


def copy_tree_verified(source_dir: Path, destination_dir: Path) -> list[dict[str, Any]]:
    copied: list[dict[str, Any]] = []
    mkdir_private(destination_dir)
    for source in sorted(p for p in source_dir.rglob("*") if p.is_file() and not p.is_symlink()):
        rel = source.relative_to(source_dir)
        destination = destination_dir / rel
        copied.append(copy_file_verified(source, destination))
    return copied


def snapshot_tree(source: Path, backup_dir: Path) -> dict[str, Any]:
    if backup_dir.exists():
        raise RuntimeError(f"backup already exists: {backup_dir}")
    shutil.copytree(source, backup_dir, symlinks=True)
    files = []
    for path in sorted(p for p in backup_dir.rglob("*") if p.is_file()):
        files.append({"path": str(path.relative_to(backup_dir)), "bytes": path.stat().st_size,
                      "sha256": sha256_file(path)})
    return {"backup_dir": str(backup_dir), "file_count": len(files), "files": files}


def migrate_one(legacy: Path, home: Path, env: dict[str, str], migration_root: Path,
                apply: bool) -> dict[str, Any]:
    root = project_root_for(legacy, home)
    layout = xdg_layout(home, root, env)
    result: dict[str, Any] = {
        "legacy": str(legacy), "project_root": str(root), "storage_key": layout["storage_key"],
        "destination": {k: str(v) for k, v in layout.items() if k not in ("storage_key",)},
        "status": "planned", "files": [],
    }
    for key in ("project_data", "project_state", "trace", "migration_record"):
        target = layout[key]
        if legacy == target or legacy in target.parents or target == legacy:
            result["status"] = "blocked"
            result["error"] = "destination overlaps legacy path"
            return result
    if not apply:
        return result
    if layout["memory_db"].exists() or layout["migration_record"].exists():
        result["status"] = "blocked"
        result["error"] = "destination already contains migrated state; refusing to overwrite"
        return result
    raw_backup = migration_root / layout["storage_key"] / "adaptive-pi-backup"
    backup_info = snapshot_tree(legacy, raw_backup)
    result["raw_backup"] = backup_info
    try:
        mkdir_private(layout["project_data"])
        mkdir_private(layout["project_state"])
        mkdir_private(layout["trace"].parent)
        source_db = legacy / "memory.sqlite"
        if source_db.exists():
            result["files"].append({"kind": "sqlite_backup", **sqlite_backup(source_db, layout["memory_db"])})
        legacy_bak = legacy / "memory.sqlite.v05.bak"
        if legacy_bak.exists():
            result["files"].append({"kind": "legacy_db_backup",
                                    **copy_file_verified(legacy_bak, layout["legacy_backup_file"])})
        artifacts = legacy / "artifacts"
        if artifacts.is_dir():
            result["files"].append({"kind": "artifacts", "files": copy_tree_verified(artifacts, layout["artifacts"])})
        trace = legacy / "traces.jsonl"
        if trace.exists():
            result["files"].append({"kind": "trace", **copy_file_verified(trace, layout["trace"])})
        known = {"memory.sqlite", "memory.sqlite-wal", "memory.sqlite-shm", "memory.sqlite.v05.bak",
                 "traces.jsonl", "artifacts"}
        for other in sorted(p for p in legacy.rglob("*") if p.is_file()):
            rel = other.relative_to(legacy)
            if rel.parts[0] in known:
                continue
            result["files"].append({"kind": "other", **copy_file_verified(
                other, layout["project_data"] / "legacy-other" / rel)})
        record = {
            "schema": "adaptive-pi-migration-v1.5-1",
            "migrated_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
            "project_root": str(root), "storage_key": layout["storage_key"],
            "legacy_path": str(legacy), "raw_backup": str(raw_backup),
            "destination": {k: str(v) for k, v in layout.items() if k not in ("storage_key",)},
            "files": result["files"],
        }
        temp_record = layout["migration_record"].parent / f".migration.{os.getpid()}.json"
        temp_record.write_text(json.dumps(record, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        chmod_private(temp_record)
        os.replace(temp_record, layout["migration_record"])
        chmod_private(layout["migration_record"])
        # Verify all copied files once more before removing the legacy directory.
        for item in result["files"]:
            if "files" in item:
                for f in item["files"]:
                    if not Path(f["destination"]).is_file() or sha256_file(Path(f["destination"])) != f["sha256"]:
                        raise RuntimeError(f"final verification failed: {f['destination']}")
            elif "destination" in item and "sha256" in item:
                if not Path(item["destination"]).is_file() or sha256_file(Path(item["destination"])) != item["sha256"]:
                    raise RuntimeError(f"final verification failed: {item['destination']}")
        shutil.rmtree(legacy)
        result["status"] = "migrated"
        return result
    except Exception as error:  # noqa: BLE001
        result["status"] = "error"
        result["error"] = f"{type(error).__name__}: {error}"
        result["legacy_preserved"] = legacy.exists()
        return result


def cleanup_gitignores(documents: Path, excluded: Path, apply: bool) -> list[dict[str, Any]]:
    changes: list[dict[str, Any]] = []
    for path in sorted(documents.rglob(".gitignore")):
        try:
            resolved = path.resolve()
        except OSError:
            continue
        if resolved == excluded or excluded in resolved.parents:
            continue
        try:
            lines = path.read_text(encoding="utf-8").splitlines()
        except Exception:  # noqa: BLE001
            continue
        filtered = [line for line in lines if line.strip() not in (".adaptive-pi/", ".adaptive-pi")]
        if filtered == lines:
            continue
        entry = {"path": str(path), "removed": [line for line in lines if line.strip() in (".adaptive-pi/", ".adaptive-pi")]}
        if apply:
            # Preserve other lines; remove only the legacy ignore pattern.
            new_text = "\n".join(filtered).rstrip() + "\n"
            path.write_text(new_text, encoding="utf-8")
            entry["status"] = "updated"
        else:
            entry["status"] = "planned"
        changes.append(entry)
    return changes


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--home", type=Path, default=Path("/home/tzx"))
    ap.add_argument("--documents", type=Path, default=Path("/home/tzx/Documents"))
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--config", action="store_true", help="write XDG config selecting daily mode")
    args = ap.parse_args()
    home = args.home.resolve()
    documents = args.documents.resolve()
    excluded = (documents / "GitHub" / "adaptive-pi-experiments" / "rounds").resolve()
    env = {k: v for k, v in os.environ.items() if k.startswith("XDG_") or k == "HOME"}
    timestamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    state_home = Path(env.get("XDG_STATE_HOME", str(home / ".local" / "state")))
    migration_root = state_home / "adaptive-pi" / "migrations" / timestamp
    candidates: list[tuple[Path, str]] = []
    home_legacy = home / ".adaptive-pi"
    if home_legacy.is_dir() and not home_legacy.is_symlink():
        candidates.append((home_legacy, "home"))
    excluded_count = 0
    for path in sorted(documents.rglob(".adaptive-pi")):
        if not path.is_dir() or path.is_symlink():
            continue
        resolved = path.resolve()
        if resolved == excluded or excluded in resolved.parents:
            excluded_count += 1
            continue
        candidates.append((resolved, "documents"))
    results = []
    if args.apply:
        mkdir_private(migration_root)
    seen: set[Path] = set()
    for legacy, origin in candidates:
        if legacy in seen:
            continue
        seen.add(legacy)
        results.append({"origin": origin, **migrate_one(legacy, home, env, migration_root, args.apply)})
    ignored = cleanup_gitignores(documents, excluded, args.apply) if args.apply else cleanup_gitignores(documents, excluded, False)
    config_result = None
    if args.config and args.apply:
        config_dir = Path(env.get("XDG_CONFIG_HOME", str(home / ".config"))) / "adaptive-pi"
        mkdir_private(config_dir)
        config_path = config_dir / "config.json"
        payload = {"schema": "adaptive-pi-user-config-v1.5-1", "mode": "daily",
                   "field_observation": {"enabled": False},
                   "note": "daily runtime paths selected after verified local migration; research observation remains off"}
        temp = config_dir / f".config.{os.getpid()}.json"
        temp.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        chmod_private(temp)
        os.replace(temp, config_path)
        chmod_private(config_path)
        config_result = {"path": str(config_path), "mode": "daily", "bytes": config_path.stat().st_size}
    summary = {
        "schema": "adaptive-pi-migration-report-v1.5-1",
        "applied": args.apply,
        "timestamp": timestamp,
        "home": str(home),
        "documents": str(documents),
        "excluded_sealed_snapshots": excluded_count,
        "migration_root": str(migration_root),
        "results": results,
        "gitignore_changes": ignored,
        "config": config_result,
    }
    if args.apply:
        report_path = migration_root / "report.json"
        report_path.write_text(json.dumps(summary, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        chmod_private(report_path)
        summary["report_path"] = str(report_path)
    print(json.dumps(summary, indent=2, ensure_ascii=False))
    if args.apply and any(r.get("status") == "error" for r in results):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
