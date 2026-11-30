import os
import re
import json
import math
import time
import hashlib
import sqlite3
import threading
import urllib.request
from datetime import datetime
from pathlib import Path

_CONFIG_FILE = Path(__file__).resolve().parent / "storage_config.json"

def _load_configured_vault():
    try:
        if _CONFIG_FILE.is_file():
            cfg = json.loads(_CONFIG_FILE.read_text(encoding="utf-8"))
            v = str(cfg.get("vaultDir") or "").strip()
            if v:
                return Path(v).resolve()
    except Exception:
        pass
    return None

def set_vault_root(new_path):
    global VAULT_ROOT, CHAT_DIR, DB_PATH, MANUAL_DIR, MANUAL_HISTORY_DIR, MANUAL_PATH
    VAULT_ROOT = Path(new_path).resolve()
    CHAT_DIR = VAULT_ROOT / "Gemini_Chats"
    DB_PATH = VAULT_ROOT / "Knowledge_DB" / "memory_index.sqlite"
    MANUAL_DIR = VAULT_ROOT / "System_Manuals"
    MANUAL_HISTORY_DIR = MANUAL_DIR / "history"
    MANUAL_PATH = MANUAL_DIR / "GNFLHS_AGENT_MANUAL.md"
    for _d in [VAULT_ROOT, CHAT_DIR, DB_PATH.parent, MANUAL_DIR, MANUAL_HISTORY_DIR]:
        _d.mkdir(parents=True, exist_ok=True)
    init_db()
    return str(VAULT_ROOT)

_ENV_VAULT = os.environ.get("GNFLHS_VAULT_DIR", "").strip()
_CFG_VAULT = _load_configured_vault()
if _ENV_VAULT:
    VAULT_ROOT = Path(_ENV_VAULT).resolve()
elif _CFG_VAULT:
    VAULT_ROOT = _CFG_VAULT
else:
    VAULT_ROOT = Path(r"E:\AI_Memory_Vault") if Path("E:/").exists() else (Path(__file__).resolve().parent.parent / "vault")

CHAT_DIR = VAULT_ROOT / "Gemini_Chats"
DB_PATH = VAULT_ROOT / "Knowledge_DB" / "memory_index.sqlite"
MANUAL_DIR = VAULT_ROOT / "System_Manuals"
MANUAL_HISTORY_DIR = MANUAL_DIR / "history"
MANUAL_PATH = MANUAL_DIR / "GNFLHS_AGENT_MANUAL.md"

for _d in [VAULT_ROOT, CHAT_DIR, DB_PATH.parent, MANUAL_DIR, MANUAL_HISTORY_DIR]:
    _d.mkdir(parents=True, exist_ok=True)

DB_LOCK = threading.Lock()
_OLLAMA_FAIL_UNTIL = 0.0

_GEMINI_NOISE_PATTERNS = [
    r"Gemini는 AI이며 인물 등에 관한 정보 제공 시 실수를 할 수 있습니다\.?.*",
    r"개인 정보 보호 및 Gemini.*",
    r"^\s*자동 모드\s*$",
    r"^\s*새 창에서 열기\s*$",
    r"^\s*도움말\s*$",
]


def _get_conn():
    conn = sqlite3.connect(str(DB_PATH), timeout=15.0)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    return conn


def init_db():
    with DB_LOCK:
        conn = _get_conn()
        try:
            conn.execute("""
                CREATE TABLE IF NOT EXISTS memories (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    created_at TEXT,
                    source_pc TEXT,
                    category TEXT,
                    title TEXT,
                    content TEXT,
                    embedding TEXT,
                    content_hash TEXT
                )
            """)
            cols = {row[1] for row in conn.execute("PRAGMA table_info(memories)").fetchall()}
            if "content_hash" not in cols:
                conn.execute("ALTER TABLE memories ADD COLUMN content_hash TEXT")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_memories_hash ON memories(content_hash)")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_memories_cat ON memories(category)")
            conn.commit()
        finally:
            conn.close()


