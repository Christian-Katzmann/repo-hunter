#!/usr/bin/env python3
"""
One-shot rename pass for existing runs + gems.

Reads scripts/rename-historical-runs.json and writes new names into:
  - digest/runs/<TS>/nickname.txt
  - digest/runs/<TS>/manifest.json (nickname + gems[i].title)
  - digest/runs/<TS>/gems/<NNN>/meta.json (title)
  - state/findings.db: runs.nickname, gems.title (by source_key)

Originals are preserved as:
  - digest/runs/<TS>/nickname.legacy.txt
  - meta.json keeps legacy_title alongside the new title

Idempotent: re-running is safe; legacy fields aren't re-archived once set.
"""
from __future__ import annotations

import json
import os
import sqlite3
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RENAME_FILE = ROOT / "scripts" / "rename-historical-runs.json"
RUNS_DIR = ROOT / "digest" / "runs"
DB_PATH = ROOT / "state" / "findings.db"


def load_json(p: Path):
    with p.open() as f:
        return json.load(f)


def write_json(p: Path, data) -> None:
    tmp = p.with_suffix(p.suffix + ".tmp")
    with tmp.open("w") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)
        f.write("\n")
    tmp.replace(p)


def rename_run(ts: str, new_nick: str, db: sqlite3.Connection) -> dict:
    run_dir = RUNS_DIR / ts
    manifest_path = run_dir / "manifest.json"
    nickname_path = run_dir / "nickname.txt"
    legacy_path = run_dir / "nickname.legacy.txt"
    stats = {"ts": ts, "manifest": False, "nickname_txt": False, "sqlite": False}

    if manifest_path.exists():
        manifest = load_json(manifest_path)
        old = manifest.get("nickname")
        if old and old != new_nick and "legacy_nickname" not in manifest:
            manifest["legacy_nickname"] = old
        manifest["nickname"] = new_nick
        write_json(manifest_path, manifest)
        stats["manifest"] = True

    if nickname_path.exists():
        old = nickname_path.read_text().strip()
        if old and old != new_nick and not legacy_path.exists():
            legacy_path.write_text(old + "\n")
    nickname_path.write_text(new_nick + "\n")
    stats["nickname_txt"] = True

    cur = db.execute("SELECT nickname FROM runs WHERE id = ?;", (ts,))
    row = cur.fetchone()
    if row is not None:
        db.execute("UPDATE runs SET nickname = ? WHERE id = ?;", (new_nick, ts))
        stats["sqlite"] = True

    return stats


def rename_gem(ts: str, gem_id: str, new_title: str, db: sqlite3.Connection) -> dict:
    run_dir = RUNS_DIR / ts
    meta_path = run_dir / "gems" / gem_id / "meta.json"
    manifest_path = run_dir / "manifest.json"
    stats = {
        "ts": ts,
        "gem": gem_id,
        "meta": False,
        "manifest": False,
        "sqlite": False,
    }

    source_key = None
    if meta_path.exists():
        meta = load_json(meta_path)
        old = meta.get("title")
        if old and old != new_title and "legacy_title" not in meta:
            meta["legacy_title"] = old
        meta["title"] = new_title
        write_json(meta_path, meta)
        stats["meta"] = True
        source_key = meta.get("source_key") or (meta.get("source") or {}).get(
            "source_key"
        )
        if not source_key:
            src = meta.get("source") or {}
            backend = src.get("backend")
            if backend == "web" and src.get("canonical_url"):
                source_key = f"web:{src['canonical_url']}"
            elif backend == "web" and src.get("url"):
                source_key = f"web:{src['url']}"
            elif src.get("repo") and src.get("path"):
                source_key = f"{src['repo']}:{src['path']}"

    if manifest_path.exists():
        manifest = load_json(manifest_path)
        for g in manifest.get("gems", []):
            if g.get("id") == gem_id:
                if (
                    g.get("title")
                    and g["title"] != new_title
                    and "legacy_title" not in g
                ):
                    g["legacy_title"] = g["title"]
                g["title"] = new_title
                if not source_key:
                    source_key = g.get("source_key")
                stats["manifest"] = True
                break
        write_json(manifest_path, manifest)

    if source_key:
        cur = db.execute(
            "SELECT title FROM gems WHERE source_key = ?;", (source_key,)
        )
        row = cur.fetchone()
        if row is not None:
            db.execute(
                "UPDATE gems SET title = ? WHERE source_key = ?;",
                (new_title, source_key),
            )
            stats["sqlite"] = True

    return stats


def main() -> int:
    if not RENAME_FILE.exists():
        print(f"missing {RENAME_FILE}", file=sys.stderr)
        return 1
    plan = load_json(RENAME_FILE)
    nicknames = plan.get("nicknames", {})
    gem_titles = plan.get("gem_titles", {})

    db = sqlite3.connect(DB_PATH)
    try:
        db.execute("BEGIN;")
        nick_stats = [rename_run(ts, nick, db) for ts, nick in nicknames.items()]
        gem_stats = []
        for key, new_title in gem_titles.items():
            ts, gem_id = key.split("/", 1)
            gem_stats.append(rename_gem(ts, gem_id, new_title, db))
        db.commit()
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()

    nick_ok = sum(1 for s in nick_stats if s["manifest"] or s["sqlite"])
    gem_ok = sum(1 for s in gem_stats if s["meta"] or s["sqlite"])
    print(f"renamed {nick_ok}/{len(nick_stats)} runs")
    print(f"renamed {gem_ok}/{len(gem_stats)} gems")
    misses = [
        s for s in gem_stats if not (s["meta"] or s["manifest"] or s["sqlite"])
    ]
    if misses:
        print(f"WARNING: {len(misses)} gem renames had no target:")
        for s in misses:
            print(f"  {s['ts']}/{s['gem']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
