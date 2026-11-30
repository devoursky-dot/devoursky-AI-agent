import json, re, sqlite3
from datetime import datetime
import memory_engine

META = {
    "name": "memory_hygiene",
    "description": "Evaluate and clean Memory Vault DB (remove noise/duplicates, strip UI/exec-JSON clutter, backfill missing embeddings)."
}

_NOISE_RE = re.compile(r"^\[Browser Agent v[0-9.]+ 실행 결과\]", re.M)
_EXEC_JSON_RE = re.compile(r"(?:^|\n)(?:JSON\s*\n)?\{[\s\S]*?\"mode\"\s*:\s*\"exec\"[\s\S]*?\}(?=\n|$)")
_ID_RE = re.compile(r"\"id\"\s*:\s*\"([^\"]+)\"")

def _clean_record_text(cat, text):
    s = (text or "").replace("\r\n", "\n").strip()
    def _repl(m):
        idm = _ID_RE.search(m.group(0))
        return f"\n[실행 명령: {idm.group(1)}]" if idm else "\n[실행 명령 생략]"
    s = _EXEC_JSON_RE.sub(_repl, s)
    for prefix in ["Gemini의 응답", "말씀하신 내용", "You said"]:
        if s.startswith(prefix):
            s = s[len(prefix):].strip()
    s = re.sub(r"^(?:완료|Thinking Process:)\s*\n+", "", s).strip()
    s = re.sub(r"\n+완료\s*$", "", s).strip()
    if cat == "chat:User":
        lines = [ln.strip() for ln in s.split("\n") if ln.strip()]
        if len(lines) >= 2 and len(lines) % 2 == 0:
            mid = len(lines) // 2
            if lines[:mid] == lines[mid:]:
                s = "\n".join(lines[:mid])
    return re.sub(r"\n{3,}", "\n\n", s).strip()

def run(params=None):
    params = params or {}
    dry_run = bool(params.get("dryRun", False))
    max_embed = int(params.get("maxEmbed", 10))
    is_noise_fn = getattr(memory_engine, "_is_noise_log", None)

    report = {
        "timestamp": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "dbPath": str(memory_engine.DB_PATH),
        "dryRun": dry_run,
        "totalBefore": 0,
        "noiseDetected": 0,
        "duplicatesDetected": 0,
        "cleanedTextCount": 0,
        "missingEmbeddingsBefore": 0,
        "embeddingsBackfilled": 0,
        "totalAfter": 0
    }

    with memory_engine.DB_LOCK:
        conn = sqlite3.connect(str(memory_engine.DB_PATH), timeout=30.0)
        try:
            rows = conn.execute("SELECT id, category, content, embedding, content_hash FROM memories ORDER BY id ASC").fetchall()
            report["totalBefore"] = len(rows)
            seen_hashes = set()
            delete_ids = []
            updates = []
            embed_targets = []

            for rid, cat, content, emb, chash in rows:
                txt = content or ""
                is_noise = bool(_NOISE_RE.search(txt)) or (callable(is_noise_fn) and is_noise_fn(txt)) or len(txt.strip()) < 2
                if is_noise:
                    report["noiseDetected"] += 1
                    delete_ids.append(rid)
                    continue

                cleaned = txt
                if str(cat or "").startswith("chat:"):
                    cleaned = _clean_record_text(cat, txt)

                new_hash = memory_engine.compute_content_hash(cat or "", cleaned)
                if new_hash in seen_hashes:
                    report["duplicatesDetected"] += 1
                    delete_ids.append(rid)
                    continue
                seen_hashes.add(new_hash)

                if cleaned != txt or new_hash != chash:
                    if cleaned != txt:
                        report["cleanedTextCount"] += 1
                    updates.append((cleaned, new_hash, rid))

                if not emb:
                    report["missingEmbeddingsBefore"] += 1
                    if len(embed_targets) < max_embed:
                        embed_targets.append((rid, cleaned))

            if not dry_run:
                if delete_ids:
                    conn.executemany("DELETE FROM memories WHERE id = ?", [(i,) for i in delete_ids])
                if updates:
                    conn.executemany("UPDATE memories SET content = ?, content_hash = ? WHERE id = ?", updates)
                conn.commit()

            if not dry_run and embed_targets:
                for rid, ctxt in embed_targets:
                    vec = memory_engine.get_embedding(ctxt[:1500])
                    if vec:
                        conn.execute("UPDATE memories SET embedding = ? WHERE id = ?", (json.dumps(vec), rid))
                        report["embeddingsBackfilled"] += 1
                conn.commit()

            report["totalAfter"] = conn.execute("SELECT COUNT(*) FROM memories").fetchone()[0]
        finally:
            conn.close()

    return report