init_db()


def clean_chat_text(text: str) -> str:
    if not text:
        return ""
    lines = text.replace("\r\n", "\n").split("\n")
    cleaned = []
    for line in lines:
        s = line.strip()
        if any(re.search(pat, s) for pat in _GEMINI_NOISE_PATTERNS):
            continue
        cleaned.append(line)
    result = "\n".join(cleaned)
    result = re.sub(r"\n{3,}", "\n\n", result).strip()
    return result


def compute_content_hash(category: str, text: str) -> str:
    normalized = re.sub(r"\s+", " ", (text or "").strip().lower())
    raw = f"{category.lower()}|{normalized[:4000]}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:32]


def get_embedding(text: str, model: str = "nomic-embed-text"):
    global _OLLAMA_FAIL_UNTIL
    if not text or not text.strip():
        return None
    if time.time() < _OLLAMA_FAIL_UNTIL:
        return None
    try:
        req_body = json.dumps({"model": model, "prompt": text[:4000]}).encode("utf-8")
        req = urllib.request.Request(
            "http://127.0.0.1:11434/api/embeddings",
            data=req_body,
            headers={"Content-Type": "application/json"},
            method="POST"
        )
        with urllib.request.urlopen(req, timeout=3.5) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            return data.get("embedding")
    except Exception:
        _OLLAMA_FAIL_UNTIL = time.time() + 30.0
        return None


def cosine_sim(a, b):
    if not a or not b or len(a) != len(b):
        return 0.0
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(y * y for y in b))
    return dot / (na * nb) if na and nb else 0.0


def save_chat_turn(
    session_id: str,
    role: str,
    text: str,
    source_pc: str = "UnknownPC",
    title: str = "",
    force: bool = False
):
    cleaned = clean_chat_text(text)
    if len(cleaned) < 2:
        return {"ok": True, "skipped": True, "reason": "empty", "embedded": False}

    now_dt = datetime.now()
    now = now_dt.strftime("%Y-%m-%d %H:%M:%S")
    day_str = now_dt.strftime("%Y-%m-%d")
    safe_sid = "".join(c for c in (session_id or "default") if c.isalnum() or c in ("-", "_"))[:40] or "default"
    md_file = CHAT_DIR / f"{day_str}_{safe_sid}.md"
    category = f"chat:{role}"
    safe_title = (title or safe_sid).strip()
    c_hash = compute_content_hash(category, cleaned)

    with DB_LOCK:
        conn = _get_conn()
        try:
            if not force:
                dup = conn.execute(
                    "SELECT id FROM memories WHERE content_hash = ? LIMIT 1",
                    (c_hash,)
                ).fetchone()
                if dup:
                    return {
                        "ok": True,
                        "skipped": True,
                        "reason": "duplicate",
                        "existingId": dup[0],
                        "file": str(md_file),
                        "embedded": False
                    }

            latest = conn.execute(
                "SELECT id, created_at, content FROM memories WHERE category = ? AND title = ? ORDER BY id DESC LIMIT 1",
                (category, safe_title)
            ).fetchone()

            if latest and not force:
                lid, l_created, l_content = latest
                l_norm = re.sub(r"\s+", " ", (l_content or "").strip())
                c_norm = re.sub(r"\s+", " ", cleaned)
                try:
                    elapsed = abs((now_dt - datetime.strptime(l_created, "%Y-%m-%d %H:%M:%S")).total_seconds())
                except Exception:
                    elapsed = 9999
                if l_norm == c_norm:
                    return {
                        "ok": True,
                        "skipped": True,
                        "reason": "duplicate_latest",
                        "existingId": lid,
                        "file": str(md_file),
                        "embedded": False
                    }
                if elapsed <= 180 and len(l_norm) >= 15 and c_norm.startswith(l_norm[:min(80, len(l_norm))]) and len(c_norm) > len(l_norm):
                    emb = get_embedding(cleaned)
                    conn.execute(
                        "UPDATE memories SET created_at = ?, source_pc = ?, content = ?, embedding = ?, content_hash = ? WHERE id = ?",
                        (now, source_pc, cleaned[:12000], json.dumps(emb) if emb else "", c_hash, lid)
                    )
                    conn.commit()
                    header = f"# Gemini 대화 기록 ({day_str} / Session: {safe_sid})\n\n" if not md_file.exists() else ""
                    entry = f"{header}### [{now}] ({source_pc}) **{role}** (갱신)\n{cleaned}\n\n---\n\n"
                    with md_file.open("a", encoding="utf-8") as f:
                        f.write(entry)
                    return {
                        "ok": True,
                        "updated": True,
                        "id": lid,
                        "file": str(md_file),
                        "embedded": bool(emb)
                    }

            header = f"# Gemini 대화 기록 ({day_str} / Session: {safe_sid})\n\n" if not md_file.exists() else ""
            entry = f"{header}### [{now}] ({source_pc}) **{role}**\n{cleaned}\n\n---\n\n"
            with md_file.open("a", encoding="utf-8") as f:
                f.write(entry)

            emb = get_embedding(cleaned)
            cur = conn.execute(
                "INSERT INTO memories (created_at, source_pc, category, title, content, embedding, content_hash) VALUES (?, ?, ?, ?, ?, ?, ?)",
                (now, source_pc, category, safe_title, cleaned[:12000], json.dumps(emb) if emb else "", c_hash)
            )
            conn.commit()
            return {
                "ok": True,
                "id": cur.lastrowid,
                "file": str(md_file),
                "embedded": bool(emb),
                "skipped": False
            }
        finally:
            conn.close()


