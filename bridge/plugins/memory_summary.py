"""Hierarchical Markdown Memory Sync, Incremental Extraction & Manual Refresh."""
from datetime import datetime
import importlib.util
from pathlib import Path
import sqlite3
import sys
import urllib.parse

BRIDGE_DIR = Path(__file__).resolve().parent.parent
if str(BRIDGE_DIR) not in sys.path:
    sys.path.insert(0, str(BRIDGE_DIR))

import memory_engine

SUMMARY_PATH = memory_engine.MANUAL_DIR / "GLOBAL_MEMORY_SUMMARY.md"
TOPICS_DIR = memory_engine.MANUAL_DIR / "Topics"
CHECKPOINT_PATH = memory_engine.MANUAL_DIR / ".last_summary_at"

def _load_cloud_sync():
    p = BRIDGE_DIR / "plugins" / "cloud_sync.py"
    spec = importlib.util.spec_from_file_location("cloud_sync", str(p))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod

def _ensure():
    memory_engine.MANUAL_DIR.mkdir(parents=True, exist_ok=True)
    memory_engine.MANUAL_HISTORY_DIR.mkdir(parents=True, exist_ok=True)
    TOPICS_DIR.mkdir(parents=True, exist_ok=True)

def _sync_md_doc(cs, token, base, doc_path_url, local_file: Path, title: str):
    pulled, pushed = False, False
    local_ts = datetime.fromtimestamp(local_file.stat().st_mtime).strftime("%Y-%m-%d %H:%M:%S") if local_file.is_file() else ""
    st, data = cs._fs_request(token, f"{base}/{doc_path_url}", method="GET", timeout=12)
    cloud_ts, cloud_md = "", ""
    if st == 200:
        f = data.get("fields") or {}
        cloud_ts = cs._get_str(f, "updated_at")
        cloud_md = cs._get_str(f, "content")
    if cloud_md and cloud_ts and cloud_ts > local_ts:
        local_file.write_text(cloud_md, encoding="utf-8")
        pulled = True
    elif local_file.is_file() and (not cloud_ts or local_ts > cloud_ts):
        local_md = local_file.read_text(encoding="utf-8", errors="replace")
        if local_md.strip():
            body = {"fields": {"title": cs._str_field(title), "updated_at": cs._str_field(local_ts), "content": cs._str_field(local_md[:50000])}}
            pst, _ = cs._fs_request(token, f"{base}/{doc_path_url}", method="PATCH", body=body, timeout=12)
            pushed = (pst == 200)
    return pulled, pushed

def _sync_summaries_firestore():
    _ensure()
    cs = _load_cloud_sync()
    token, project_id, err = cs._get_token_and_project()
    if err:
        return {"ok": False, "error": err}
    base = f"https://firestore.googleapis.com/v1/projects/{project_id}/databases/(default)/documents"
    sp_pull, sp_push = _sync_md_doc(cs, token, base, "manuals/global_summary", SUMMARY_PATH, "GLOBAL_MEMORY_SUMMARY")
    tp_pull, tp_push = 0, 0
    # Pull any remote topic markdown files from other PCs
    st, tdata = cs._fs_request(token, f"{base}/summary_topics?pageSize=50", method="GET", timeout=12)
    remote_names = set()
    if st == 200:
        for doc in (tdata.get("documents") or []):
            name = doc["name"].rsplit("/", 1)[-1]
            if not name.endswith(".md"): continue
            remote_names.add(name)
            f = doc.get("fields") or {}
            c_ts = cs._get_str(f, "updated_at")
            c_md = cs._get_str(f, "content")
            lf = TOPICS_DIR / Path(name).name
            l_ts = datetime.fromtimestamp(lf.stat().st_mtime).strftime("%Y-%m-%d %H:%M:%S") if lf.is_file() else ""
            if c_md and c_ts and c_ts > l_ts:
                lf.write_text(c_md, encoding="utf-8")
                tp_pull += 1
    # Push local topic markdown files newer than cloud
    for lf in sorted(TOPICS_DIR.glob("*.md")):
        doc_id = urllib.parse.quote(lf.name, safe="")
        pl, ps = _sync_md_doc(cs, token, base, f"summary_topics/{doc_id}", lf, lf.stem)
        if ps: tp_push += 1
    return {"ok": True, "summaryPulled": sp_pull, "summaryPushed": sp_push, "topicPulled": tp_pull, "topicPushed": tp_push}

