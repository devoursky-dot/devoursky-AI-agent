import json, sqlite3, urllib.request, urllib.error
from datetime import datetime
from pathlib import Path
import memory_engine

META = {
    "name": "cloud_sync",
    "description": "Sync refined memories and manual bidirectionally with Firebase Firestore (devoursky-ai-agent) via Service Account JSON in Vault."
}

SCOPES = ["https://www.googleapis.com/auth/datastore"]

def _key_path():
    return memory_engine.VAULT_ROOT / "firebase_service_account.json"

def _get_token_and_project():
    kp = _key_path()
    if not kp.is_file():
        return None, None, f"서비스 계정 키 파일이 없습니다: {kp}"
    try:
        from google.oauth2 import service_account
        from google.auth.transport.requests import Request
        info = json.loads(kp.read_text(encoding="utf-8"))
        project_id = info.get("project_id")
        creds = service_account.Credentials.from_service_account_info(info, scopes=SCOPES)
        creds.refresh(Request())
        return creds.token, project_id, None
    except Exception as exc:
        return None, None, str(exc)

def _fs_request(token, url, method="GET", body=None, timeout=12):
    headers = {"Authorization": f"Bearer {token}"}
    data = None
    if body is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return resp.status, (json.loads(raw) if raw.strip() else {})
    except urllib.error.HTTPError as e:
        err_body = e.read().decode("utf-8", errors="replace")
        return e.code, {"error": err_body[:400]}

def _str_field(v):
    return {"stringValue": str(v or "")}

def _get_str(fields, key):
    return str((fields.get(key) or {}).get("stringValue") or "")

def run(params=None):
    params = params or {}
    mode = str(params.get("mode", "both")).lower()
    push_limit = min(max(int(params.get("pushLimit", 40)), 1), 200)
    pull_limit = min(max(int(params.get("pullLimit", 80)), 1), 300)
    timeout = min(max(int(params.get("timeout", 10)), 3), 30)

    if mode == "status":
        kp = _key_path()
        return {"ok": True, "keyExists": kp.is_file(), "keyPath": str(kp), "vault": str(memory_engine.VAULT_ROOT)}

    token, project_id, err = _get_token_and_project()
    if err:
        return {"ok": False, "error": err, "keyPath": str(_key_path())}

    base = f"https://firestore.googleapis.com/v1/projects/{project_id}/databases/(default)/documents"
    result = {
        "ok": True,
        "projectId": project_id,
        "mode": mode,
        "pushedMemories": 0,
        "pulledMemories": 0,
        "manualPushed": False,
        "manualPulled": False,
        "timestamp": datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    }

    # 1. PULL from Firestore
    if mode in ("both", "pull"):
        st, data = _fs_request(token, f"{base}/memories?pageSize={pull_limit}", method="GET", timeout=timeout)
        if st == 200:
            docs = data.get("documents") or []
            with memory_engine.DB_LOCK:
                conn = sqlite3.connect(str(memory_engine.DB_PATH), timeout=20.0)
                try:
                    existing = {r[0] for r in conn.execute("SELECT content_hash FROM memories WHERE content_hash IS NOT NULL").fetchall()}
                    for doc in docs:
                        fields = doc.get("fields") or {}
                        ch = _get_str(fields, "content_hash")
                        content = _get_str(fields, "content")
                        if not ch or not content or ch in existing:
                            continue
                        cat = _get_str(fields, "category") or "knowledge"
                        title = _get_str(fields, "title")
                        created_at = _get_str(fields, "created_at") or result["timestamp"]
                        source_pc = _get_str(fields, "source_pc") or "CloudSync"
                        conn.execute(
                            "INSERT INTO memories (created_at, source_pc, category, title, content, embedding, content_hash) VALUES (?, ?, ?, ?, ?, ?, ?)",
                            (created_at, source_pc, cat, title, content, None, ch)
                        )
                        existing.add(ch)
                        result["pulledMemories"] += 1
                    conn.commit()
                finally:
                    conn.close()
        elif st != 404:
            result["pullWarning"] = f"HTTP {st}: {data.get('error', '')[:160]}"

        mst, mdata = _fs_request(token, f"{base}/manuals/latest", method="GET", timeout=timeout)
        if mst == 200:
            mfields = mdata.get("fields") or {}
            cloud_ts = _get_str(mfields, "updated_at")
            cloud_md = _get_str(mfields, "content")
            local_ts = ""
            if memory_engine.MANUAL_PATH.is_file():
                local_ts = datetime.fromtimestamp(memory_engine.MANUAL_PATH.stat().st_mtime).strftime("%Y-%m-%d %H:%M:%S")
            if cloud_md and cloud_ts and cloud_ts > local_ts:
                memory_engine.MANUAL_PATH.write_text(cloud_md, encoding="utf-8")
                result["manualPulled"] = True

    # 2. PUSH to Firestore
    if mode in ("both", "push"):
        with memory_engine.DB_LOCK:
            conn = sqlite3.connect(str(memory_engine.DB_PATH), timeout=20.0)
            try:
                rows = conn.execute(
                    "SELECT created_at, source_pc, category, title, content, content_hash FROM memories WHERE content_hash IS NOT NULL AND content NOT LIKE '%[Browser Agent%' ORDER BY id DESC LIMIT ?",
                    (push_limit,)
                ).fetchall()
            finally:
                conn.close()

        for created_at, source_pc, cat, title, content, ch in rows:
            doc_url = f"{base}/memories/{ch}"
            payload = {
                "fields": {
                    "created_at": _str_field(created_at),
                    "source_pc": _str_field(source_pc),
                    "category": _str_field(cat),
                    "title": _str_field(title[:200]),
                    "content": _str_field(content[:6000]),
                    "content_hash": _str_field(ch),
                    "synced_at": _str_field(result["timestamp"])
                }
            }
            pst, pdata = _fs_request(token, doc_url, method="PATCH", body=payload, timeout=timeout)
            if pst == 200:
                result["pushedMemories"] += 1
            else:
                result["pushWarning"] = f"HTTP {pst}: {pdata.get('error', '')[:160]}"
                break

        if memory_engine.MANUAL_PATH.is_file():
            local_md = memory_engine.MANUAL_PATH.read_text(encoding="utf-8", errors="replace")
            local_ts = datetime.fromtimestamp(memory_engine.MANUAL_PATH.stat().st_mtime).strftime("%Y-%m-%d %H:%M:%S")
            mpayload = {
                "fields": {
                    "updated_at": _str_field(local_ts),
                    "content": _str_field(local_md[:24000]),
                    "synced_at": _str_field(result["timestamp"])
                }
            }
            mpst, _ = _fs_request(token, f"{base}/manuals/latest", method="PATCH", body=mpayload, timeout=timeout)
            if mpst == 200:
                result["manualPushed"] = True

    return result