def save_chat_batch(
    session_id: str,
    turns: list,
    source_pc: str = "UnknownPC",
    title: str = "",
    force: bool = False
):
    saved = 0
    updated = 0
    skipped = 0
    last_file = ""
    for t in (turns or []):
        role = str(t.get("role", "User"))
        text = str(t.get("text", ""))
        if not force and _is_noise_log(text):
            skipped += 1
            continue
        res = save_chat_turn(
            session_id=session_id,
            role=role,
            text=text,
            source_pc=source_pc,
            title=title,
            force=force
        )
        if res.get("file"):
            last_file = res["file"]
        if res.get("updated"):
            updated += 1
        elif res.get("skipped"):
            skipped += 1
        elif res.get("ok"):
            saved += 1
    return {
        "ok": True,
        "sessionId": session_id,
        "title": title,
        "totalTurns": len(turns or []),
        "saved": saved,
        "updated": updated,
        "skipped": skipped,
        "file": last_file
    }


def save_knowledge(title: str, content: str, category: str = "document", source_pc: str = "Server"):
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    cleaned = (content or "").strip()
    c_hash = compute_content_hash(category, f"{title}\n{cleaned}")
    emb = get_embedding(f"{title}\n{cleaned[:3500]}")
    with DB_LOCK:
        conn = _get_conn()
        try:
            cur = conn.execute(
                "INSERT INTO memories (created_at, source_pc, category, title, content, embedding, content_hash) VALUES (?, ?, ?, ?, ?, ?, ?)",
                (now, source_pc, category, title, cleaned[:24000], json.dumps(emb) if emb else "", c_hash)
            )
            conn.commit()
            return {"ok": True, "id": cur.lastrowid, "title": title, "category": category, "embedded": bool(emb)}
        finally:
            conn.close()


def _is_noise_log(content: str) -> bool:
    s = (content or "").lstrip()
    if s.startswith("[Browser Agent v") and '"results"' in s[:400]:
        return True
    if '"agentVersion"' in s[:250] and '"batchCount"' in s[:350]:
        return True
    return False