def _get_new_memories(limit=20):
    _ensure()
    since = CHECKPOINT_PATH.read_text(encoding="utf-8").strip() if CHECKPOINT_PATH.is_file() else ""
    with memory_engine.DB_LOCK:
        conn = sqlite3.connect(str(memory_engine.DB_PATH), timeout=20.0)
        try:
            if since:
                rows = conn.execute(
                    "SELECT id, created_at, source_pc, category, title, content FROM memories WHERE created_at > ? ORDER BY id DESC LIMIT ?",
                    (since, limit)
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT id, created_at, source_pc, category, title, content FROM memories ORDER BY id DESC LIMIT ?",
                    (limit,)
                ).fetchall()
        finally:
            conn.close()
    items = []
    for r in reversed(rows):
        snip = str(r[5] or "").replace("\r", " ").replace("\n", " ").strip()[:280]
        items.append(f"- [#{r[0]} | {r[1]} | {r[2]} | {r[3]}] {str(r[4] or '')[:80]}: {snip}")
    latest_ts = rows[0][1] if rows else since
    return items, latest_ts

def _refresh_manual():
    _ensure()
    summary_txt = SUMMARY_PATH.read_text(encoding="utf-8", errors="replace") if SUMMARY_PATH.is_file() else "(아직 전체 기억 요약본이 생성되지 않았습니다.)"
    topics = [f.name for f in sorted(TOPICS_DIR.glob("*.md"))]
    stats = memory_engine.get_memory_stats()
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    if memory_engine.MANUAL_PATH.exists():
        bak = f"GNFLHS_AGENT_MANUAL_{datetime.now().strftime('%Y%m%d_%H%M%S')}.md"
        (memory_engine.MANUAL_HISTORY_DIR / bak).write_text(memory_engine.MANUAL_PATH.read_text(encoding="utf-8", errors="replace"), encoding="utf-8")
    lines = [
        "# GNFLHS AI 에이전트 운용 매뉴얼",
        f"- **최종 새로고침**: {now}",
        f"- **총 저장 기억**: {stats.get('totalMemories', 0)}건",
        f"- **전체 기억 요약본**: `{SUMMARY_PATH}`",
        f"- **주제별 분류 파일(`Topics/`)**: {', '.join(topics) if topics else '없음'}",
        "",
        "## 1. AI가 대화할 때 반드시 적용할 규칙",
        "1. **단일 JSON 배치 실행**: `patch_file`과 `powershell`(검사·배포)을 가능한 1개 `actions` 배열로 묶어 실행합니다.",
        "2. **고유 문맥 패치**: `patch_file`의 `find`는 앞뒤 3~5줄 고유 문맥을 포함합니다.",
        "3. **배포 전 `node --check` 게이트**: JS 수정 후 `firebase deploy` 전에 반드시 `node --check`를 통과시킵니다.",
        "4. **대용량 파일 조회**: 14KB 초과 파일은 `powershell`의 `Select-String` + 줄 범위 출력으로 1턴에 읽습니다.",
        "",
        "## 2. AI가 언제든지 기억을 조회·검색하여 작업하는 방법",
        f"- **전체 흐름 확인**: `read_file`로 `{SUMMARY_PATH}` 또는 `{TOPICS_DIR}\\<주제>.md`를 읽어 맥락을 파악합니다.",
        "- **정밀 키워드 검색**: 사용자가 과거 작업·설정을 언급하면 **직접 아래 JSON을 실행**해 SQLite 기억 DB에서 검색합니다:",
        '```json',
        '{"actions": [{"action": "recall_memory", "query": "검색 키워드", "topK": 8, "category": "all", "excludeNoise": true}]}',
        '```',
        "",
        "## 3. 최신 전체 기억 요약본",
        summary_txt.strip(),
    ]
    final_md = "\n".join(lines) + "\n"
    memory_engine.MANUAL_PATH.write_text(final_md, encoding="utf-8")
    # Also push updated manual to Firestore
    try:
        cs = _load_cloud_sync()
        tok, pid, err = cs._get_token_and_project()
        if not err:
            base = f"https://firestore.googleapis.com/v1/projects/{pid}/databases/(default)/documents"
            _sync_md_doc(cs, tok, base, "manuals/latest", memory_engine.MANUAL_PATH, "GNFLHS_AGENT_MANUAL")
    except Exception:
        pass
    return {"ok": True, "path": str(memory_engine.MANUAL_PATH), "summaryPath": str(SUMMARY_PATH), "topics": topics, "updatedAt": now, "length": len(final_md)}

