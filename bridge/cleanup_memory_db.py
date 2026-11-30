import sys
import json
import sqlite3
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import memory_engine


def main():
    db_path = memory_engine.DB_PATH
    backup_dir = db_path.parent / "backups"
    backup_dir.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    backup_path = backup_dir / f"memory_index_backup_{stamp}.sqlite"

    before_size = round(db_path.stat().st_size / (1024 * 1024), 2)

    src = sqlite3.connect(str(db_path), timeout=30.0)
    dst = sqlite3.connect(str(backup_path))
    try:
        src.backup(dst)
    finally:
        dst.close()
        src.close()

    conn = sqlite3.connect(str(db_path), timeout=30.0)
    try:
        rows = conn.execute(
            "SELECT id, category, title, content, embedding, content_hash FROM memories ORDER BY id DESC"
        ).fetchall()

        before_rows = len(rows)
        rows.sort(key=lambda r: (1 if (r[4] and len(r[4]) > 10) else 0, r[0]), reverse=True)

        seen_hashes = set()
        delete_noise_ids = []
        delete_dup_ids = []
        update_hashes = []

        for rid, cat, title, content, emb, chash in rows:
            cat_str = cat or ""
            is_chat = cat_str.lower().startswith("chat:")
            if is_chat and memory_engine._is_noise_log(content):
                delete_noise_ids.append(rid)
                continue

            basis = memory_engine.clean_chat_text(content) if is_chat else (content or "").strip()
            if is_chat and len(basis) < 2:
                delete_noise_ids.append(rid)
                continue

            hash_source = basis if is_chat else f"{title or ''}\n{basis}"
            computed = memory_engine.compute_content_hash(cat_str, hash_source)
            if computed in seen_hashes:
                delete_dup_ids.append(rid)
                continue

            seen_hashes.add(computed)
            if chash != computed:
                update_hashes.append((computed, rid))

        all_delete = delete_noise_ids + delete_dup_ids
        for i in range(0, len(all_delete), 500):
            chunk = all_delete[i:i + 500]
            placeholders = ",".join("?" for _ in chunk)
            conn.execute(f"DELETE FROM memories WHERE id IN ({placeholders})", chunk)

        if update_hashes:
            conn.executemany("UPDATE memories SET content_hash = ? WHERE id = ?", update_hashes)

        conn.commit()
        conn.isolation_level = None
        conn.execute("VACUUM")
        conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")

        after_rows = conn.execute("SELECT COUNT(*) FROM memories").fetchone()[0]
        by_cat = dict(conn.execute("SELECT category, COUNT(*) FROM memories GROUP BY category").fetchall())
    finally:
        conn.close()

    after_size = round(db_path.stat().st_size / (1024 * 1024), 2)
    report = {
        "ok": True,
        "backupFile": str(backup_path),
        "beforeRows": before_rows,
        "afterRows": after_rows,
        "deletedNoise": len(delete_noise_ids),
        "deletedDuplicates": len(delete_dup_ids),
        "backfilledHashes": len(update_hashes),
        "beforeSizeMB": before_size,
        "afterSizeMB": after_size,
        "byCategory": by_cat
    }
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