def recall_memory(query: str, top_k: int = 5, category: str = "all", exclude_noise: bool = True):
    query = (query or "").strip()
    top_k = max(1, min(int(top_k or 5), 30))
    cat_filter = (category or "all").strip().lower()
    q_lower = query.lower()
    wants_agent_logs = any(k in q_lower for k in ("browser agent", "실행 결과", "agentversion", "batchcount"))

    q_emb = get_embedding(query) if query else None
    conn = _get_conn()
    try:
        pinned_rows = conn.execute(
            "SELECT id, created_at, source_pc, category, title, content, embedding FROM memories "
            "WHERE category NOT LIKE 'chat:%' ORDER BY id DESC LIMIT 500"
        ).fetchall()
        recent_rows = conn.execute(
            "SELECT id, created_at, source_pc, category, title, content, embedding FROM memories "
            "WHERE category LIKE 'chat:%' ORDER BY id DESC LIMIT 2000"
        ).fetchall()
    finally:
        conn.close()

    rows = pinned_rows + recent_rows
    keywords = [w for w in re.split(r"\s+", q_lower) if len(w) >= 2]
    scored = []

    for rid, created_at, source_pc, cat, title, content, emb_str in rows:
        cat_low = (cat or "").lower()
        if cat_filter == "manual" and cat_low != "manual":
            continue
        elif cat_filter == "knowledge" and cat_low.startswith("chat:"):
            continue
        elif cat_filter == "chat" and not cat_low.startswith("chat:"):
            continue
        elif cat_filter not in ("all", "manual", "knowledge", "chat") and cat_filter not in cat_low:
            continue

        if exclude_noise and not wants_agent_logs and _is_noise_log(content):
            continue

        if not query:
            score = 1.0
        else:
            score = 0.0
            if q_emb and emb_str:
                try:
                    score += cosine_sim(q_emb, json.loads(emb_str)) * 0.8
                except Exception:
                    pass
            haystack = f"{title} {content}".lower()
            if q_lower in haystack:
                score += 0.55
            elif keywords:
                hits = sum(1 for k in keywords if k in haystack)
                score += 0.35 * (hits / len(keywords))
            if cat_low == "manual":
                score += 0.12
            elif not cat_low.startswith("chat:"):
                score += 0.05

        if score > 0.18:
            scored.append((score, rid, {
                "id": rid,
                "score": round(score, 3),
                "created_at": created_at,
                "source_pc": source_pc,
                "category": cat,
                "title": title,
                "snippet": clean_chat_text(content)[:1000]
            }))

    scored.sort(key=lambda x: (x[0], x[1]), reverse=True)

    deduped = []
    seen_fp = set()
    for _, _, item in scored:
        fp = re.sub(r"\s+", " ", (item["snippet"][:180] or "").lower())
        if fp in seen_fp:
            continue
        seen_fp.add(fp)
        deduped.append(item)
        if len(deduped) >= top_k:
            break

    return {
        "ok": True,
        "query": query,
        "category": cat_filter,
        "excludeNoise": bool(exclude_noise),
        "count": len(deduped),
        "results": deduped
    }


def get_memory_stats() -> dict:
    conn = _get_conn()
    try:
        total = conn.execute("SELECT COUNT(*) FROM memories").fetchone()[0]
        by_cat = dict(conn.execute("SELECT category, COUNT(*) FROM memories GROUP BY category").fetchall())
    finally:
        conn.close()

    manual_exists = MANUAL_PATH.exists()
    manual_updated = (
        datetime.fromtimestamp(MANUAL_PATH.stat().st_mtime).strftime("%Y-%m-%d %H:%M:%S")
        if manual_exists else None
    )
    history_files = sorted(MANUAL_HISTORY_DIR.glob("GNFLHS_AGENT_MANUAL_*.md"))
    return {
        "vaultRoot": str(VAULT_ROOT),
        "dbPath": str(DB_PATH),
        "totalMemories": total,
        "byCategory": by_cat,
        "manualPath": str(MANUAL_PATH),
        "manualExists": manual_exists,
        "manualUpdatedAt": manual_updated,
        "manualSizeBytes": MANUAL_PATH.stat().st_size if manual_exists else 0,
        "manualHistoryCount": len(history_files)
    }