def run(params: dict):
    params = params or {}
    mode = str(params.get("mode", "sync_and_get_new")).strip().lower()
    if mode == "prepare_manual_refresh":
        _ensure()
        summary_txt = SUMMARY_PATH.read_text(encoding="utf-8", errors="replace") if SUMMARY_PATH.is_file() else "(요약본 없음)"
        topic_blocks = []
        for tf in sorted(TOPICS_DIR.glob("*.md")):
            topic_blocks.append(f"### [{tf.name}]\n" + tf.read_text(encoding="utf-8", errors="replace").strip()[:2500])
        cur_manual = memory_engine.MANUAL_PATH.read_text(encoding="utf-8", errors="replace")[:3000] if memory_engine.MANUAL_PATH.is_file() else "(기존 매뉴얼 없음)"
        stats = memory_engine.get_memory_stats()
        return {
            "ok": True,
            "manualPath": str(memory_engine.MANUAL_PATH),
            "summaryPath": str(SUMMARY_PATH),
            "topicsDir": str(TOPICS_DIR),
            "totalMemories": stats.get("totalMemories", 0),
            "summaryText": summary_txt,
            "topicsText": "\n\n".join(topic_blocks),
            "currentManual": cur_manual
        }
    if mode == "push_manual":
        _ensure()
        now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        pushed = False
        if memory_engine.MANUAL_PATH.is_file():
            try:
                cs = _load_cloud_sync()
                tok, pid, err = cs._get_token_and_project()
                if not err:
                    base = f"https://firestore.googleapis.com/v1/projects/{pid}/databases/(default)/documents"
                    _, pushed = _sync_md_doc(cs, tok, base, "manuals/latest", memory_engine.MANUAL_PATH, "GNFLHS_AGENT_MANUAL")
            except Exception:
                pass
        return {"ok": True, "path": str(memory_engine.MANUAL_PATH), "updatedAt": now, "manualPushed": pushed, "length": memory_engine.MANUAL_PATH.stat().st_size if memory_engine.MANUAL_PATH.is_file() else 0}
    if mode == "refresh_manual":
        return _refresh_manual()
    if mode == "mark_summarized":
        _ensure()
        ts = str(params.get("latestTs") or datetime.now().strftime("%Y-%m-%d %H:%M:%S"))
        CHECKPOINT_PATH.write_text(ts, encoding="utf-8")
        sync_s = _sync_summaries_firestore()
        return {"ok": True, "checkpoint": ts, **sync_s}
    cs = _load_cloud_sync()
    sync_res = cs.run({"mode": "both", "pushLimit": int(params.get("pushLimit", 40)), "pullLimit": int(params.get("pullLimit", 80))})
    sum_sync = _sync_summaries_firestore()
    new_items, latest_ts = _get_new_memories(int(params.get("newLimit", 20)))
    topics = [f.name for f in sorted(TOPICS_DIR.glob("*.md"))]
    return {
        "ok": bool(sync_res.get("ok", True)),
        "pushedMemories": sync_res.get("pushedMemories", 0),
        "pulledMemories": sync_res.get("pulledMemories", 0),
        "summaryPulled": sum_sync.get("summaryPulled", False),
        "summaryPushed": sum_sync.get("summaryPushed", False),
        "topicPulled": sum_sync.get("topicPulled", 0),
        "topicPushed": sum_sync.get("topicPushed", 0),
        "newMemoriesCount": len(new_items),
        "newMemoriesText": "\n".join(new_items),
        "latestTs": latest_ts,
        "existingTopics": topics,
        "summaryPath": str(SUMMARY_PATH),
        "topicsDir": str(TOPICS_DIR),
        "syncError": sync_res.get("error", "")
    }