def _format_system_snapshot_md(snapshot: dict) -> str:
    if not snapshot:
        return "_시스템 스냅샷 정보 없음_"
    lines = [
        f"- **업데이트 시각**: {snapshot.get('timestamp', datetime.now().strftime('%Y-%m-%d %H:%M:%S'))}",
        f"- **브릿지 버전**: v{snapshot.get('bridgeVersion', '2.5.0')} (포트: `{snapshot.get('port', 18923)}`)",
        f"- **프로젝트 경로**: `{snapshot.get('projectDir', '')}`",
        f"- **작업 루트**: `{snapshot.get('workspaceRoot', '')}` | **기억 저장소**: `{snapshot.get('memoryVault', '')}`",
        f"- **멀티모달 캐시**: `{snapshot.get('multimodalDir', '')}` | **모델 캐시**: `{snapshot.get('modelCacheDir', '')}`",
        f"- **Ollama 상태**: {'실행 중' if snapshot.get('ollamaRunning') else '미실행/확인불가'} | 설치 모델: {', '.join(snapshot.get('ollamaModels', [])) or '확인 안 됨'}",
        f"- **Aider**: {'사용 가능' if snapshot.get('aiderAvailable') else '미확인'} (`{snapshot.get('aiderExe', '')}`)",
        f"- **Whisper / Edge-TTS**: Whisper={'설치됨' if snapshot.get('whisperInstalled') else '미설치'} / Edge-TTS={'설치됨' if snapshot.get('edgeTtsInstalled') else '미설치'}",
    ]
    files = snapshot.get("projectFiles") or []
    if files:
        lines.append("- **주요 프로젝트 파일**:")
        for f in files[:30]:
            lines.append(f"  - `{f.get('relPath')}` ({f.get('size')} bytes, 수정: {f.get('mtime')})")
    return "\n".join(lines)


def build_default_manual(snapshot: dict = None) -> str:
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    snap_md = _format_system_snapshot_md(snapshot or {})
    return f"""# GNFLHS AI Agent 통합 시스템 매뉴얼 & 작업 현황

> 이 문서는 브라우저 확장프로그램, 로컬 브릿지 서버, 로컬 인공지능(Ollama/Aider/Whisper/TTS), 기억 저장소(Memory Vault)의 현재 아키텍처와 개선 이력을 기록하여 AI와 맥락을 즉시 복구하기 위한 공식 매뉴얼입니다.

## 1. 최신 시스템 환경 스냅샷
<!-- SYSTEM_SNAPSHOT_START -->
{snap_md}
<!-- SYSTEM_SNAPSHOT_END -->

## 2. 아키텍처 및 핵심 파일 구성
- **확장프로그램 (`extension/`)**:
  - `manifest.json`: Manifest V3 설정 (`sidePanel`, `scripting`, `tabs`, `storage`, `clipboardRead`)
  - `background.js`: 서비스 워커, 배치 실행 엔진(`runActionBatch`), 로컬 브릿지 HTTP 호출, 오토파일럿 + 서킷 브레이커(연속 3회 실패 정지), 탭 캡처/이미지 첨부
  - `content.js`: DOM 스캔/제어(`resolveTargetElement`, 동일 출처 iframe 포함), Gemini 대화 추출 및 배치 백업, JSON 액션 자동 감지
  - `sidepanel.html` / `sidepanel.js`: 연결 프리셋, 매뉴얼 저장/리마인드 불러오기, 기억 검색 필터, 즉시 백업, 클립보드 JSON 자동 보정 실행, Aider 실행, 화면 캡처 UI
- **로컬 브릿지 (`bridge/`)**:
  - `local_bridge.py`: 멀티스레드 HTTP 서버(`127.0.0.1:18961`, 토큰 인증), 파일/PowerShell/Aider/멀티모달/매뉴얼/메모리 엔드포인트
  - `memory_engine.py`: Markdown 대화 백업 + SQLite WAL(`memory_index.sqlite`) + Ollama(`nomic-embed-text`) 하이브리드 검색 + 중복 제거 + 매뉴얼 버전 백업
  - `GNFLHS_Manager.pyw`: 18961/18962 브릿지·플러그인·기억 저장소 통합 관리

## 3. 사용 가능한 JSON 명령어 스키마 (`{{"actions": [...]}}`)
- **브릿지/로컬**: `ping`, `get_system_status`, `list_dir`, `read_file`, `write_file`, `append_file`, `powershell`, `aider`
- **매뉴얼/기억**: `save_manual`, `load_manual`, `recall_memory`, `save_knowledge`, `save_chat_turn`, `save_chat_batch`
- **멀티모달/캡처**: `capture_screenshot`, `save_screenshot`, `read_image_base64`, `send_image_to_gemini`, `vision_analyze`, `audio_transcribe`, `pdf_to_images`, `extract_keyframes`, `tts_speak`
- **브라우저 DOM**: `read_tab`, `click`, `input`, `select`, `scroll`, `wait`, `get_rect`

## 4. 개선 이력 및 현재 작업 로그
<!-- CHANGELOG_START -->
- **[{now}]** 초기 매뉴얼 생성 (GNFLHS Agent v2.5.0 통합 구조 반영)
<!-- CHANGELOG_END -->
"""


def save_manual(
    content: str = "",
    title: str = "GNFLHS AI Agent 통합 매뉴얼",
    source_pc: str = "UnknownPC",
    mode: str = "append",
    changelog: str = "",
    chat_summary: str = "",
    system_snapshot: dict = None,
    mirror_path: Path = None
) -> dict:
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    stamp = datetime.now().strftime("%Y%m%d_%H%M%S")

    backup_path = None
    if MANUAL_PATH.exists():
        backup_path = MANUAL_HISTORY_DIR / f"GNFLHS_AGENT_MANUAL_{stamp}.md"
        backup_path.write_text(MANUAL_PATH.read_text(encoding="utf-8", errors="replace"), encoding="utf-8")

    snap_md = _format_system_snapshot_md(system_snapshot or {})

    if mode == "overwrite" and content and content.strip():
        final_md = content.strip()
        if "<!-- SYSTEM_SNAPSHOT_START -->" in final_md and "<!-- SYSTEM_SNAPSHOT_END -->" in final_md and system_snapshot:
            final_md = re.sub(
                r"<!-- SYSTEM_SNAPSHOT_START -->.*?<!-- SYSTEM_SNAPSHOT_END -->",
                lambda _: f"<!-- SYSTEM_SNAPSHOT_START -->\n{snap_md}\n<!-- SYSTEM_SNAPSHOT_END -->",
                final_md,
                flags=re.DOTALL
            )
    else:
        base_md = (
            MANUAL_PATH.read_text(encoding="utf-8", errors="replace")
            if MANUAL_PATH.exists()
            else build_default_manual(system_snapshot)
        )

        if system_snapshot:
            if "<!-- SYSTEM_SNAPSHOT_START -->" in base_md and "<!-- SYSTEM_SNAPSHOT_END -->" in base_md:
                base_md = re.sub(
                    r"<!-- SYSTEM_SNAPSHOT_START -->.*?<!-- SYSTEM_SNAPSHOT_END -->",
                    lambda _: f"<!-- SYSTEM_SNAPSHOT_START -->\n{snap_md}\n<!-- SYSTEM_SNAPSHOT_END -->",
                    base_md,
                    flags=re.DOTALL
                )
            else:
                base_md += f"\n\n## 최신 시스템 환경 스냅샷 ({now})\n<!-- SYSTEM_SNAPSHOT_START -->\n{snap_md}\n<!-- SYSTEM_SNAPSHOT_END -->\n"

        entry_parts = [f"\n### [{now}] ({source_pc}) {title}"]
        if changelog and changelog.strip():
            entry_parts.append(f"**개선/작업 메모:**\n{changelog.strip()}")
        if content and content.strip():
            entry_parts.append(f"**상세 기록:**\n{content.strip()}")
        if chat_summary and chat_summary.strip():
            entry_parts.append(f"**최근 대화 핵심 스냅샷:**\n{chat_summary.strip()[:4500]}")
        entry_block = "\n\n".join(entry_parts) + "\n"

        if "<!-- CHANGELOG_END -->" in base_md:
            base_md = base_md.replace("<!-- CHANGELOG_END -->", f"{entry_block}\n<!-- CHANGELOG_END -->")
        else:
            base_md = base_md.rstrip() + "\n\n" + entry_block
        final_md = base_md

    MANUAL_PATH.write_text(final_md, encoding="utf-8")

    mirrored_to = None
    if mirror_path:
        try:
            mp = Path(mirror_path)
            if mp.parent.exists():
                mp.write_text(final_md, encoding="utf-8")
                mirrored_to = str(mp)
        except Exception:
            pass

    summary_for_db = (changelog or content or final_md[:4000]).strip()
    save_knowledge(
        title=f"[매뉴얼] {title} ({now})",
        content=f"{summary_for_db}\n\n---\n{final_md[:16000]}",
        category="manual",
        source_pc=source_pc
    )

    cloud_synced = False
    try:
        _cs_path = Path(__file__).resolve().parent / "plugins" / "cloud_sync.py"
        if _cs_path.is_file() and (VAULT_ROOT / "firebase_service_account.json").is_file():
            import importlib.util as _ilu
            _spec = _ilu.spec_from_file_location("cloud_sync", str(_cs_path))
            _cmod = _ilu.module_from_spec(_spec)
            _spec.loader.exec_module(_cmod)
            _cres = _cmod.run({"mode": "push", "pushLimit": 10, "timeout": 6})
            cloud_synced = bool(_cres.get("manualPushed"))
    except Exception:
        pass

    return {
        "ok": True,
        "mode": mode,
        "path": str(MANUAL_PATH),
        "mirroredTo": mirrored_to,
        "backupPath": str(backup_path) if backup_path else None,
        "cloudSynced": cloud_synced,
        "updatedAt": now,
        "length": len(final_md)
    }


def load_manual(live_status: dict = None, max_chars: int = 24000) -> dict:
    try:
        _cs_path = Path(__file__).resolve().parent / "plugins" / "cloud_sync.py"
        if _cs_path.is_file() and (VAULT_ROOT / "firebase_service_account.json").is_file():
            import importlib.util as _ilu
            _spec = _ilu.spec_from_file_location("cloud_sync", str(_cs_path))
            _cmod = _ilu.module_from_spec(_spec)
            _spec.loader.exec_module(_cmod)
            _cmod.run({"mode": "pull", "pullLimit": 40, "timeout": 5})
    except Exception:
        pass
    if not MANUAL_PATH.exists():
        starter = build_default_manual(live_status)
        MANUAL_PATH.write_text(starter, encoding="utf-8")

    raw = MANUAL_PATH.read_text(encoding="utf-8", errors="replace")
    updated_at = datetime.fromtimestamp(MANUAL_PATH.stat().st_mtime).strftime("%Y-%m-%d %H:%M:%S")
    trimmed = raw if len(raw) <= max_chars else (raw[:10000] + "\n\n...(중간 생략)...\n\n" + raw[-(max_chars - 10050):])

    plugins_md = ""
    pdir = Path(__file__).resolve().parent / "plugins"
    if pdir.is_dir():
        p_lines = []
        for pf in sorted(pdir.glob("*.py")):
            if pf.name.startswith("_"): continue
            p_lines.append(f"- `{pf.stem}` ({pf.stat().st_size} bytes)")
        if p_lines:
            plugins_md = "\n\n[사용 가능한 로컬 플러그인 (`run_plugin`)]\n" + "\n".join(p_lines)
    live_md = _format_system_snapshot_md(live_status) if live_status else ""
    live_section = f"\n\n[실시간 로컬 브릿지 점검 현황]\n{live_md}{plugins_md}\n" if (live_md or plugins_md) else ""

    memory_section = ""
    try:
        with DB_LOCK:
            conn = _get_conn()
            try:
                total_cnt = conn.execute("SELECT COUNT(*) FROM memories").fetchone()[0]
                know_rows = conn.execute("SELECT created_at, category, title, content FROM memories WHERE category IN ('knowledge', 'transcript') ORDER BY id DESC LIMIT 5").fetchall()
                chat_rows = conn.execute("SELECT created_at, category, title, content FROM memories WHERE category IN ('chat:User', 'chat:Gemini', 'chat:ChatGPT', 'chat:Claude') AND content NOT LIKE '%[Browser Agent%' ORDER BY id DESC LIMIT 8").fetchall()
            finally:
                conn.close()
        mem_lines = []
        if know_rows:
            mem_lines.append("### 주요 지식/요약 (최신)")
            for dt, cat, ttl, cnt in know_rows:
                snippet = re.sub(r"\s+", " ", (cnt or "").strip())[:240]
                mem_lines.append(f"- [{dt}] ({cat}) {ttl}: {snippet}")
        if chat_rows:
            mem_lines.append("### 최근 대화 맥락 (최신순 역순)")
            for dt, cat, ttl, cnt in reversed(chat_rows):
                snippet = re.sub(r"\s+", " ", (cnt or "").strip())[:220]
                mem_lines.append(f"- [{dt}] [{cat}] {snippet}")
        if mem_lines:
            memory_section = f"\n\n[최근 기억 저장소 자동 요약 (전체 {total_cnt}건 중 선별 · 더 과거 기록은 recall_memory로 검색 가능)]\n" + "\n".join(mem_lines) + "\n"
            if len(memory_section) > 3800:
                memory_section = memory_section[:3800] + "\n...(이하 recall_memory로 조회 가능)\n"
    except Exception:
        memory_section = ""

    remind_prompt = (
        "[GNFLHS AI Agent 시스템 매뉴얼 리마인드 — 작업 맥락 복구]\n"
        "아래 매뉴얼은 현재 로컬 PC에 구축된 AI 에이전트·확장프로그램·브릿지·로컬 AI(Ollama/Aider/Whisper/TTS)의 "
        "최신 아키텍처와 지금까지의 개선 이력, 그리고 기억 저장소의 최근 작업 맥락입니다.\n"
        "이 내용을 완전히 숙지한 상태로 이어서 작업을 도와주세요. "
        "로컬 파일 조회·수정·명령 실행이 필요하면 매뉴얼의 JSON 명령어(`{\"mode\": \"exec\", \"actions\": [...]}`) 형식으로 바로 제시해 주세요.\n\n"
        f"{trimmed}"
        f"{live_section}"
        f"{memory_section}\n"
        "---\n"
        "위 매뉴얼, 현재 상태, 최근 기억 맥락을 숙지했음을 간단히 요약 확인해 주고, 바로 이어서 진행할 수 있도록 준비해 주세요."
    )

    return {
        "ok": True,
        "path": str(MANUAL_PATH),
        "updatedAt": updated_at,
        "totalLength": len(raw),
        "content": trimmed,
        "remindPrompt": remind_prompt
    }